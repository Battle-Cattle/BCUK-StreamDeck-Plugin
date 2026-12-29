import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** What the fake bot holds: the switches a test sets, and what it has seen and issued. */
interface FakeBotState {
	/** What the user presses on the consent page. */
	consent: "allow" | "cancel";
	/** An error the token exchange answers with, e.g. `key_limit`. */
	exchangeError: string;
	/** The login page URLs that were opened. */
	logins: URL[];
	/** Keys that work. */
	keys: Set<string>;
	/** Keys handed out so far, so a revoked key's name isn't reused. */
	issued: number;
	/** Every request's path, in order. */
	requests: string[];
}

/**
 * Follows a login URL as the user's browser would, returning what the app's page says.
 * @param bot The fake bot's state.
 * @param url The URL the app opened.
 * @returns The text of the app's answering page.
 */
async function browse(bot: FakeBotState, url: string): Promise<string> {
	const login = new URL(url);
	bot.logins.push(login);
	const back = new URL(login.searchParams.get("redirect_uri") ?? "");
	back.searchParams.set("state", login.searchParams.get("state") ?? "");
	if (bot.consent === "allow") back.searchParams.set("code", "one-time");
	else back.searchParams.set("error", "access_denied");
	return (await fetch(back)).text();
}

/**
 * Reads a request's JSON body.
 * @param req The request.
 * @returns The parsed body.
 */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	let text = "";
	for await (const chunk of req) text += String(chunk);
	return JSON.parse(text) as Record<string, unknown>;
}

/**
 * Answers with JSON.
 * @param res The response.
 * @param status HTTP status.
 * @param value The body.
 */
function json(res: ServerResponse, status: number, value: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
	res.end(JSON.stringify(value));
}

/**
 * The token exchange: a key for the right code and the verifier behind the last login's challenge.
 * @param bot The fake bot's state.
 * @param req The request.
 * @param res The response.
 */
async function exchange(bot: FakeBotState, req: IncomingMessage, res: ServerResponse): Promise<void> {
	const sent = await readBody(req);
	if (bot.exchangeError) {
		json(res, 409, { ok: false, error: bot.exchangeError });
		return;
	}
	const challenge = bot.logins.at(-1)?.searchParams.get("code_challenge");
	const verified = createHash("sha256").update(String(sent.code_verifier)).digest("base64url") === challenge;
	if (sent.code !== "one-time" || !verified) {
		json(res, 400, { ok: false, error: "Invalid or expired code" });
		return;
	}
	const token = `key-${++bot.issued}`;
	bot.keys.add(token);
	json(res, 200, { token });
}

/**
 * Routes one request.
 * @param bot The fake bot's state.
 * @param req The request.
 * @param res The response.
 */
function handle(bot: FakeBotState, req: IncomingMessage, res: ServerResponse): void {
	bot.requests.push(req.url ?? "");
	if (req.url === "/api/companion/oauth/token") {
		void exchange(bot, req, res);
		return;
	}
	const key = req.headers.authorization?.replace("Bearer ", "") ?? "";
	if (!bot.keys.has(key)) {
		json(res, 401, { ok: false, error: "Unauthorized" });
		return;
	}
	if (req.url === "/api/companion/token/revoke") {
		bot.keys.delete(key);
		json(res, 200, { ok: true });
		return;
	}
	json(res, 200, { ok: true, owner: { displayName: "Sam" } });
}

/**
 * A stand-in for the bot's login routes on a real loopback port. `browser` plays the user in the
 * browser: it follows a `/companion/login` URL and redirects back to the app.
 * @returns The running fake, with the switches a test sets to make it misbehave.
 */
export async function startFakeBot() {
	const state: FakeBotState = { consent: "allow", exchangeError: "", logins: [], keys: new Set(), issued: 0, requests: [] };
	const server = createServer((req, res) => handle(state, req, res));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return Object.assign(state, {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		browser: (url: string) => browse(state, url),
		close: () => {
			server.close();
			server.closeAllConnections();
		},
	});
}
