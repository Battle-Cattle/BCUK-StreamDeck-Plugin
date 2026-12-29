import type { JsonObject, JsonValue } from "./json";
import streamDeck from "@elgato/streamdeck";
import { type Connection, normalizeServerUrl, warnIfInsecure } from "./serverUrl";

/** Plugin-wide settings shared by every action, edited from any action's property inspector. */
export interface GlobalSettings extends JsonObject {
	[key: string]: JsonValue;
	serverUrl: string;
	apiKey: string;
	/**
	 * Set when `apiKey` came from **Log in**: the normalised Server URL that issued it, the only one
	 * it is ever sent to. Absent for a pasted key.
	 */
	loginServerUrl?: string;
	/**
	 * Counts the plugin's own changes to `apiKey`. A settings panel sends back the one it last read,
	 * so a save made from a copy that predates such a change can be told apart. Absent until the first.
	 */
	keyRevision?: number;
}

let globalSettings: GlobalSettings = { serverUrl: "", apiKey: "" };
let globalSettingsLoaded = false;
const globalSettingsListeners = new Set<() => void>();
let markLoaded: () => void;
const firstDelivery = new Promise<void>((resolve) => {
	markLoaded = resolve;
});

/**
 * Starts tracking the global settings. Call once, before `streamDeck.connect()`. Stream Deck sends
 * them in reply to the initial request and again whenever a property inspector saves, so the cached
 * copy stays current.
 */
export function initGlobalSettings(): void {
	streamDeck.settings.onDidReceiveGlobalSettings((ev) => receiveSave(ev.settings));
	streamDeck.settings.getGlobalSettings().then(
		// A save that arrived while the request was in flight is newer, so the reply mustn't replace it.
		(settings) => {
			if (!globalSettingsLoaded) applyGlobalSettings(settings);
		},
		(err: unknown) => {
			streamDeck.logger.error(`Couldn't read the global settings: ${String(err)}`);
			// Release anything waiting, so it fails visibly instead of hanging.
			markLoaded();
		},
	);
}

// Every login key seen since start, with its issuer: a panel can still send one that has been replaced.
const loginIssuers = new Map<string, string>();

/**
 * Takes a settings panel's save. One made from a copy that predates the plugin's last key change
 * (a Log in or Log out) would undo it, so only its Server URL is kept, and the corrected settings
 * are written back.
 * @param raw The settings the panel saved.
 */
function receiveSave(raw: JsonObject): void {
	const saved = readGlobalSettings(raw);
	if ((saved.keyRevision ?? 0) >= (globalSettings.keyRevision ?? 0)) {
		applyGlobalSettings(raw);
		return;
	}
	applyGlobalSettings({ ...globalSettings, serverUrl: saved.serverUrl });
	void writeBack();
}

// How long to wait before each further attempt to write a correction.
const WRITE_RETRY_DELAYS_MS = [1000, 5000];

/**
 * Writes the current settings over an out-of-date panel save, trying again if Stream Deck rejects
 * it: what's left stored would otherwise be loaded as current after a restart.
 * @param attempt How many attempts have failed so far.
 * @returns Resolves once this attempt is over; a retry runs later.
 */
async function writeBack(attempt = 0): Promise<void> {
	try {
		await streamDeck.settings.setGlobalSettings(globalSettings);
	} catch (err) {
		streamDeck.logger.error(`Couldn't restore the login in the settings: ${String(err)}`);
		const delay = WRITE_RETRY_DELAYS_MS[attempt];
		if (delay !== undefined) setTimeout(() => void writeBack(attempt + 1), delay);
	}
}

// Every change to the cached key since start, whether the panel or the plugin made it.
let keyChanges = 0;

/**
 * How many times the key has changed since start. Unlike `keyRevision` it counts panel saves too.
 * @returns The count, to compare with an earlier one.
 */
export function getKeyChanges(): number {
	return keyChanges;
}

/**
 * Caches a delivery of the global settings and tells the listeners.
 * @param raw The settings as stored by Stream Deck.
 */
function applyGlobalSettings(raw: JsonObject): void {
	const previousKey = globalSettings.apiKey;
	globalSettings = readGlobalSettings(raw);
	if (globalSettings.apiKey !== previousKey) keyChanges++;
	const { apiKey, loginServerUrl } = globalSettings;
	if (loginServerUrl !== undefined) loginIssuers.set(apiKey, loginServerUrl);
	globalSettingsLoaded = true;
	markLoaded();
	warnIfInsecure(globalSettings.serverUrl);
	for (const listener of globalSettingsListeners) listener();
}

/**
 * Whether the global settings have been received from Stream Deck yet.
 * @returns True once the first global-settings delivery has arrived.
 */
export function hasGlobalSettings(): boolean {
	return globalSettingsLoaded;
}

/**
 * Waits for the global settings, for work started as Stream Deck connects (a key can appear before
 * they arrive).
 * @returns Resolves once the first delivery has arrived, or the initial request has failed.
 */
export function whenGlobalSettingsLoaded(): Promise<void> {
	return firstDelivery;
}

/**
 * Registers a callback run after each global-settings delivery (startup and every save).
 * @param listener Called with no arguments; read the new values with {@link getConnection}.
 */
export function onGlobalSettingsChanged(listener: () => void): void {
	globalSettingsListeners.add(listener);
}

/**
 * The current connection details from the global settings.
 * @returns The saved Server URL and API key (empty strings until they're set or received, and an
 *   empty key while the Server URL isn't the one a login key was issued by).
 */
export function getConnection(): Connection {
	return connectionFor(globalSettings.serverUrl, globalSettings.apiKey);
}

/**
 * The connection for a Server URL and key, which may come from an inspector's form rather than the
 * saved settings. A login key is withheld from any server but the one that issued it, even after
 * another key has replaced it.
 * @param serverUrl The Server URL to call.
 * @param apiKey The key that would be sent.
 * @returns The connection, with an empty key when `apiKey` is a login key for another server.
 */
export function connectionFor(serverUrl: string, apiKey: string): Connection {
	const issuer = loginIssuers.get(apiKey);
	const withheld = issuer !== undefined && normalizeServerUrl(serverUrl) !== issuer;
	return { serverUrl, apiKey: withheld ? "" : apiKey };
}

/**
 * The saved settings as they are, including a login key that {@link getConnection} withholds.
 * @returns A copy of the cached global settings.
 */
export function getStoredSettings(): GlobalSettings {
	return { ...globalSettings };
}

/**
 * Saves new global settings from the plugin. Stream Deck doesn't echo the plugin's own save back to
 * it, so the cached copy and the listeners are updated here.
 * @param settings The complete settings (they replace what's stored).
 * @returns Resolves once Stream Deck has been sent them.
 */
export async function saveGlobalSettings(settings: GlobalSettings): Promise<void> {
	const next = { ...settings };
	const revision = (globalSettings.keyRevision ?? 0) + (next.apiKey === globalSettings.apiKey ? 0 : 1);
	if (revision > 0) next.keyRevision = revision;
	applyGlobalSettings(next);
	await streamDeck.settings.setGlobalSettings(next);
}

/**
 * Reads raw global settings, ignoring fields of the wrong type.
 * @param raw Settings as stored by Stream Deck.
 * @returns The trimmed Server URL and the API key, each empty if unset, and `loginServerUrl` when
 *   the key came from a login.
 */
export function readGlobalSettings(raw: JsonObject): GlobalSettings {
	const settings: GlobalSettings = {
		serverUrl: typeof raw.serverUrl === "string" ? raw.serverUrl.trim() : "",
		apiKey: typeof raw.apiKey === "string" ? raw.apiKey : "",
	};
	if (typeof raw.loginServerUrl === "string" && raw.loginServerUrl) settings.loginServerUrl = raw.loginServerUrl;
	if (typeof raw.keyRevision === "number") settings.keyRevision = raw.keyRevision;
	return settings;
}
