import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamDeckModuleMock } from "./test-utils/streamdeckMock";

vi.mock("@elgato/streamdeck", () => streamDeckModuleMock());

import { checkKey, LOGIN_PERMISSIONS, loginWithBrowser, revokeKey } from "./appLogin";
import { startFakeBot } from "./test-utils/fakeBot";

let bot: Awaited<ReturnType<typeof startFakeBot>>;
beforeEach(async () => {
	bot = await startFakeBot();
});
afterEach(() => bot.close());

/** Logs in against the fake bot, keeping what the browser was shown. */
function login() {
	let page: Promise<string> = Promise.resolve("");
	const token = loginWithBrowser({
		baseUrl: bot.url,
		deviceName: "Streaming PC",
		openBrowser: (url) => {
			page = bot.browser(url);
			return Promise.resolve();
		},
		signal: new AbortController().signal,
	});
	return { token, page: () => page };
}

describe("loginWithBrowser", () => {
	it("opens the login page with PKCE and the plugin's permissions, and returns the key", async () => {
		const { token, page } = login();

		await expect(token).resolves.toBe("key-1");
		expect(await page()).toContain("Access allowed");
		const query = bot.logins[0]!.searchParams;
		expect(bot.logins[0]!.pathname).toBe("/companion/login");
		expect(query.get("app_name")).toBe("Stream Deck");
		expect(query.get("device_name")).toBe("Streaming PC");
		expect(query.get("code_challenge_method")).toBe("S256");
		expect(query.get("state")).toMatch(/^[\w-]{43}$/);
		expect(query.get("permissions")).toBe(LOGIN_PERMISSIONS.join(" "));
		expect(LOGIN_PERMISSIONS).not.toContain("companion.events");
	});

	it("fails when the user cancels in the browser", async () => {
		bot.consent = "cancel";

		await expect(login().token).rejects.toThrow("Login cancelled in the browser");
	});

	it.each([
		["key_limit", "too many API keys"],
		["Invalid or expired code", "Invalid or expired code"],
	])("reports a %s exchange failure, telling the browser too", async (error, message) => {
		bot.exchangeError = error;
		const { token, page } = login();

		await expect(token).rejects.toThrow(message);
		expect(await page()).toContain("Login failed");
	});

	it("refuses a response without a key", async () => {
		const realFetch = fetch;
		vi.spyOn(globalThis, "fetch").mockImplementationOnce(realFetch).mockResolvedValueOnce(new Response("{}"));
		// The browser's redirect is the first fetch, the exchange the second.
		await expect(login().token).rejects.toThrow("didn't send a key");
		vi.restoreAllMocks();
	});

	it("won't follow a redirect with the code and verifier", async () => {
		const spy = vi.spyOn(globalThis, "fetch");

		await login().token;

		const exchange = spy.mock.calls.find(([input]) => String(input).endsWith("/oauth/token"));
		expect(exchange?.[1]).toMatchObject({ redirect: "error" });
		spy.mockRestore();
	});

	it("passes on a failure to open the browser", async () => {
		await expect(loginWithBrowser({
			baseUrl: bot.url,
			deviceName: "",
			openBrowser: () => Promise.reject(new Error("no browser")),
			signal: new AbortController().signal,
		})).rejects.toThrow("no browser");
	});
});

describe("revokeKey", () => {
	it("is true once the key is revoked, or already refused", async () => {
		bot.keys.add("k");

		await expect(revokeKey(bot.url, "k")).resolves.toBe(true);
		expect(bot.keys.has("k")).toBe(false);
		await expect(revokeKey(bot.url, "k")).resolves.toBe(true);
	});

	it.each([
		[new Response("<html>Sign in</html>", { status: 401 }), false],
		[Response.json({ ok: false, error: "key_expired" }, { status: 401 }), true],
	])("counts a 401 only when it is the bot's own (%#)", async (response, revoked) => {
		const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);

		await expect(revokeKey(bot.url, "k")).resolves.toBe(revoked);
		spy.mockRestore();
	});

	it("is false when the bot can't be reached", async () => {
		bot.close();

		await expect(revokeKey(bot.url, "k")).resolves.toBe(false);
	});
});

describe("checkKey", () => {
	it("names the owner of a working key", async () => {
		bot.keys.add("k");

		await expect(checkKey(bot.url, "k")).resolves.toEqual({ state: "ok", name: "Sam" });
	});

	it("tells a refused key from an unreachable bot", async () => {
		await expect(checkKey(bot.url, "bad")).resolves.toEqual({ state: "rejected", error: "Unauthorized" });
		bot.close();
		await expect(checkKey(bot.url, "bad")).resolves.toMatchObject({ state: "unreachable" });
	});

	it("doesn't count a proxy's 401 as the bot refusing the key", async () => {
		const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("<html>Sign in</html>", { status: 401 }));

		await expect(checkKey(bot.url, "k")).resolves.toMatchObject({ state: "unreachable" });
		spy.mockRestore();
	});
});
