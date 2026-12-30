import streamDeck from "@elgato/streamdeck";
import { checkKey, type KeyCheck } from "./appLogin";
import { connectionFor, getStoredSettings, hasUnsavedSettings } from "./globalSettings";
import { hasUnconfirmedRevocations } from "./revocations";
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

// Shown with every state for as long as the bot hasn't confirmed a revocation.
const UNREVOKED_NOTICE =
	"A previous login key couldn't be revoked yet. The plugin keeps trying; you can also delete it on that server's API Keys page.";

// Shown with every state while Stream Deck is rejecting the plugin's writes.
const UNSAVED_NOTICE =
	"Stream Deck hasn't saved the latest settings. The plugin keeps trying; check this panel after a restart.";

/** The settings panel's form values that come with each request. */
export interface PanelConnection {
	serverUrl: string;
	apiKey: string;
}

// The login waiting on the browser, if any.
let pending: AbortController | null = null;
// Bumped per state sent, so a slow key check can't overwrite a newer state.
let latestState = 0;
// The last state sent, without the standing notices, to send again when they change.
let lastSent: AuthState | undefined;
// Set from a panel closing until one next asks for something.
let panelClosed = false;
// The action whose panel asked last.
let asker: string | undefined;

/**
 * Starts a login attempt, abandoning any earlier one.
 * @returns The controller that abandons this one.
 */
export function startAttempt(): AbortController {
	abandonAttempt();
	pending = new AbortController();
	return pending;
}

/**
 * Marks an attempt as no longer waiting. A newer one that has started meanwhile is left alone.
 * @param attempt The attempt that has finished.
 */
export function endAttempt(attempt: AbortController): void {
	if (pending === attempt) pending = null;
}

/** Abandons the login waiting on the browser, if any. */
export function abandonAttempt(): void {
	pending?.abort();
	pending = null;
}

/**
 * Whether a login is waiting on the browser; one can start while another request is being handled.
 * @returns True while one is.
 */
export function loginPending(): boolean {
	return pending !== null;
}

/**
 * Sends the state to the open settings panel, with a notice while the settings are unsaved or a
 * previous key is still unrevoked; does nothing visible if it has been closed.
 * @param state The state to show.
 * @returns Resolves once it has been handed to Stream Deck.
 */
export async function send(state: AuthState): Promise<void> {
	latestState++;
	// Nothing is kept for resending while no panel has asked for it.
	if (!panelClosed) lastSent = state;
	await deliver(state);
}

/**
 * Drops the last state and any key check still out, once their panel has closed: another must not be
 * sent them. They're kept when the panel now showing is the one that asked, the closed one being older.
 */
export function forgetState(): void {
	const current = streamDeck.ui.action?.id;
	if (current && current === asker) return;
	latestState++;
	lastSent = undefined;
	panelClosed = true;
}

/**
 * Notes that a panel is asking for something, so states are its to be resent again.
 */
export function panelAsked(): void {
	asker = streamDeck.ui.action?.id;
	panelClosed = false;
}

/**
 * Sends the last state again, so an open panel's notices are current. It doesn't count as
 * a newer state, so a key check still out isn't dropped.
 * @returns Resolves once sent, or at once if nothing has been sent yet.
 */
export async function resendState(): Promise<void> {
	if (!lastSent) return;
	// The one-off flags have been acted on already.
	const state = { ...lastSent };
	delete state.justLoggedIn;
	delete state.settingsChanged;
	await deliver(state);
}

/**
 * Hands a state to Stream Deck for the panel, adding the notices that apply.
 * @param state The state to show.
 * @returns Resolves once it has been handed over.
 */
async function deliver(state: AuthState): Promise<void> {
	let shown = state;
	if (hasUnsavedSettings()) shown = withExtra(shown, { message: UNSAVED_NOTICE });
	if (hasUnconfirmedRevocations()) shown = withExtra(shown, { message: UNREVOKED_NOTICE });
	await streamDeck.ui.sendToPropertyInspector({ ...shown });
}

/**
 * The state for a key the bot has been asked about.
 * @param status What kind of key it is.
 * @param check What the bot said.
 * @returns The state, with a message when the key didn't check out.
 */
export function checkedState(status: "loggedIn" | "apiKey", check: KeyCheck): AuthState {
	if (check.state === "ok") return { event: "authState", status, name: check.name };
	if (check.state === "unreachable") {
		return { event: "authState", status, message: `Couldn't check with the bot: ${check.error}` };
	}
	// An expired key already says what to do; a bare 401 doesn't.
	const message = check.error === "Unauthorized" ? "The bot no longer accepts this key. Log in again." : check.error;
	return { event: "authState", status: "loggedOut", message };
}

/** What an operation adds to the state it reports. */
export type StateExtra = Pick<AuthState, "message" | "justLoggedIn" | "settingsChanged">;

/**
 * Adds an operation's notice and flags to a state, keeping the state's own message.
 * @param state The state.
 * @param extra What to add.
 * @returns The combined state.
 */
export function withExtra(state: AuthState, extra: StateExtra): AuthState {
	const message = [state.message, extra.message].filter(Boolean).join(" ");
	return { ...state, ...extra, message: message || undefined };
}

/**
 * Tells the settings panel whether it's logged in, asking the bot who the key belongs to.
 * @param panel The panel's Server URL and pasted key.
 * @param extra Added to the state: a notice to show after any problem, and `settingsChanged`.
 * @returns Resolves once the state is sent, or dropped for a newer one.
 */
export async function sendCurrentState(panel: PanelConnection, extra: StateExtra = {}): Promise<void> {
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
