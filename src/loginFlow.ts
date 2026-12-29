import { hostname } from "node:os";
import streamDeck from "@elgato/streamdeck";
import { checkKey, loginWithBrowser } from "./appLogin";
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
import {
	connectionFor,
	type GlobalSettings,
	getAcceptedKey,
	getKeyChanges,
	getStoredSettings,
	persistSettings,
	saveGlobalSettings,
} from "./globalSettings";
import { discardKey, revokeNow } from "./revocations";
import { isPlainHttpToRemote, normalizeServerUrl } from "./serverUrl";

/**
 * Saves a new login key. If Stream Deck won't store it, the key is revoked and the old settings are
 * put back, so nothing uses a key that a restart would lose.
 * @param baseUrl The bot that issued the key.
 * @param apiKey The new key.
 * @returns The settings it replaced.
 */
async function storeLogin(baseUrl: string, apiKey: string): Promise<GlobalSettings> {
	const old = getStoredSettings();
	const serverUrl = old.serverUrl || baseUrl;
	try {
		await saveGlobalSettings({ serverUrl, apiKey, loginServerUrl: baseUrl });
	} catch (err) {
		// A newer write that Stream Deck accepted holds the key, so the login is stored after all.
		if (getAcceptedKey() === apiKey) return old;
		// Unless something newer (e.g. Log out) has been saved meanwhile. This restores the cached
		// copy even if the write fails too.
		const current = getStoredSettings();
		if (current.apiKey === apiKey) {
			// A Server URL edited while the write was pending is kept.
			const kept = current.serverUrl === serverUrl ? old.serverUrl : current.serverUrl;
			await saveGlobalSettings({ ...old, serverUrl: kept }).catch(() => void persistSettings());
		}
		// Whatever replaced the new key, here or meanwhile, left it to be revoked.
		void revokeNow(apiKey);
		throw err;
	}
	return old;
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
		void discardKey(baseUrl, apiKey);
		const message = "The connection changed while you were logging in, so nothing was saved. Log in again.";
		await sendCurrentState(getStoredSettings(), { message });
		return;
	}
	const old = await storeLogin(baseUrl, apiKey);
	// The replaced login is revoked; a pasted key isn't pending, as other computers may be using it.
	const revoked = revokeNow(old.apiKey);
	// A key logged out or replaced while it was being stored is sent nowhere, not even to be checked.
	if (getStoredSettings().apiKey !== apiKey) {
		await revoked;
		return;
	}
	const [check] = await Promise.all([checkKey(baseUrl, apiKey), revoked]);
	// Log out, a pasted key or another Log in may have happened while the bot was answering. A mere
	// status check mustn't stop this state, as only it tells the panel to reload its list.
	if (loginPending() || getStoredSettings().apiKey !== apiKey) return;
	// A Server URL edit meanwhile means this login no longer describes the connection.
	if (normalizeServerUrl(getStoredSettings().serverUrl) !== baseUrl) {
		await sendCurrentState(getStoredSettings());
		return;
	}
	await send(withExtra(checkedState("loggedIn", check), { justLoggedIn: true }));
}

/**
 * Why a login can't start with this Server URL.
 * @param baseUrl The normalised Server URL, or null if there's none.
 * @returns The message to show, or undefined when it can.
 */
function loginRefusal(baseUrl: string | null): string | undefined {
	if (!baseUrl) return "Enter the Server URL first.";
	// The login hands a new key over this connection, so another machine must be reached over HTTPS.
	if (isPlainHttpToRemote(baseUrl)) return "Log in needs an https:// Server URL. For plain HTTP, use an API key instead.";
	return undefined;
}

/**
 * Logs in through the browser and saves the key. Pressing Log in again restarts: the earlier
 * attempt is abandoned.
 * @param panel The panel's Server URL.
 * @returns Resolves once the attempt has finished and its outcome is sent.
 */
export async function logIn(panel: PanelConnection): Promise<void> {
	const baseUrl = normalizeServerUrl(panel.serverUrl);
	const refusal = loginRefusal(baseUrl);
	if (!baseUrl || refusal) {
		// A pasted key stays in use whatever Log in says; a login key for another server is withheld.
		const inUse = baseUrl !== null && connectionFor(panel.serverUrl, panel.apiKey).apiKey !== "";
		await send({ event: "authState", status: inUse ? "apiKey" : "loggedOut", message: refusal });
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
			void discardKey(baseUrl, apiKey);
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
		await sendCurrentState(getStoredSettings(), { message: reason, settingsChanged: true });
	}
}

/**
 * Clears the login key, then revokes it on the bot; it stays cleared if the bot can't be reached,
 * and the revocation is retried. If neither the clear is stored nor the bot reached, the login is
 * put back so Log out can be tried again.
 * @returns Resolves once the outcome is sent.
 */
export async function logOut(): Promise<void> {
	abandonAttempt();
	const old = getStoredSettings();
	const { serverUrl, loginServerUrl, apiKey } = old;
	if (!loginServerUrl) {
		await send({ event: "authState", status: "loggedOut" });
		return;
	}
	// Forget it before asking the bot, so nothing that happens meanwhile can leave it saved.
	const clearing = saveGlobalSettings({ serverUrl, apiKey: "" });
	// Read before the write finishes, so a change made meanwhile isn't counted as this Log out's.
	const clearedAt = getKeyChanges();
	const cleared = await clearing.then(() => true, (err: unknown) => {
		streamDeck.logger.error(`Couldn't clear the login from the settings: ${String(err)}`);
		return false;
	});
	// The revocation mustn't depend on the panel hearing about it.
	const revoking = revokeNow(apiKey);
	await send({ event: "authState", status: "loggedOut", settingsChanged: true }).catch((err: unknown) => {
		streamDeck.logger.warn(`Couldn't tell the panel about Log out: ${String(err)}`);
	});
	await reportLogOut(old, clearedAt, cleared, await revoking);
}

/**
 * Tells the panel how Log out ended, when there's more to say than that it's logged out.
 * @param old The settings from before Log out.
 * @param clearedAt The key-change count Log out left, to tell whether anything has changed the key since.
 * @param cleared Whether Stream Deck stored the cleared key.
 * @param revoked Whether the bot confirmed the key no longer works.
 * @returns Resolves once any further state is sent.
 */
async function reportLogOut(
	old: GlobalSettings,
	clearedAt: number,
	cleared: boolean,
	revoked: boolean,
): Promise<void> {
	// A login or a pasted key that arrived while the bot was answering is what's shown.
	const replaced = loginPending() || getStoredSettings().apiKey !== "";
	let message: string | undefined;
	const current = getStoredSettings();
	if (!revoked && !cleared && !replaced && getKeyChanges() === clearedAt) {
		// Into the current settings, so a Server URL edited meanwhile is kept.
		await saveGlobalSettings({ ...old, serverUrl: current.serverUrl }).catch(() => void persistSettings());
		message = "Couldn't log out: the settings weren't saved and the bot couldn't be reached. Try again.";
		await sendCurrentState(getStoredSettings(), { message, settingsChanged: true });
		return;
	}
	// The panel says the settings are unsaved for as long as they are.
	if (!cleared) void persistSettings();
	if (replaced) await sendCurrentState(getStoredSettings(), { message });
	else if (message || !revoked || !cleared) await send({ event: "authState", status: "loggedOut", message });
}
