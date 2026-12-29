import { get } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { type LoopbackCallback, startLoopbackCallback } from "./loopbackCallback";

let callback: LoopbackCallback | undefined;
afterEach(() => callback?.close());

/** Starts a listener expecting the state `s1`. */
async function start(signal = new AbortController().signal, timeoutMs = 5_000): Promise<LoopbackCallback> {
	callback = await startLoopbackCallback("s1", signal, timeoutMs);
	return callback;
}

describe("startLoopbackCallback", () => {
	it("listens on 127.0.0.1 and hands over the code, then answers the browser", async () => {
		const { redirectUri, redirect } = await start();
		expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

		const browser = fetch(`${redirectUri}?code=abc&state=s1`);
		const received = await redirect;
		expect(received.code).toBe("abc");
		received.respond("All done.");

		const response = await browser;
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("All done.");
	});

	it("ignores a wrong state, another path or a bare callback, and keeps waiting", async () => {
		const { redirectUri, redirect } = await start();
		const base = redirectUri.replace("/callback", "");

		for (const url of [`${redirectUri}?code=x&state=nope`, `${base}/other?code=x&state=s1`, `${redirectUri}?state=s1`]) {
			expect((await fetch(url)).status).toBe(400);
		}
		const browser = fetch(`${redirectUri}?code=real&state=s1`);
		const received = await redirect;
		expect(received.code).toBe("real");
		received.respond("ok");
		await browser;
	});

	it("refuses a request target that isn't a URL", async () => {
		const { redirectUri } = await start();
		// fetch would tidy this up, so send it raw: "//" is a URL with an empty host.
		const status = await new Promise((resolve, reject) => {
			get({ host: "127.0.0.1", port: new URL(redirectUri).port, path: "//" }, (res) => {
				res.resume();
				resolve(res.statusCode);
			}).on("error", reject);
		});
		expect(status).toBe(400);
	});

	it.each([
		["access_denied", "Login cancelled in the browser"],
		["server_error", "The bot refused the login"],
	])("fails on an %s redirect", async (error, message) => {
		const { redirectUri, redirect } = await start();
		const failed = redirect.then(() => "", (err: unknown) => String(err));
		await (await fetch(`${redirectUri}?error=${error}&state=s1`)).text();
		await expect(failed).resolves.toContain(message);
	});

	it("times out", async () => {
		const { redirect } = await start(undefined, 10);
		await expect(redirect).rejects.toThrow("Timed out");
	});

	it("stops waiting when aborted", async () => {
		const controller = new AbortController();
		const { redirect } = await start(controller.signal);
		controller.abort();
		await expect(redirect).rejects.toThrow("Login abandoned");
	});

	it("doesn't listen for a login already abandoned", async () => {
		await expect(start(AbortSignal.abort())).rejects.toThrow();
	});

	it("gives up on an abort that arrives while the port is opening", async () => {
		const controller = new AbortController();
		const starting = start(controller.signal);
		controller.abort();

		await expect(starting).rejects.toThrow();
	});

	it("stops listening once closed", async () => {
		const { redirectUri, close } = await start();
		close();
		await expect(fetch(redirectUri)).rejects.toThrow();
	});
});
