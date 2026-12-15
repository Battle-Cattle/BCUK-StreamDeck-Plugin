import { action, type KeyDownEvent, SingletonAction } from "@elgato/streamdeck";
import { apiRequest, logFailure, QUICK_KEY_PRESS_TIMEOUT_MS } from "../apiClient";
import { getConnection } from "../globalSettings";
import { pressRequest } from "../keyRequest";
import { clearLastJoinedGuildIdIfUnchanged, getGuildStateGeneration, getLastJoinedGuildId } from "../voiceState";

/** Statuses that say nothing about the guild: timeout, throttling, and bad or missing credentials. */
const NOT_STALE_STATUSES: ReadonlySet<number> = new Set([401, 403, 408, 429]);

/**
 * Whether a failed leave shows the bot rejected the named guild (a client error such as "not in
 * voice"), rather than a timeout, throttle, auth failure or server fault that says nothing about the guild.
 * @param status The HTTP status, or null when the bot never answered.
 * @returns True when the remembered guild should be treated as stale.
 */
function isStaleGuildRejection(status: number | null): boolean {
	if (status === null || NOT_STALE_STATUSES.has(status)) {
		return false;
	}
	return status >= 400 && status < 500;
}

@action({ UUID: "com.expiredminotaur.bcuk.leave" })
export class LeaveVoiceAction extends SingletonAction {
	/**
	 * Tells the bot to leave voice, showing OK or an alert on the key. When the remembered guild is
	 * rejected as stale by the bot (e.g. it already left), forgets it and retries once without a guild so
	 * the bot finds the key owner's server itself.
	 * @param ev The key press, whose key shows the result.
	 */
	override async onKeyDown(ev: KeyDownEvent): Promise<void> {
		const guildId = getLastJoinedGuildId();
		if (guildId) {
			const seen = getGuildStateGeneration();
			const result = await apiRequest(getConnection(), "/voice/leave", { guildId }, QUICK_KEY_PRESS_TIMEOUT_MS);
			if (result.ok) {
				clearLastJoinedGuildIdIfUnchanged(seen);
				await ev.action.showOk();
				return;
			}
			if (!isStaleGuildRejection(result.status)) {
				// No answer, throttling or a server fault: the remembered guild may still be right.
				logFailure("Leave Voice", result);
				await ev.action.showAlert();
				return;
			}
			// The bot rejected the remembered guild; it is stale, so drop it and retry without it.
			clearLastJoinedGuildIdIfUnchanged(seen);
		}
		await pressRequest(ev.action, {
			label: "Leave Voice",
			path: "/voice/leave",
			body: {},
			timeoutMs: QUICK_KEY_PRESS_TIMEOUT_MS,
		});
	}
}
