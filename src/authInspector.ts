import { hostname } from "node:os";
import streamDeck from "@elgato/streamdeck";
import { checkKey, type KeyCheck, loginWithBrowser, revokeKey } from "./appLogin";
import {
	connectionFor,
	type GlobalSettings,
	getStoredSettings,
	hasGlobalSettings,
	onGlobalSettingsChanged,
	saveGlobalSettings,
	whenGlobalSettingsLoaded,
} from "./globalSettings";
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
	/** Set when the plugin has just changed the saved settings, so the panel reads them again. */
	settingsChanged?: boolean;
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
 * Whether a login is waiting on the browser; one can start while another request is being handled.
 * @returns True while one is.
 */
function loginPending(): boolean {
	return pending !== null;
}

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

/** What an operation adds to the state it reports. */
type StateExtra = Pick<AuthState, "message" | "justLoggedIn" | "settingsChanged">;

/**
 * Adds an operation's notice and flags to a state, keeping the state's own message.
 * @param state The state.
 * @param extra What to add.
 * @returns The combined state.
 */
function withExtra(state: AuthState, extra: StateExtra): AuthState {
	const message = [state.message, extra.message].filter(Boolean).join(" ");
	return { ...state, ...extra, message: message || undefined };
}

/**
 * Tells the settings panel whether it's logged in, asking the bot who the key belongs to.
 * @param panel The panel's Server URL and pasted key.
 * @param extra Added to the state: a notice to show after any problem, and `settingsChanged`.
 * @returns Resolves once the state is sent, or dropped for a newer one.
 */
async function sendCurrentState(panel: PanelConnection, extra: StateExtra = {}): Promise<void> {
	if (pending) {
		await send(withExtra({ event: "authState", status: "loggingIn" }, extra));
		return;
	}
	const stored = getStoredSettings();
	const { apiKey } = connectionFor(panel.serverUrl, panel.apiKey);
	const baseUrl = normalizeServerUrl(panel.serverUrl);
	if (!baseUrl || !apiKey) {
		await send(withExtra({ event: "authState", status: "loggedOut" }, extra));
		return;
	}
	const request = ++latestState;
	const check = await checkKey(baseUrl, apiKey);
	if (request !== latestState) return;
	const fromLogin = apiKey === stored.apiKey && stored.loginServerUrl !== undefined;
	await send(withExtra(checkedState(fromLogin ? "loggedIn" : "apiKey", check), extra));
}

/**
 * Saves a new login key. If Stream Deck won't store it, the key is revoked and the old settings are
 * put back, so nothing uses a key that a restart would lose.
 * @param baseUrl The bot that issued the key.
 * @param apiKey The new key.
 * @returns The settings it replaced.
 */
async function storeLogin(baseUrl: string, apiKey: string): Promise<GlobalSettings> {
	const old = getStoredSettings();
	try {
		await saveGlobalSettings({ serverUrl: old.serverUrl || baseUrl, apiKey, loginServerUrl: baseUrl });
	} catch (err) {
		void revokeKey(baseUrl, apiKey);
		// Unless something newer (e.g. Log out) has been saved meanwhile. This restores the cached
		// copy even if the write fails too.
		if (getStoredSettings().apiKey === apiKey) await saveGlobalSettings(old).catch(() => {});
		throw err;
	}
	return old;
}

/**
 * Revokes the login key a new login replaced. A pasted key is left alone, as other computers may
 * be using it.
 * @param old The settings from before the login.
 * @returns A notice when the old key may still work, otherwise undefined.
 */
async function revokeReplaced(old: GlobalSettings): Promise<string | undefined> {
	if (!old.loginServerUrl || !old.apiKey || await revokeKey(old.loginServerUrl, old.apiKey)) return undefined;
	streamDeck.logger.warn("Couldn't revoke the key the new login replaced.");
	return "Your previous key couldn't be revoked: it may still be listed on that server's API Keys page.";
}

/**
 * Whether the saved connection was edited since a login started: another key, or the Server URL
 * changed or cleared.
 * @param baseUrl The bot the login is for.
 * @param start The saved settings when it started.
 * @returns True when saving the login's key would override the newer edit.
 */
function connectionChanged(baseUrl: string, start: GlobalSettings): boolean {
	const { serverUrl, apiKey } = getStoredSettings();
	// An untouched URL, or one retyped to mean the login's bot, is no change.
	return apiKey !== start.apiKey || (serverUrl !== start.serverUrl && normalizeServerUrl(serverUrl) !== baseUrl);
}

/**
 * Saves the key a login ended with, or revokes it unsaved if the connection was edited meanwhile,
 * and tells the panel.
 * @param baseUrl The bot that issued the key.
 * @param apiKey The new key.
 * @param start The saved settings when the login started.
 * @returns Resolves once the outcome is sent, or dropped for a newer one.
 */
async function finishLogin(baseUrl: string, apiKey: string, start: GlobalSettings): Promise<void> {
	if (connectionChanged(baseUrl, start)) {
		void revokeKey(baseUrl, apiKey);
		const message = "The connection changed while you were logging in, so nothing was saved. Log in again.";
		await sendCurrentState(getStoredSettings(), { message });
		return;
	}
	const old = await storeLogin(baseUrl, apiKey);
	const [check, notice] = await Promise.all([checkKey(baseUrl, apiKey), revokeReplaced(old)]);
	// Log out, a pasted key or another Log in may have happened while the bot was answering. A mere
	// status check mustn't stop this state, as only it tells the panel to reload its list.
	if (loginPending() || getStoredSettings().apiKey !== apiKey) return;
	// A Server URL edit meanwhile means this login no longer describes the connection.
	if (normalizeServerUrl(getStoredSettings().serverUrl) !== baseUrl) {
		await sendCurrentState(getStoredSettings(), { message: notice });
		return;
	}
	await send(withExtra(checkedState("loggedIn", check), { message: notice, justLoggedIn: true }));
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
	const start = getStoredSettings();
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
		await finishLogin(baseUrl, apiKey, start);
	} catch (err) {
		// A newer attempt, or Log out, has taken over the panel.
		if (attempt.signal.aborted) return;
		// Only this attempt's slot: a newer one may have started while this one was saving.
		if (pending === attempt) pending = null;
		const reason = err instanceof Error ? err.message : String(err);
		streamDeck.logger.warn(`Log in failed: ${reason}`);
		if (loginPending()) return;
		await sendCurrentState(getStoredSettings(), { message: reason });
	}
}

/**
 * Clears the login key, then revokes it on the bot; it stays cleared if the bot can't be reached.
 * @returns Resolves once the outcome is sent.
 */
async function logOut(): Promise<void> {
	pending?.abort();
	pending = null;
	const { serverUrl, loginServerUrl, apiKey } = getStoredSettings();
	if (!loginServerUrl) {
		await send({ event: "authState", status: "loggedOut" });
		return;
	}
	// Forget it before asking the bot, so nothing that happens meanwhile can leave it saved.
	await saveGlobalSettings({ serverUrl, apiKey: "" });
	await send({ event: "authState", status: "loggedOut", settingsChanged: true });
	const revoked = await revokeKey(loginServerUrl, apiKey);
	const message = revoked ? undefined : "Logged out here, but the bot couldn't be reached: the key may still be listed on the API Keys page.";
	const now = getStoredSettings();
	// A login or a pasted key that arrived while the bot was answering is what's shown.
	if (loginPending() || now.apiKey) await sendCurrentState(now, { message });
	else if (message) await send({ event: "authState", status: "loggedOut", message });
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
	// Without the saved settings a login key can't be told from a pasted one, so send it nowhere.
	if (!hasGlobalSettings()) {
		const reason = "Couldn't read the saved settings. Restart Stream Deck.";
		await send({ event: "authState", status: "loggedOut", message: reason });
		return;
	}
	if (event === "logIn") await logIn(panel);
	else if (event === "logOut") await logOut();
	else await sendCurrentState(panel);
}

/**
 * Revokes the login key when a different key is pasted over it: the plugin forgets it then, so
 * nothing later could.
 */
function watchForReplacedLogin(): void {
	let login: GlobalSettings | undefined;
	onGlobalSettingsChanged(() => {
		const now = getStoredSettings();
		const old = login;
		login = now.loginServerUrl ? now : undefined;
		// Only a pasted key: Log in and Log out revoke the keys they replace themselves.
		if (login || !old?.loginServerUrl || !now.apiKey || now.apiKey === old.apiKey) return;
		void revokeKey(old.loginServerUrl, old.apiKey).then((revoked) => {
			if (!revoked) streamDeck.logger.warn("Couldn't revoke the login key a pasted key replaced.");
		});
	});
}

/**
 * Starts answering settings panels' login messages, and revoking login keys that pasted keys
 * replace. Call once, before `streamDeck.connect()`.
 */
export function initAuthInspector(): void {
	watchForReplacedLogin();
	streamDeck.ui.onSendToPlugin((ev) => {
		handleAuthMessage(ev.payload).catch((err: unknown) => {
			streamDeck.logger.error(`Login request failed: ${String(err)}`);
		});
	});
}
