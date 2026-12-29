import { createHash, randomBytes } from "node:crypto";
import { botFetch, KEY_EXPIRED_MESSAGE } from "./apiClient";
import { startLoopbackCallback } from "./loopbackCallback";

/** What a Stream Deck key may do. `companion.events` is deliberately never asked for. */
export const LOGIN_PERMISSIONS = [
	"sfx.play",
	"voice.control",
	"commands.trigger",
	"commands.manage",
	"raffle.start",
	"videos.play",
];

/** How long the user has to allow access in the browser. */
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

/** One run of the browser login. */
export interface LoginRequest {
	/** The bot's normalised base URL. */
	baseUrl: string;
	/** This computer's name, shown on the consent page and in the key's name. */
	deviceName: string;
	/**
	 * Opens the login page in the user's browser.
	 * @param url The page to open.
	 */
	openBrowser(url: string): Promise<void>;
	/** Abandons the login. */
	signal: AbortSignal;
	/** How long to wait for the browser; 5 minutes when omitted. */
	timeoutMs?: number;
}

/** What `GET /api/key` says about a key. */
export type KeyCheck =
	| { state: "ok"; name?: string }
	| { state: "rejected"; error: string }
	| { state: "unreachable"; error: string };

/**
 * A fresh random value for the OAuth `state` or the PKCE verifier.
 * @returns 32 random bytes as 43 base64url characters.
 */
function randomToken(): string {
	return randomBytes(32).toString("base64url");
}

/**
 * The bot's login page for this attempt.
 * @param request The login being run.
 * @param redirectUri Where the bot sends the browser afterwards.
 * @param state Echoed back by the redirect.
 * @param verifier The PKCE verifier, of which only the S256 challenge is sent.
 * @returns The `/companion/login` URL.
 */
function loginUrl(request: LoginRequest, redirectUri: string, state: string, verifier: string): string {
	const query = new URLSearchParams({
		redirect_uri: redirectUri,
		state,
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		app_name: "Stream Deck",
		device_name: request.deviceName,
		permissions: LOGIN_PERMISSIONS.join(" "),
	});
	return `${request.baseUrl}/companion/login?${query.toString()}`;
}

/**
 * Swaps the one-time code for a key.
 * @param baseUrl The bot's base URL.
 * @param code The code from the redirect.
 * @param verifier The PKCE verifier behind the challenge sent with the login.
 * @returns The new key.
 * @throws With the message to show when the bot doesn't hand one out.
 */
async function exchangeCode(baseUrl: string, code: string, verifier: string): Promise<string> {
	const result = await botFetch<{ token?: unknown } | null>(`${baseUrl}/api/companion/oauth/token`, {
		method: "POST",
		// The code and verifier go to the configured bot and nowhere else.
		redirect: "error",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code, code_verifier: verifier }),
	});
	if (!result.ok) {
		throw new Error(result.error === "key_limit" ? "You have too many API keys — delete one on the API Keys page" : result.error);
	}
	const token = result.data?.token;
	if (typeof token !== "string" || !token.trim()) throw new Error("The bot didn't send a key");
	return token;
}

/**
 * Runs the loopback OAuth flow (the same one as `LoopbackOAuthClient` in BCUK-Companion-Core):
 * opens the bot's login page, waits for its redirect to `127.0.0.1` and exchanges the code.
 * @param request How to reach the bot and the browser.
 * @returns The new API key.
 * @throws With the message to show if the login is cancelled, abandoned, times out or fails.
 */
export async function loginWithBrowser(request: LoginRequest): Promise<string> {
	const state = randomToken();
	const verifier = randomToken();
	const callback = await startLoopbackCallback(state, request.signal, request.timeoutMs ?? LOGIN_TIMEOUT_MS);
	try {
		await request.openBrowser(loginUrl(request, callback.redirectUri, state, verifier));
		const redirect = await callback.redirect;
		try {
			const token = await exchangeCode(request.baseUrl, redirect.code, verifier);
			redirect.respond("Access allowed. You can close this window; Stream Deck shows whether you're logged in.");
			return token;
		} catch (err) {
			redirect.respond("Login failed. You can close this window; Stream Deck says why.");
			throw err;
		}
	} finally {
		callback.close();
	}
}

/**
 * Whether a failed request is the bot refusing the key, not just any 401 (e.g. a proxy's page).
 * @param result The failed request's status and error.
 * @returns True for the bot's own refusal.
 */
function botRejected(result: { status: number | null; error: string }): boolean {
	return result.status === 401 && (result.error === "Unauthorized" || result.error === KEY_EXPIRED_MESSAGE);
}

/**
 * Revokes a key on the bot that issued it.
 * @param baseUrl The bot's base URL.
 * @param apiKey The key, which authenticates its own revocation.
 * @returns True once the key no longer works (the bot refusing it already counts); false if that
 *   couldn't be confirmed, including a 401 that didn't come from the bot (e.g. a proxy's page).
 */
export async function revokeKey(baseUrl: string, apiKey: string): Promise<boolean> {
	const result = await botFetch(`${baseUrl}/api/companion/token/revoke`, {
		method: "POST",
		redirect: "error",
		headers: { Authorization: `Bearer ${apiKey}` },
	}, 10_000);
	return result.ok || botRejected(result);
}

/**
 * Asks the bot about a key, for the login state shown in the settings panel.
 * @param baseUrl The bot's base URL.
 * @param apiKey The key to ask about.
 * @returns The owner's name for a working key, `rejected` for one the bot refuses, or
 *   `unreachable` when it couldn't say.
 */
export async function checkKey(baseUrl: string, apiKey: string): Promise<KeyCheck> {
	const result = await botFetch<{ owner?: { displayName?: unknown } } | null>(`${baseUrl}/api/key`, {
		redirect: "error",
		headers: { Authorization: `Bearer ${apiKey}` },
	}, 10_000);
	if (!result.ok) {
		return { state: botRejected(result) ? "rejected" : "unreachable", error: result.error };
	}
	const name = result.data?.owner?.displayName;
	return { state: "ok", name: typeof name === "string" ? name : undefined };
}
