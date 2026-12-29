import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** The browser's redirect back to the plugin, still waiting for its page. */
export interface LoginRedirect {
	/** The one-time code to exchange for a key. */
	code: string;
	/**
	 * Answers the browser with a short page. Safe to call if the tab has gone.
	 * @param message The sentence to show.
	 */
	respond(message: string): void;
}

/** A listener on `127.0.0.1` waiting for one login's redirect. */
export interface LoopbackCallback {
	/** The `redirect_uri` to give the bot. */
	redirectUri: string;
	/**
	 * Resolves with the redirect carrying the expected `state` and a code. Rejects if the user
	 * cancels, the time runs out or the login is aborted.
	 */
	redirect: Promise<LoginRedirect>;
	/** Stops listening; an answer already being sent is allowed to finish. */
	close(): void;
}

/**
 * Sends the browser a short page.
 * @param res The request's response.
 * @param status HTTP status.
 * @param message The sentence to show; fixed text only, never anything from the request.
 */
function sendPage(res: ServerResponse, status: number, message: string): void {
	res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
	res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>BCUK Bot</title></head><body><p>${message}</p></body></html>`);
}

/**
 * The query of a request for `/callback`, if it carries the expected `state`.
 * @param req The incoming request.
 * @param state The login's `state`.
 * @returns The query parameters, or null for any other path or state (a probe from another process).
 */
function callbackQuery(req: IncomingMessage, state: string): URLSearchParams | null {
	let url: URL;
	try {
		url = new URL(req.url ?? "", "http://127.0.0.1");
	} catch {
		return null;
	}
	if (url.pathname !== "/callback" || url.searchParams.get("state") !== state) return null;
	return url.searchParams;
}

/**
 * Listens on a free port of `127.0.0.1` (never another interface) for the bot's redirect. A
 * request without the expected `state` is refused and ignored, so it can't end the login.
 * @param state The random `state` sent with the login, which the redirect must echo.
 * @param signal Aborts the wait.
 * @param timeoutMs How long to wait for the redirect.
 * @returns The listening callback; the caller must `close` it.
 */
export async function startLoopbackCallback(state: string, signal: AbortSignal, timeoutMs: number): Promise<LoopbackCallback> {
	signal.throwIfAborted();
	let settle: { resolve: (redirect: LoginRedirect) => void; reject: (err: Error) => void };
	const redirect = new Promise<LoginRedirect>((resolve, reject) => {
		settle = { resolve, reject };
	});
	// The caller only awaits this after opening the browser; a failure before then isn't unhandled.
	redirect.catch(() => undefined);

	let answered = false;
	const server = createServer((req, res) => {
		const query = callbackQuery(req, state);
		const code = query?.get("code");
		if (answered || !query || (!code && !query.has("error"))) {
			sendPage(res, 400, "This isn't a login BCUK Bot is waiting for.");
			return;
		}
		answered = true;
		if (!code) {
			sendPage(res, 200, "Login cancelled. You can close this window.");
			settle.reject(new Error(query.get("error") === "access_denied" ? "Login cancelled in the browser" : "The bot refused the login"));
			return;
		}
		settle.resolve({ code, respond: (message) => sendPage(res, 200, message) });
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	// An abort while the port was being opened fires no event for a listener added afterwards.
	if (signal.aborted) {
		server.close();
		signal.throwIfAborted();
	}

	const timer = setTimeout(() => settle.reject(new Error("Timed out waiting for the browser")), timeoutMs);
	const abort = () => settle.reject(new Error("Login abandoned"));
	signal.addEventListener("abort", abort, { once: true });

	const { port } = server.address() as AddressInfo; // A listening TCP server's address is never a string or null.
	return {
		redirectUri: `http://127.0.0.1:${port}/callback`,
		redirect,
		close: () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			server.close();
			server.closeIdleConnections();
		},
	};
}
