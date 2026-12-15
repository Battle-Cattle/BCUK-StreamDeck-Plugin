import { action, type KeyDownEvent, SingletonAction } from "@elgato/streamdeck";
import { apiRequest, logFailure, QUICK_KEY_PRESS_TIMEOUT_MS } from "../apiClient";
import { getConnection } from "../globalSettings";
import { pressRequest } from "../keyRequest";
import { getLastJoinedGuildId, setLastJoinedGuildId } from "../voiceState";

@action({ UUID: "com.expiredminotaur.bcuk.leave" })
export class LeaveVoiceAction extends SingletonAction {
	/**
	 * Tells the bot to leave voice, showing OK or an alert on the key. When the remembered guild is
	 * rejected by the bot (e.g. it already left), forgets it and retries once without a guild so
	 * the bot finds the key owner's server itself.
	 * @param ev The key press, whose key shows the result.
	 */
	override async onKeyDown(ev: KeyDownEvent): Promise<void> {
		const guildId = getLastJoinedGuildId();
		if (guildId) {
			const result = await apiRequest(getConnection(), "/voice/leave", { guildId }, QUICK_KEY_PRESS_TIMEOUT_MS);
			if (result.ok) {
				setLastJoinedGuildId(null);
				await ev.action.showOk();
				return;
			}
			if (result.status === null) {
				// Network failure: the bot never answered, so the remembered guild may still be right.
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
