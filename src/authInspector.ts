import streamDeck from "@elgato/streamdeck";
import { forgetState, panelAsked, type PanelConnection, resendState, send, sendCurrentState } from "./authState";
import {
	getStoredSettings,
	hasGlobalSettings,
	onSaveStatusChanged,
	persistSettings,
	saveGlobalSettings,
	whenGlobalSettingsLoaded,
} from "./globalSettings";
import { asObject, type JsonObject, type JsonValue } from "./json";
import { logIn, logOut } from "./loginFlow";
import { isRevoking, onRevocationStatusChanged } from "./revocations";

// The panel copies a save has been refused from. A panel counts its own key changes, so a later save
// from one of these could carry an up-to-date revision while still built on the outdated copy.
const refusedCopies = new Set<string>();

/**
 * Whether a panel's save must not choose the key.
 * @param apiKey The key the panel sent.
 * @param keyRevision The key revision the panel sent, if any.
 * @param copy Which read of the settings the panel is editing, if it said.
 * @returns True for an outdated copy, one already refused, or a key being revoked.
 */
function isStaleSave(apiKey: string, keyRevision: unknown, copy: unknown): boolean {
	const outdated = (typeof keyRevision === "number" ? keyRevision : 0) < (getStoredSettings().keyRevision ?? 0);
	const id = typeof copy === "string" ? copy : "";
	const stale = outdated || refusedCopies.has(id) || isRevoking(apiKey);
	if (stale && id) refusedCopies.add(id);
	return stale;
}

/**
 * Saves a settings panel's Server URL and key. A panel whose copy predates a key change (a Log in
 * or Log out, say) would undo it, so only its Server URL is taken and it's told to read again. So is
 * one choosing a key whose revocation request is out, which may be dead by the time it answers.
 * @param panel The panel's form values.
 * @param message The panel's message, with the revision and copy it was edited from.
 * @returns Resolves once saved and the panel is told.
 */
async function saveConnection(panel: PanelConnection, message: JsonObject): Promise<void> {
	const old = getStoredSettings();
	const stale = isStaleSave(panel.apiKey, message.keyRevision, message.copy);
	const apiKey = stale ? old.apiKey : panel.apiKey;
	const saving = saveGlobalSettings({
		serverUrl: panel.serverUrl.trim(),
		apiKey,
		// An unchanged key is still the login's; a different one was pasted.
		...(apiKey === old.apiKey && old.loginServerUrl ? { loginServerUrl: old.loginServerUrl } : {}),
	});
	// Read before the write finishes, so a later change isn't passed off as this panel's.
	const saved = getStoredSettings().keyRevision;
	// A replaced login is only revoked once the write is stored (see `initRevocations`): until then a
	// restart would bring it back.
	await saving.catch(() => void persistSettings());
	// The reply goes to whichever panel is showing now, so it names the copy it answers.
	const reply = { event: "settingsSaved", copy: message.copy };
	await streamDeck.ui.sendToPropertyInspector(stale ? { ...reply, stale } : { ...reply, keyRevision: saved ?? 0 });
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
	panelAsked();
	const panel = readPanel(message ?? {});
	await whenGlobalSettingsLoaded();
	// Without the saved settings a login key can't be told from a pasted one, so send it nowhere.
	if (!hasGlobalSettings()) {
		const reason = "Couldn't read the saved settings. Restart Stream Deck.";
		await send({ event: "authState", status: "loggedOut", message: reason });
		return;
	}
	if (event === "saveConnection") await saveConnection(panel, message ?? {});
	else if (event === "logIn") await logIn(panel);
	else if (event === "logOut") await logOut();
	else await sendCurrentState(panel);
}

/**
 * Starts answering settings panels' connection and login messages. Call once, before `streamDeck.connect()`.
 */
export function initAuthInspector(): void {
	const refresh = () => {
		resendState().catch((err: unknown) => {
			streamDeck.logger.warn(`Couldn't update the panel: ${String(err)}`);
		});
	};
	onRevocationStatusChanged(refresh);
	onSaveStatusChanged(refresh);
	streamDeck.ui.onDidDisappear(forgetState);
	streamDeck.ui.onSendToPlugin((ev) => {
		handleAuthMessage(ev.payload).catch((err: unknown) => {
			streamDeck.logger.error(`Panel request failed: ${String(err)}`);
		});
	});
}
