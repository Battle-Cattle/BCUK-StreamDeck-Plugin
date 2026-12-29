import streamDeck from "@elgato/streamdeck";
import { revokeKey } from "./appLogin";
import { send, sendCurrentState } from "./authState";
import {
	type GlobalSettings,
	getStoredSettings,
	hasGlobalSettings,
	onGlobalSettingsChanged,
	whenGlobalSettingsLoaded,
} from "./globalSettings";
import { asObject, type JsonValue } from "./json";
import { logIn, logOut } from "./loginFlow";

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
