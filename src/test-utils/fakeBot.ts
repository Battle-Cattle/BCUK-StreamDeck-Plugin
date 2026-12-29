import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for the bot's login routes on a real loopback port. `browser` plays the user in the
 * browser: it follows a `/companion/login` URL and redirects back to the app.
 * @returns The running fake, with the switches a test sets to make it misbehave.
 */
export async function startFakeBot() {
	const bot = {
		url: "",
		/** What the user presses on the consent page. */
		consent: "allow" as "allow" | "cancel",
		/** An error the token exchange answers with, e.g. `key_limit`. */
		exchangeError: "",
		/** The login page URLs that were opened. */
		logins: [] as URL[],
		/** Keys that work. */
		keys: new Set<string>(),
		/** Every request's path, in order. */
		requests: [] as string[],
		browser,
		close: () => {
			server.close();
			server.closeAllConnections();
		},
	};
	let challenge = "";

	/**
	 * Follows a login URL as the user's browser would, returning what the app's page says.
	 * @param url The URL the app opened.
	 * @returns The text of the app's answering page.
	 */
	async function browser(url: string): Promise<string> {
		const login = new URL(url);
		bot.logins.push(login);
		challenge = login.searchParams.get("code_challenge") ?? "";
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
	async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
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

	const server = createServer((req, res) => {
		bot.requests.push(req.url ?? "");
		const key = req.headers.authorization?.replace("Bearer ", "") ?? "";
		if (req.url === "/api/companion/oauth/token") {
			void body(req).then((sent) => {
				const verified = createHash("sha256").update(String(sent.code_verifier)).digest("base64url") === challenge;
				if (bot.exchangeError) return json(res, 409, { ok: false, error: bot.exchangeError });
				if (sent.code !== "one-time" || !verified) return json(res, 400, { ok: false, error: "Invalid or expired code" });
				const token = `key-${bot.keys.size + 1}`;
				bot.keys.add(token);
				json(res, 200, { token });
			});
		} else if (!bot.keys.has(key)) {
			json(res, 401, { ok: false, error: "Unauthorized" });
		} else if (req.url === "/api/companion/token/revoke") {
			bot.keys.delete(key);
			json(res, 200, { ok: true });
		} else {
			json(res, 200, { ok: true, owner: { displayName: "Sam" } });
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	bot.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return bot;
}
