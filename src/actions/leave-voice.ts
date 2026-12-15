import { action, type KeyDownEvent, SingletonAction } from "@elgato/streamdeck";
import { apiRequest, logFailure, QUICK_KEY_PRESS_TIMEOUT_MS } from "../apiClient";
import { getConnection } from "../globalSettings";
import { pressRequest } from "../keyRequest";
import { clearLastJoinedGuildIdIfUnchanged, getGuildStateGeneration, getLastJoinedGuildId, setLastJoinedGuildId } from "../voiceState";

/** The error text the bot sends when the key isn't approved for the guild named in the request. */
const GUILD_NOT_APPROVED_ERROR = "Key not approved for this guild";

/**
 * Whether a failed leave shows the bot rejected the named guild. For an explicit `guildId`,
 * `/voice/leave` answers 200 even when the bot already left (the disconnect is idempotent), so
 * the only guild-specific rejection is 403 with the error "Key not approved for this guild". The
 * error text is checked too because a proxy or another layer can also answer 403, and its body
 * carries a different or generic message. Everything else (401 bad API key, 408/429, 5xx, any
 * other 4xx, no response) says nothing about the guild.
 * @param result The failed response: its HTTP status (null when the bot never answered) and error text.
 * @returns True when the remembered guild should be treated as stale.
 */
function isStaleGuildRejection(result: { status: number | null; error: string }): boolean {
	return result.status === 403 && result.error === GUILD_NOT_APPROVED_ERROR;
}

@action({ UUID: "com.expiredminotaur.bcuk.leave" })
export class LeaveVoiceAction extends SingletonAction {
	/**
	 * Tells the bot to leave voice, showing OK or an alert on the key. When the remembered guild is
	 * rejected as stale by the bot, forgets it and retries once without a guild so the bot finds the
	 * key owner's server itself, unless a newer Join landed meanwhile (then it alerts instead).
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
			if (!isStaleGuildRejection(result)) {
				// No answer, throttling or a server fault: the remembered guild may still be right.
				logFailure("Leave Voice", result);
				await ev.action.showAlert();
				return;
			}
			if (getGuildStateGeneration() !== seen) {
				// A newer Join landed while this Leave was in flight. A guildless retry could now act on
				// that new session, so skip it and alert; the next press names the newer guild.
				logFailure("Leave Voice", result);
				await ev.action.showAlert();
				return;
			}
			// The bot rejected the remembered guild; it is stale, so drop it and retry without it.
			setLastJoinedGuildId(null);
		}
		await pressRequest(ev.action, {
			label: "Leave Voice",
			path: "/voice/leave",
			body: {},
			timeoutMs: QUICK_KEY_PRESS_TIMEOUT_MS,
		});
	}
}
