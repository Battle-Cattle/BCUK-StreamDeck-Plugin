import { asObject, type JsonObject, type JsonValue } from "./json";
import streamDeck from "@elgato/streamdeck";
import { type Connection, normalizeServerUrl, warnIfInsecure } from "./serverUrl";

/** A login key the plugin no longer uses, kept only until the bot confirms it's revoked. */
export interface PendingRevocation extends JsonObject {
	/** The normalised URL of the bot that issued it. */
	serverUrl: string;
	apiKey: string;
}

/**
 * Plugin-wide settings shared by every action. Only the plugin writes them: property inspectors ask
 * it to (`saveConnection`), so a panel's out-of-date copy is never stored.
 */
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
	 * Counts the changes to `apiKey`. A settings panel sends back the one it last read, so a save
	 * made from a copy that predates a change can be told apart. Absent until the first.
	 */
	keyRevision?: number;
	/** Replaced or logged-out login keys still to be revoked. Absent when there are none. */
	pendingRevocations?: PendingRevocation[];
}

let globalSettings: GlobalSettings = { serverUrl: "", apiKey: "" };
let globalSettingsLoaded = false;
const globalSettingsListeners = new Set<() => void>();
const storedListeners = new Set<(stored: GlobalSettings) => void>();
const saveStatusListeners = new Set<() => void>();
// Whether the latest write was rejected, how many writes have started, and the timer for writing again.
let unsaved = false;
let writesStarted = 0;
// The key in the newest write Stream Deck accepted, or in what it delivered, and which write that was.
let acceptedKey = "";
let acceptedWrite = 0;
const writeRetry: { timer?: NodeJS.Timeout } = {};
let markLoaded: () => void;
const firstDelivery = new Promise<void>((resolve) => {
	markLoaded = resolve;
});

/**
 * Starts tracking the global settings. Call once, before `streamDeck.connect()`. Stream Deck sends
 * them in reply to the initial request; later changes are all the plugin's own.
 */
export function initGlobalSettings(): void {
	streamDeck.settings.onDidReceiveGlobalSettings((ev) => applyDelivery(ev.settings));
	streamDeck.settings.getGlobalSettings().then(
		// A delivery that arrived while the request was in flight is newer, so the reply mustn't replace it.
		(settings) => {
			if (!globalSettingsLoaded) applyDelivery(settings);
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
 * Registers a callback run each time Stream Deck accepts a write. Until then a change is only in
 * memory, and a restart would undo it.
 * @param listener Called with what was stored.
 */
export function onSettingsStored(listener: (stored: GlobalSettings) => void): void {
	storedListeners.add(listener);
}

/**
 * Registers a callback run when Stream Deck starts rejecting writes, or accepts one again.
 * @param listener Called with no arguments; read the state with {@link hasUnsavedSettings}.
 */
export function onSaveStatusChanged(listener: () => void): void {
	saveStatusListeners.add(listener);
}

/**
 * Whether the latest write was rejected, so a restart would load something older.
 * @returns True until a later write is accepted.
 */
export function hasUnsavedSettings(): boolean {
	return unsaved;
}

/**
 * Records whether the latest write was rejected, telling the listeners when that changes.
 * @param value True after a rejection, false after an accepted write.
 */
function setUnsaved(value: boolean): void {
	if (unsaved === value) return;
	unsaved = value;
	for (const listener of saveStatusListeners) listener();
}

/**
 * The key a restart would load, as far as Stream Deck has confirmed.
 * @returns The key in the newest accepted write or delivery.
 */
export function getAcceptedKey(): string {
	return acceptedKey;
}

/**
 * Writes settings to Stream Deck and tells the stored listeners.
 * @param settings The complete settings.
 * @returns Resolves once Stream Deck has been sent them.
 */
async function store(settings: GlobalSettings): Promise<void> {
	const started = ++writesStarted;
	// Each write holds everything, so only the latest one says whether the settings are saved.
	const report = (rejected: boolean) => {
		if (started === writesStarted) setUnsaved(rejected);
	};
	try {
		await streamDeck.settings.setGlobalSettings(settings);
	} catch (err) {
		report(true);
		throw err;
	}
	report(false);
	if (started > acceptedWrite) {
		acceptedWrite = started;
		acceptedKey = settings.apiKey;
	}
	for (const listener of storedListeners) listener(settings);
}

// How long to wait before each further attempt to write the settings; the last delay repeats.
const WRITE_RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 300_000] as const;

/**
 * Writes the current settings again after a write Stream Deck rejected, retrying until it accepts
 * them: what's left stored would otherwise be loaded after a restart. It writes what's current at the
 * time, so it can't overwrite anything newer.
 * @param attempt How many attempts have failed so far.
 * @returns Resolves once this attempt is over; a retry runs later.
 */
export async function persistSettings(attempt = 0): Promise<void> {
	clearTimeout(writeRetry.timer);
	try {
		await store(globalSettings);
	} catch (err) {
		streamDeck.logger.error(`Couldn't save the settings: ${String(err)}`);
		const delay = WRITE_RETRY_DELAYS_MS[Math.min(attempt, WRITE_RETRY_DELAYS_MS.length - 1)];
		// Only one retry waits at a time, however many writes have failed.
		clearTimeout(writeRetry.timer);
		writeRetry.timer = setTimeout(() => void persistSettings(attempt + 1), delay);
	}
}

// Every change to the cached key since start, whether the panel or the plugin made it.
let keyChanges = 0;

/**
 * How many times the key has changed since start. Unlike `keyRevision` it isn't stored, so it starts from zero.
 * @returns The count, to compare with an earlier one.
 */
export function getKeyChanges(): number {
	return keyChanges;
}

/**
 * Takes a delivery from Stream Deck: what it holds is what a restart would load.
 * @param raw The settings as stored by Stream Deck.
 */
function applyDelivery(raw: JsonObject): void {
	applyGlobalSettings(raw);
	acceptedKey = globalSettings.apiKey;
}

/**
 * Caches new global settings and tells the listeners.
 * @param raw The settings as Stream Deck stores them.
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
 * another key has replaced it, and one waiting to be revoked is withheld from every server.
 * @param serverUrl The Server URL to call.
 * @param apiKey The key that would be sent.
 * @returns The connection, with an empty key when `apiKey` must not be sent there.
 */
export function connectionFor(serverUrl: string, apiKey: string): Connection {
	const issuer = loginIssuers.get(apiKey);
	const withheld = (issuer !== undefined && normalizeServerUrl(serverUrl) !== issuer)
		|| globalSettings.pendingRevocations?.some((pending) => pending.apiKey === apiKey);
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
 * Caches and writes new settings. Stream Deck doesn't echo the plugin's own save back to it, so the
 * cached copy and the listeners are updated here. A pending key that's chosen again is still a
 * login's, so it takes back the server that issued it.
 * @param settings The complete settings, except the key revision and pending revocations.
 * @param pending The revocations to keep; the key in use is never one of them.
 * @returns Resolves once Stream Deck has been sent them.
 */
async function write(settings: GlobalSettings, pending: PendingRevocation[]): Promise<void> {
	const next = { ...settings };
	const revision = (globalSettings.keyRevision ?? 0) + (next.apiKey === globalSettings.apiKey ? 0 : 1);
	if (revision > 0) next.keyRevision = revision;
	const reclaimed = pending.find((entry) => entry.apiKey === next.apiKey);
	if (reclaimed) next.loginServerUrl = reclaimed.serverUrl;
	const kept = pending.filter((entry) => entry !== reclaimed && entry.apiKey !== next.apiKey);
	if (kept.length > 0) next.pendingRevocations = kept;
	else delete next.pendingRevocations;
	applyGlobalSettings(next);
	await store(next);
}

/**
 * The revocations waiting for the bot's confirmation.
 * @returns The cached list, empty when there are none.
 */
export function getPendingRevocations(): PendingRevocation[] {
	return globalSettings.pendingRevocations ?? [];
}

/**
 * Saves new global settings. A login key they replace or clear is added to the pending revocations
 * in the same write, so it isn't forgotten before the bot confirms it's revoked.
 * @param settings The complete settings; their `pendingRevocations` is ignored.
 * @returns Resolves once Stream Deck has been sent them.
 */
export async function saveGlobalSettings(settings: GlobalSettings): Promise<void> {
	const { apiKey, loginServerUrl } = globalSettings;
	const pending = [...getPendingRevocations()];
	if (loginServerUrl !== undefined && apiKey && apiKey !== settings.apiKey) {
		pending.push({ serverUrl: loginServerUrl, apiKey });
	}
	await write(settings, pending);
}

/**
 * Keeps a login key that was never saved as the connection, until it's revoked.
 * @param entry The key and the bot that issued it.
 * @returns Resolves once Stream Deck has been sent it.
 */
export async function addPendingRevocation(entry: PendingRevocation): Promise<void> {
	await write(globalSettings, [...getPendingRevocations(), entry]);
}

/**
 * Drops a key the bot has confirmed no longer works.
 * @param apiKey The revoked key.
 * @returns Resolves once Stream Deck has been sent the change.
 */
export async function removePendingRevocation(apiKey: string): Promise<void> {
	await write(globalSettings, getPendingRevocations().filter((entry) => entry.apiKey !== apiKey));
}

/**
 * Reads the stored list of revocations, dropping malformed entries.
 * @param raw The stored `pendingRevocations` value.
 * @returns The well-formed entries.
 */
function readRevocations(raw: JsonValue | undefined): PendingRevocation[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((entry) => {
		const { serverUrl, apiKey } = asObject(entry) ?? {};
		return typeof serverUrl === "string" && serverUrl && typeof apiKey === "string" && apiKey
			? [{ serverUrl, apiKey }]
			: [];
	});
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
	const pending = readRevocations(raw.pendingRevocations);
	if (pending.length > 0) settings.pendingRevocations = pending;
	return settings;
}
