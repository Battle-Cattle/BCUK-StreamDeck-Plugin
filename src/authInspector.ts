import streamDeck from "@elgato/streamdeck";
import { type PanelConnection, resendState, send, sendCurrentState } from "./authState";
import {
	getStoredSettings,
	hasGlobalSettings,
	persistSettings,
	saveGlobalSettings,
	whenGlobalSettingsLoaded,
} from "./globalSettings";
import { asObject, type JsonObject, type JsonValue } from "./json";
import { logIn, logOut } from "./loginFlow";
import { isRevoking, onRevocationStatusChanged, revokeNow } from "./revocations";

/**
 * Saves a settings panel's Server URL and key. A panel whose copy predates a key change (a Log in
 * or Log out, say) would undo it, so only its Server URL is taken and it's told to read again. So is
 * one choosing a key whose revocation request is out, which may be dead by the time it answers.
 * @param panel The panel's form values.
 * @param keyRevision The key revision the panel last read, if any.
 * @returns Resolves once saved and the panel is told.
 */
async function saveConnection(panel: PanelConnection, keyRevision: unknown): Promise<void> {
	const old = getStoredSettings();
	const outdated = (typeof keyRevision === "number" ? keyRevision : 0) < (old.keyRevision ?? 0);
	const stale = outdated || isRevoking(panel.apiKey);
	const apiKey = stale ? old.apiKey : panel.apiKey;
	const saving = saveGlobalSettings({
		serverUrl: panel.serverUrl.trim(),
		apiKey,
		// An unchanged key is still the login's; a different one was pasted.
		...(apiKey === old.apiKey && old.loginServerUrl ? { loginServerUrl: old.loginServerUrl } : {}),
	});
	// Read before the write finishes, so a later change isn't passed off as this panel's.
	const saved = getStoredSettings().keyRevision;
	await saving.catch(() => void persistSettings());
	if (apiKey !== old.apiKey) void revokeNow(old.apiKey);
	await streamDeck.ui.sendToPropertyInspector(
		stale ? { event: "settingsSaved", stale } : { event: "settingsSaved", keyRevision: saved ?? 0 },
	);
}

/**
 * Reads the form values a panel sent with its request.
 * @param message The panel's message.
 * @returns The Server URL and key, each empty if missing.
 */
function readPanel(message: JsonObject): PanelConnection {
	const { serverUrl, apiKey } = message;
	return {
		serverUrl: typeof serverUrl === "string" ? serverUrl : "",
		apiKey: typeof apiKey === "string" ? apiKey : "",
	};
}

/**
 * Handles a settings panel's connection and login messages; others belong to the actions.
 * @param payload Whatever JSON the panel sent.
 * @returns Resolves once the request has been dealt with.
 */
export async function handleAuthMessage(payload: JsonValue): Promise<void> {
	const message = asObject(payload);
	const event = message?.event;
	if (event !== "saveConnection" && event !== "getAuthState" && event !== "logIn" && event !== "logOut") return;
	const panel = readPanel(message ?? {});
	await whenGlobalSettingsLoaded();
	// Without the saved settings a login key can't be told from a pasted one, so send it nowhere.
	if (!hasGlobalSettings()) {
		const reason = "Couldn't read the saved settings. Restart Stream Deck.";
		await send({ event: "authState", status: "loggedOut", message: reason });
		return;
	}
	if (event === "saveConnection") await saveConnection(panel, message?.keyRevision);
	else if (event === "logIn") await logIn(panel);
	else if (event === "logOut") await logOut();
	else await sendCurrentState(panel);
}

/**
 * Starts answering settings panels' connection and login messages. Call once, before `streamDeck.connect()`.
 */
export function initAuthInspector(): void {
	onRevocationStatusChanged(() => {
		resendState().catch((err: unknown) => {
			streamDeck.logger.warn(`Couldn't update the panel: ${String(err)}`);
		});
	});
	streamDeck.ui.onSendToPlugin((ev) => {
		handleAuthMessage(ev.payload).catch((err: unknown) => {
			streamDeck.logger.error(`Panel request failed: ${String(err)}`);
		});
	});
}
