import { hostname } from "node:os";
import streamDeck from "@elgato/streamdeck";
import { checkKey, loginWithBrowser, revokeKey } from "./appLogin";
import {
	abandonAttempt,
	checkedState,
	endAttempt,
	loginPending,
	type PanelConnection,
	send,
	sendCurrentState,
	startAttempt,
	withExtra,
} from "./authState";
import { type GlobalSettings, getStoredSettings, saveGlobalSettings } from "./globalSettings";
import { normalizeServerUrl } from "./serverUrl";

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
export async function logIn(panel: PanelConnection): Promise<void> {
	const baseUrl = normalizeServerUrl(panel.serverUrl);
	if (!baseUrl) {
		await send({ event: "authState", status: "loggedOut", message: "Enter the Server URL first." });
		return;
	}
	const attempt = startAttempt();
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
		endAttempt(attempt);
		await finishLogin(baseUrl, apiKey, start);
	} catch (err) {
		// A newer attempt, or Log out, has taken over the panel.
		if (attempt.signal.aborted) return;
		// Only this attempt's slot: a newer one may have started while this one was saving.
		endAttempt(attempt);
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
export async function logOut(): Promise<void> {
	abandonAttempt();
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
