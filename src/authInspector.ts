import { hostname } from "node:os";
import streamDeck from "@elgato/streamdeck";
import { checkKey, type KeyCheck, loginWithBrowser, revokeKey } from "./appLogin";
import { connectionFor, getStoredSettings, saveGlobalSettings, whenGlobalSettingsLoaded } from "./globalSettings";
import { asObject, type JsonValue } from "./json";
import { normalizeServerUrl } from "./serverUrl";

/** The login state shown in a settings panel. It never carries the key. */
export type AuthState = {
	event: "authState";
	/** `loggedIn` is a key from Log in; `apiKey` is a pasted one. */
	status: "loggedOut" | "loggingIn" | "loggedIn" | "apiKey";
	/** The key owner's name, when the bot gave it. */
	name?: string;
	/** A problem to show under the status. */
	message?: string;
	/** Set on the state that completes a login, so the panel reloads its list. */
	justLoggedIn?: boolean;
};

/** The settings panel's form values that come with each request. */
interface PanelConnection {
	serverUrl: string;
	apiKey: string;
}

// The login waiting on the browser, if any.
let pending: AbortController | null = null;
// Bumped per state sent, so a slow key check can't overwrite a newer state.
let latestState = 0;

/**
 * Sends the state to the open settings panel; does nothing visible if it has been closed.
 * @param state The state to show.
 * @returns Resolves once it has been handed to Stream Deck.
 */
async function send(state: AuthState): Promise<void> {
	latestState++;
	await streamDeck.ui.sendToPropertyInspector({ ...state });
}

/**
 * The state for a key the bot has been asked about.
 * @param status What kind of key it is.
 * @param check What the bot said.
 * @returns The state, with a message when the key didn't check out.
 */
function checkedState(status: "loggedIn" | "apiKey", check: KeyCheck): AuthState {
	if (check.state === "ok") return { event: "authState", status, name: check.name };
	if (check.state === "unreachable") {
		return { event: "authState", status, message: `Couldn't check with the bot: ${check.error}` };
	}
	// An expired key already says what to do; a bare 401 doesn't.
	const message = check.error === "Unauthorized" ? "The bot no longer accepts this key. Log in again." : check.error;
	return { event: "authState", status: "loggedOut", message };
}

/**
 * Tells the settings panel whether it's logged in, asking the bot who the key belongs to.
 * @param panel The panel's Server URL and pasted key.
 * @returns Resolves once the state is sent, or dropped for a newer one.
 */
async function sendCurrentState(panel: PanelConnection): Promise<void> {
	if (pending) {
		await send({ event: "authState", status: "loggingIn" });
		return;
	}
	const stored = getStoredSettings();
	const { apiKey } = connectionFor(panel.serverUrl, panel.apiKey);
	const baseUrl = normalizeServerUrl(panel.serverUrl);
	if (!baseUrl || !apiKey) {
		await send({ event: "authState", status: "loggedOut" });
		return;
	}
	const request = ++latestState;
	const check = await checkKey(baseUrl, apiKey);
	if (request !== latestState) return;
	const fromLogin = apiKey === stored.apiKey && stored.loginServerUrl !== undefined;
	await send(checkedState(fromLogin ? "loggedIn" : "apiKey", check));
}

/**
 * Saves a new login key, then revokes the login key it replaces. A pasted key is left alone, as
 * other computers may be using it.
 * @param baseUrl The bot that issued the key.
 * @param apiKey The new key.
 * @returns Resolves once the key is saved.
 */
async function storeLogin(baseUrl: string, apiKey: string): Promise<void> {
	const old = getStoredSettings();
	await saveGlobalSettings({ serverUrl: old.serverUrl || baseUrl, apiKey, loginServerUrl: baseUrl });
	if (old.loginServerUrl && old.apiKey) void revokeKey(old.loginServerUrl, old.apiKey);
}

/**
 * Logs in through the browser and saves the key. Pressing Log in again restarts: the earlier
 * attempt is abandoned.
 * @param panel The panel's Server URL.
 * @returns Resolves once the attempt has finished and its outcome is sent.
 */
async function logIn(panel: PanelConnection): Promise<void> {
	const baseUrl = normalizeServerUrl(panel.serverUrl);
	if (!baseUrl) {
		await send({ event: "authState", status: "loggedOut", message: "Enter the Server URL first." });
		return;
	}
	pending?.abort();
	const attempt = new AbortController();
	pending = attempt;
	await send({ event: "authState", status: "loggingIn" });
	try {
		const apiKey = await loginWithBrowser({
			baseUrl,
			deviceName: hostname(),
			openBrowser: (url) => streamDeck.system.openUrl(url),
			signal: attempt.signal,
		});
		// Abandoned during the exchange: nothing will use this key, so don't leave it behind.
		if (attempt.signal.aborted) {
			void revokeKey(baseUrl, apiKey);
			return;
		}
		pending = null;
		await storeLogin(baseUrl, apiKey);
		const request = ++latestState;
		const check = await checkKey(baseUrl, apiKey);
		// Log out, or another Log in, may have happened while the bot was answering.
		if (request === latestState) await send({ ...checkedState("loggedIn", check), justLoggedIn: true });
	} catch (err) {
		// A newer attempt, or Log out, has taken over the panel.
		if (attempt.signal.aborted) return;
		pending = null;
		const reason = err instanceof Error ? err.message : String(err);
		streamDeck.logger.warn(`Log in failed: ${reason}`);
		await send({ event: "authState", status: "loggedOut", message: reason });
	}
}

/**
 * Revokes the login key on the bot and clears it, clearing it even if the bot can't be reached.
 * @returns Resolves once the outcome is sent.
 */
async function logOut(): Promise<void> {
	pending?.abort();
	pending = null;
	const { loginServerUrl, apiKey } = getStoredSettings();
	if (!loginServerUrl) {
		await send({ event: "authState", status: "loggedOut" });
		return;
	}
	const revoked = await revokeKey(loginServerUrl, apiKey);
	const now = getStoredSettings();
	// A key pasted or issued while the revoke was in flight stays.
	if (now.apiKey === apiKey) await saveGlobalSettings({ serverUrl: now.serverUrl, apiKey: "" });
	const message = revoked ? undefined : "Logged out here, but the bot couldn't be reached: the key may still be listed on the API Keys page.";
	await send({ event: "authState", status: "loggedOut", message });
}

/**
 * Handles a settings panel's login messages; others belong to the actions.
 * @param payload Whatever JSON the panel sent.
 * @returns Resolves once the request has been dealt with.
 */
export async function handleAuthMessage(payload: JsonValue): Promise<void> {
	const message = asObject(payload);
	const event = message?.event;
	if (event !== "getAuthState" && event !== "logIn" && event !== "logOut") return;
	const { serverUrl, apiKey } = message ?? {};
	const panel = {
		serverUrl: typeof serverUrl === "string" ? serverUrl : "",
		apiKey: typeof apiKey === "string" ? apiKey : "",
	};
	await whenGlobalSettingsLoaded();
	if (event === "logIn") await logIn(panel);
	else if (event === "logOut") await logOut();
	else await sendCurrentState(panel);
}

/** Starts answering settings panels' login messages. Call once, before `streamDeck.connect()`. */
export function initAuthInspector(): void {
	streamDeck.ui.onSendToPlugin((ev) => {
		handleAuthMessage(ev.payload).catch((err: unknown) => {
			streamDeck.logger.error(`Login request failed: ${String(err)}`);
		});
	});
}
