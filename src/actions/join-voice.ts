import type { JsonObject, JsonValue } from "@elgato/utils";
import { action, type KeyDownEvent, type WillAppearEvent } from "@elgato/streamdeck";
import { fillMissingSettings } from "../buttonSettings";
import { InspectorCatalog } from "../inspectorCatalog";
import { alertNotConfigured, pressRequest } from "../keyRequest";
import { flattenGuildChannels, type VoiceChannel } from "../voiceChannels";
import { getGuildStateGeneration, setLastJoinedGuildId } from "../voiceState";
import { CatalogAction } from "./catalogAction";

/** How long to wait for a join: the bot itself allows 30s for the voice connection. */
const JOIN_VOICE_TIMEOUT_MS = 35_000;

// Per-button settings: just the chosen channel (and its guild, so Leave Voice can target it).
// The channel list for the dropdown lives in `catalog`, not here — see play-sfx.ts for why.
interface JoinVoiceSettings extends JsonObject {
	[key: string]: JsonValue;
	channelId: string;
	guildId: string;
}

/** Presses are numbered so a join that answers late can't undo a later press's record. */
let lastPress = 0;
/** The number of the latest press to record its server. */
let recordedPress = 0;
/** The remembered server's version just after that record; it moves on if Leave Voice clears it. */
let recordedGeneration = 0;

/**
 * Remembers a successful join's server for Leave Voice, unless a later press's record still stands
 * (joins to different servers can answer out of order). Once Leave Voice has cleared that record,
 * an earlier join answering afterwards is the one the bot is now in, so it is recorded.
 * @param press The join's press number.
 * @param guildId The joined server, or "" if the button was saved without one.
 */
function recordJoin(press: number, guildId: string | undefined): void {
	if (press < recordedPress && getGuildStateGeneration() === recordedGeneration) return;
	recordedPress = press;
	setLastJoinedGuildId(guildId || null);
	recordedGeneration = getGuildStateGeneration();
}

@action({ UUID: "com.expiredminotaur.bcuk.join" })
export class JoinVoiceAction extends CatalogAction<JoinVoiceSettings, VoiceChannel> {
	/** Creates the action with its voice channel dropdown list. */
	constructor() {
		super(
			new InspectorCatalog<VoiceChannel>({
				label: "channels",
				path: "/voice/channels",
				parse: (body) => (Array.isArray(body.guilds) ? flattenGuildChannels(body.guilds) : null),
				loadedEvent: "channelsLoaded",
				errorEvent: "channelsError",
				listKey: "channels",
			}),
			"refreshChannels",
		);
	}

	/**
	 * Tells the bot to join the button's configured channel, showing OK or an alert.
	 * @param ev The key press, carrying the button's chosen channel and guild.
	 */
	override async onKeyDown(ev: KeyDownEvent<JoinVoiceSettings>): Promise<void> {
		const { channelId, guildId } = ev.payload.settings;
		if (!channelId) {
			await alertNotConfigured(ev.action, "Join Voice: no channel configured.");
			return;
		}
		const press = ++lastPress;
		await pressRequest(ev.action, {
			label: "Join Voice",
			path: "/voice/join",
			body: { channelId },
			timeoutMs: JOIN_VOICE_TIMEOUT_MS,
			onOk: () => recordJoin(press, guildId),
		});
	}

	/**
	 * Gives a button whatever channel or server field it lacks, so later events carry the expected
	 * shape.
	 * @param ev The appearance event, carrying the button's saved settings (`{}` on a new button).
	 */
	override async onWillAppear(ev: WillAppearEvent<JoinVoiceSettings>): Promise<void> {
		await fillMissingSettings(ev.action, ev.payload.settings, { channelId: "", guildId: "" });
	}
}
