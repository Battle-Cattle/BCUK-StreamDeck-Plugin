import type { JsonObject } from "./json";
import streamDeck from "@elgato/streamdeck";
import { type Connection, normalizeServerUrl } from "./serverUrl";

/** Outcome of a call to the bot: its JSON body on success, or the status and error text. */
export type ApiResult<T> =
	| { ok: true; data: T }
	| { ok: false; status: number | null; error: string };

/** Default timeout for a call. */
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Timeout for a key press that should answer almost at once (Play SFX, Leave Voice), so an
 * unreachable server shows the alert on the key within a few seconds instead of twenty.
 */
export const QUICK_KEY_PRESS_TIMEOUT_MS = 5_000;

/** What a call reports for a key the bot says has expired. */
export const KEY_EXPIRED_MESSAGE = "This key has expired — log in again";

type ApiFailure = Extract<ApiResult<never>, { ok: false }>;

/**
 * Calls the bot's Stream Deck API and parses its JSON response. A call succeeds on a 2xx status
 * with a JSON body. The body's `ok` isn't read: the bot sends `ok: false` (with `error`) only on a
 * non-2xx status.
 * @param conn Server URL and API key to use.
 * @param path Path under `/api/streamdeck`, e.g. `/sfx`.
 * @param body JSON body to POST; omit for a GET.
 * @param timeoutMs How long to wait for the whole response, body included.
 * @returns The parsed body on success, otherwise the status (null for network errors) and the
 *   bot's own error message where it sent one.
 */
export async function apiRequest<T>(
	conn: Connection,
	path: string,
	body?: JsonObject,
	timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<ApiResult<T>> {
	const request = buildRequest(conn, path, body);
	if ("error" in request) return request;
	return botFetch<T>(request.url, request.init, timeoutMs);
}

/**
 * Fetches one of the bot's JSON endpoints, with a timeout.
 * @param url The full URL.
 * @param init Fetch options; its `signal` is replaced by the timeout's.
 * @param timeoutMs How long to wait for the whole response, body included.
 * @returns The parsed body on success, otherwise the status (null for network errors) and the
 *   bot's own error message where it sent one.
 */
export async function botFetch<T>(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<ApiResult<T>> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(url, { ...init, signal: controller.signal });
		// Read the body inside the timeout too, not just the headers.
		return toResult<T>(response.status, response.ok, await response.text());
	} catch (err) {
		const aborted = err instanceof Error && err.name === "AbortError";
		return { ok: false, status: null, error: aborted ? "Request timed out" : `Network error — ${describeNetworkError(err)}` };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Describes a failed fetch, including the underlying reason. Node's fetch throws a bare
 * "fetch failed" and keeps the useful part (refused connection, DNS failure, TLS error, closed
 * socket) in `cause`.
 * @param err What fetch threw.
 * @returns The error, followed by its cause's code and message in brackets when it has one.
 */
export function describeNetworkError(err: unknown): string {
	const message = String(err);
	const cause = err instanceof Error ? err.cause : undefined;
	if (typeof cause !== "object" || cause === null) return message;
	const { code, message: causeMessage } = cause as { code?: unknown; message?: unknown };
	const text = typeof causeMessage === "string" ? causeMessage : "";
	// Node's messages usually start with the code already ("connect ECONNREFUSED ..."), so only
	// prefix it when they don't.
	const detail = typeof code === "string" && !text.includes(code) ? [code, text].filter(Boolean).join(": ") : text;
	return detail ? `${message} (${detail})` : message;
}

/**
 * Builds the URL and fetch options for a call, or a failure if the settings aren't usable.
 * @param conn Server URL and API key to use.
 * @param path Path under `/api/streamdeck`.
 * @param body JSON body to POST; omit for a GET.
 * @returns The full URL and fetch options carrying the Bearer key, or a failure (null status)
 *   when the Server URL is invalid or the API key is missing.
 */
function buildRequest(conn: Connection, path: string, body?: JsonObject): { url: string; init: RequestInit } | ApiFailure {
	const baseUrl = normalizeServerUrl(conn.serverUrl);
	if (!baseUrl) return { ok: false, status: null, error: "Server URL is not set or invalid" };
	if (!conn.apiKey) return { ok: false, status: null, error: "Not logged in — log in or enter an API key" };

	const headers: Record<string, string> = { Authorization: `Bearer ${conn.apiKey}` };
	if (body) headers["Content-Type"] = "application/json";
	return {
		url: `${baseUrl}/api/streamdeck${path}`,
		init: { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined },
	};
}

/**
 * Turns a response into an {@link ApiResult}. A success must carry JSON — anything else (e.g.
 * a proxy's HTML page) means the Server URL points somewhere other than the bot.
 * @param status HTTP status.
 * @param ok Whether the status is 2xx.
 * @param text The response body.
 * @returns The parsed body on a 2xx JSON response, otherwise a failure with the status and
 *   error text.
 */
function toResult<T>(status: number, ok: boolean, text: string): ApiResult<T> {
	const parsed = parseJson(text);
	if (!ok) return { ok: false, status, error: errorMessage(status, parsed) };
	if (parsed === undefined) {
		return { ok: false, status, error: "Server returned a non-JSON response — check the Server URL" };
	}
	return { ok: true, data: parsed as T };
}

/**
 * Parses `text` as JSON, or returns undefined if it isn't.
 * @param text The raw response body.
 * @returns The parsed value, or undefined when `text` isn't valid JSON.
 */
function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * The bot's own `error` text when the body carries one (its `key_expired` and `missing_permission`
 * codes put into words), else a generic message for the status.
 * @param status HTTP status of a failed response.
 * @param body The parsed response body, if it was JSON.
 * @returns The body's `error` string or its wording, else a message for 401, 403 or 429, else
 *   `Server returned <status>`.
 */
function errorMessage(status: number, body: unknown): string {
	if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
		return describeBotError(body.error, "permission" in body ? body.permission : undefined);
	}
	switch (status) {
		case 401:
			return "Invalid API key";
		case 403:
			return "API key not approved for this server";
		case 429:
			return "Too many requests — slow down";
		default:
			return `Server returned ${status}`;
	}
}

/**
 * Words the bot's machine-readable error codes; its other errors are already readable.
 * @param error The body's `error` string.
 * @param permission The body's `permission`, named by `missing_permission`.
 * @returns The message to show and log.
 */
function describeBotError(error: string, permission: unknown): string {
	if (error === "key_expired") return KEY_EXPIRED_MESSAGE;
	if (error !== "missing_permission") return error;
	const name = typeof permission === "string" ? `the ${permission} permission` : "a permission it needs";
	return `This key lacks ${name} — log in again, or change it on the API Keys page`;
}

/**
 * Logs a failed call with the action's name and the bot's error text.
 * @param actionName Label for the log line, e.g. "Play SFX".
 * @param result The failed result.
 */
export function logFailure(actionName: string, result: { status: number | null; error: string }): void {
	const status = result.status === null ? "" : ` (${result.status})`;
	const line = `${actionName}: ${result.error}${status}`;
	if (result.status !== null && result.status < 500) {
		streamDeck.logger.warn(line);
	} else {
		streamDeck.logger.error(line);
	}
}
