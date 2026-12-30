import streamDeck from "@elgato/streamdeck";
import { revokeKey } from "./appLogin";
import {
	addPendingRevocation,
	getAcceptedKey,
	getPendingRevocations,
	onGlobalSettingsChanged,
	onSettingsStored,
	persistSettings,
	removePendingRevocation,
} from "./globalSettings";

// How long to wait after each failed attempt; the last delay repeats until the bot answers.
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000] as const;

// Per key: the request now out, the failures so far and the timer for the next attempt.
const inFlight = new Map<string, Promise<boolean>>();
const failures = new Map<string, number>();
const timers = new Map<string, NodeJS.Timeout>();
const statusListeners = new Set<() => void>();

/**
 * Registers a callback run after the bot fails to confirm a revocation, or confirms one.
 * @param listener Called with no arguments; read the state with {@link hasUnconfirmedRevocations}.
 */
export function onRevocationStatusChanged(listener: () => void): void {
	statusListeners.add(listener);
}

/**
 * Whether a revocation request for a key is out: using the key again now could leave a dead one saved.
 * @param apiKey The key to ask about.
 * @returns True while the bot hasn't answered.
 */
export function isRevoking(apiKey: string): boolean {
	return inFlight.has(apiKey);
}

/** Runs the status listeners. */
function statusChanged(): void {
	for (const listener of statusListeners) listener();
}

/** Drops the retry and failure of any key that's no longer pending, so it starts afresh if it is again. */
function retireReclaimed(): void {
	const pending = new Set(getPendingRevocations().map((entry) => entry.apiKey));
	for (const [apiKey, timer] of timers) {
		if (pending.has(apiKey)) continue;
		clearTimeout(timer);
		timers.delete(apiKey);
		failures.delete(apiKey);
	}
}

/**
 * Asks the bot once to revoke a pending key, then forgets it or schedules another try.
 * @param serverUrl The bot that issued the key.
 * @param apiKey The key to revoke.
 * @returns True once the key no longer works.
 */
async function attempt(serverUrl: string, apiKey: string): Promise<boolean> {
	const revoked = await revokeKey(serverUrl, apiKey);
	if (revoked) {
		failures.delete(apiKey);
		// If this write fails the key stays stored, and the next start confirms it again.
		await removePendingRevocation(apiKey).catch(() => void persistSettings());
		statusChanged();
		return true;
	}
	// Reclaimed while the bot was being asked: a retry left waiting would block its next revocation.
	if (!getPendingRevocations().some((pending) => pending.apiKey === apiKey)) {
		failures.delete(apiKey);
		return false;
	}
	const count = (failures.get(apiKey) ?? 0) + 1;
	failures.set(apiKey, count);
	streamDeck.logger.warn("Couldn't revoke a previous login key; it will be tried again.");
	const delay = RETRY_DELAYS_MS[Math.min(count, RETRY_DELAYS_MS.length) - 1];
	timers.set(apiKey, setTimeout(() => retry(apiKey), delay));
	statusChanged();
	return false;
}

/**
 * Makes a due retry, unless a restart would still load the key: a replacement not yet stored leaves
 * it in use. The write that stores it then sends the request.
 * @param apiKey The key to revoke.
 */
function retry(apiKey: string): void {
	timers.delete(apiKey);
	if (apiKey !== getAcceptedKey()) void revokeNow(apiKey);
}

/**
 * Revokes a key now if it's pending, joining any attempt already out.
 * @param apiKey The key to revoke.
 * @returns True if the key no longer works or isn't one to revoke, false if the bot couldn't confirm it.
 */
export function revokeNow(apiKey: string): Promise<boolean> {
	const running = inFlight.get(apiKey);
	if (running) return running;
	const entry = getPendingRevocations().find((pending) => pending.apiKey === apiKey);
	if (!entry) return Promise.resolve(true);
	clearTimeout(timers.get(apiKey));
	timers.delete(apiKey);
	const started = attempt(entry.serverUrl, apiKey).finally(() => inFlight.delete(apiKey));
	inFlight.set(apiKey, started);
	return started;
}

/**
 * Revokes a login key that isn't going to be used, keeping it until the bot confirms.
 * @param serverUrl The bot that issued the key.
 * @param apiKey The unused key.
 * @returns True once the key no longer works, false if it's left to be retried.
 */
export async function discardKey(serverUrl: string, apiKey: string): Promise<boolean> {
	await addPendingRevocation({ serverUrl, apiKey }).catch(() => void persistSettings());
	// Storing it may already have had an attempt made and failed.
	return timers.has(apiKey) ? false : revokeNow(apiKey);
}

/**
 * Whether the bot has failed to confirm any revocation still pending.
 * @returns True while a previous key may still work.
 */
export function hasUnconfirmedRevocations(): boolean {
	return getPendingRevocations().some((pending) => failures.has(pending.apiKey));
}

/**
 * Revokes the keys left from earlier runs once the settings arrive, and any key a later write
 * stores as pending, whichever operation put it there. A key with a retry due keeps its delay. Call
 * once, before `streamDeck.connect()`.
 */
export function initRevocations(): void {
	let resumed = false;
	onGlobalSettingsChanged(() => {
		retireReclaimed();
		if (resumed) return;
		resumed = true;
		for (const { apiKey } of getPendingRevocations()) void revokeNow(apiKey);
	});
	onSettingsStored(({ pendingRevocations = [] }) => {
		for (const { apiKey } of pendingRevocations) {
			if (!timers.has(apiKey)) void revokeNow(apiKey);
		}
	});
}
