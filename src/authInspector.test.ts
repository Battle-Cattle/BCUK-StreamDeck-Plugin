import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamDeckModuleMock } from "./test-utils/streamdeckMock";

vi.mock("@elgato/streamdeck", () => streamDeckModuleMock());
vi.mock("./globalSettings", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./globalSettings")>();
	return { ...actual, hasGlobalSettings: vi.fn(actual.hasGlobalSettings) };
});

import streamDeck from "@elgato/streamdeck";
import { handleAuthMessage, initAuthInspector } from "./authInspector";
import {
	getConnection,
	getPendingRevocations,
	getStoredSettings,
	hasGlobalSettings,
	initGlobalSettings,
	persistSettings,
	removePendingRevocation,
	saveGlobalSettings,
} from "./globalSettings";
import { discardKey, revokeNow } from "./revocations";
import { startFakeBot } from "./test-utils/fakeBot";

let bot: Awaited<ReturnType<typeof startFakeBot>>;

/** Every state sent to the settings panel so far. */
const states = () => vi.mocked(streamDeck.ui.sendToPropertyInspector).mock.calls.map((call) => call[0]);
/** The latest state sent to the settings panel. */
const lastState = () => states().at(-1);
/** Sends a panel request with the saved connection, as the panel would. */
const panel = (event: string, serverUrl = getStoredSettings().serverUrl) =>
	handleAuthMessage({ event, serverUrl, apiKey: getStoredSettings().apiKey });
/** The listener `initAuthInspector` registered for panel messages. */
const panelListener = () => {
	const call = vi.mocked(streamDeck.ui.onSendToPlugin).mock.calls[0];
	if (!call) throw new Error("No listener registered");
	return call[0] as (ev: { payload: unknown }) => void;
};

beforeEach(async () => {
	vi.clearAllMocks();
	bot = await startFakeBot();
	initGlobalSettings();
	await saveGlobalSettings({ serverUrl: bot.url, apiKey: "" });
	// The fake bots reuse key names, so nothing may be left over from an earlier test.
	for (const { apiKey } of getPendingRevocations()) await removePendingRevocation(apiKey);
	vi.mocked(streamDeck.settings.setGlobalSettings).mockClear();
	// The bot answers the browser only after the exchange, so opening it mustn't wait for that.
	vi.mocked(streamDeck.system.openUrl).mockImplementation((url) => {
		void bot.browser(url);
		return Promise.resolve();
	});
});
afterEach(() => bot.close());

describe("log in", () => {
	it("saves the key with the server that issued it and says who is logged in", async () => {
		await panel("logIn");

		expect(getStoredSettings()).toEqual({ serverUrl: bot.url, apiKey: "key-1", loginServerUrl: bot.url, keyRevision: expect.any(Number) });
		expect(streamDeck.settings.setGlobalSettings).toHaveBeenLastCalledWith(getStoredSettings());
		expect(states()).toEqual([
			{ event: "authState", status: "loggingIn" },
			{ event: "authState", status: "loggedIn", name: "Sam", justLoggedIn: true },
		]);
	});

	it("leaves the old settings when cancelled in the browser", async () => {
		bot.consent = "cancel";

		await panel("logIn");

		expect(getStoredSettings().apiKey).toBe("");
		expect(lastState()).toEqual({ event: "authState", status: "loggedOut", message: "Login cancelled in the browser", settingsChanged: true });
		expect(streamDeck.logger.warn).toHaveBeenCalledWith("Log in failed: Login cancelled in the browser");
	});

	it("revokes the login it replaces, but not a pasted key", async () => {
		await panel("logIn");
		await panel("logIn");

		await vi.waitFor(() => expect([...bot.keys]).toEqual(["key-2"]));
	});

	it("never logs the key", async () => {
		await panel("logIn");

		const logged = Object.values(streamDeck.logger).flatMap((log) => vi.mocked(log as () => void).mock.calls);
		expect(JSON.stringify(logged)).not.toContain("key-1");
	});

	it("restarts when pressed again while waiting for the browser", async () => {
		// The first tab is closed without answering.
		vi.mocked(streamDeck.system.openUrl).mockResolvedValueOnce().mockImplementation((url) => {
			void bot.browser(url);
			return Promise.resolve();
		});
		const first = panel("logIn");
		await vi.waitFor(() => expect(streamDeck.system.openUrl).toHaveBeenCalledOnce());
		await panel("getAuthState");
		expect(lastState()).toEqual({ event: "authState", status: "loggingIn" });

		await panel("logIn");
		await first;

		expect(getStoredSettings().apiKey).toBe("key-1");
		expect(states().filter((state) => JSON.stringify(state).includes("loggedOut"))).toEqual([]);
	});

	it("revokes a key that arrives after Log out abandoned the login", async () => {
		const realFetch = fetch;
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		// Hold the token exchange's reply until Log out has been handled.
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const response = await realFetch(input, init);
			if (String(input).endsWith("/oauth/token")) await held;
			return response;
		});
		try {
			const attempt = panel("logIn");
			await vi.waitFor(() => expect(bot.keys.size).toBe(1));

			await panel("logOut");
			release();
			await attempt;

			await vi.waitFor(() => expect(bot.keys.size).toBe(0));
			expect(getStoredSettings().apiKey).toBe("");
		} finally {
			release();
			spy.mockRestore();
		}
	});

	it.each([
		["Server URL is edited", { serverUrl: "https://other.example", apiKey: "" }],
		["Server URL is cleared", { serverUrl: "", apiKey: "" }],
		["key is edited", { apiKey: "pasted" }],
	])("saves nothing when the %s while waiting for the browser", async (_what, edit: { serverUrl?: string; apiKey: string }) => {
		let url = "";
		vi.mocked(streamDeck.system.openUrl).mockImplementation((opened) => {
			url = opened;
			return Promise.resolve();
		});
		const attempt = panel("logIn");
		await vi.waitFor(() => expect(url).not.toBe(""));
		const edited = { serverUrl: bot.url, ...edit };

		await saveGlobalSettings(edited);
		await bot.browser(url);
		await attempt;

		expect(getStoredSettings()).toEqual(expect.objectContaining(edited));
		expect(lastState()).toMatchObject({ status: "loggedOut", message: expect.stringContaining("nothing was saved") });
		await vi.waitFor(() => expect(bot.keys.size).toBe(0));
	});

	it("says so when the key it replaces can't be revoked", async () => {
		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "old", loginServerUrl: "http://127.0.0.1:1" });

		await panel("logIn");

		expect(lastState()).toMatchObject({ status: "loggedIn", message: expect.stringContaining("previous login key") });
	});

	it("writes the restored settings again when that write fails too", async () => {
		vi.mocked(streamDeck.settings.setGlobalSettings)
			.mockRejectedValueOnce(new Error("not saved"))
			.mockRejectedValueOnce(new Error("still not saved"));

		await panel("logIn");

		await vi.waitFor(() => expect(bot.keys.size).toBe(0));
		// The login, the restore, its retry and the removal of the revoked key.
		await vi.waitFor(() => expect(streamDeck.settings.setGlobalSettings).toHaveBeenCalledTimes(4));
	});

	it("revokes the key and keeps the old settings when Stream Deck can't save it", async () => {
		vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(new Error("not saved"));

		await panel("logIn");

		expect(getStoredSettings()).toMatchObject({ serverUrl: bot.url, apiKey: "" });
		expect(lastState()).toEqual({ event: "authState", status: "loggedOut", message: "not saved", settingsChanged: true });
		await vi.waitFor(() => expect(bot.keys.size).toBe(0));
		await vi.waitFor(() => expect(getPendingRevocations()).toEqual([]));
	});

	it("doesn't bring the old settings back when a save fails after Log out", async () => {
		bot.keys.add("old");
		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "old", loginServerUrl: bot.url });
		let fail = () => {};
		const write = new Promise<void>((_resolve, reject) => {
			fail = () => reject(new Error("not saved"));
		});
		vi.mocked(streamDeck.settings.setGlobalSettings).mockReturnValueOnce(write);
		const attempt = panel("logIn");
		await vi.waitFor(() => expect(getStoredSettings().apiKey).toBe("key-1"));

		await panel("logOut");
		fail();
		await attempt;

		expect(getStoredSettings().apiKey).toBe("");
	});

	it("still reports a pasted key as in use when a login is cancelled", async () => {
		bot.keys.add("pasted");
		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "pasted" });
		bot.consent = "cancel";

		await panel("logIn");

		expect(lastState()).toEqual({
			event: "authState",
			status: "apiKey",
			name: "Sam",
			message: "Login cancelled in the browser", settingsChanged: true,
		});
	});

	it("still tells the panel to reload when a status check overtakes the login's own", async () => {
		const realFetch = fetch;
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let checks = 0;
		// Hold only the login's own check.
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (String(input).endsWith("/api/key") && ++checks === 1) await held;
			return realFetch(input, init);
		});
		try {
			const attempt = panel("logIn");
			await vi.waitFor(() => expect(checks).toBe(1));

			await panel("getAuthState");
			release();
			await attempt;

			expect(lastState()).toMatchObject({ status: "loggedIn", justLoggedIn: true });
		} finally {
			release();
			spy.mockRestore();
		}
	});

	it("doesn't say logged in when the Server URL changed during the login's own check", async () => {
		const realFetch = fetch;
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let checks = 0;
		// Hold only the login's own check.
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (String(input).endsWith("/api/key") && ++checks === 1) await held;
			return realFetch(input, init);
		});
		try {
			const attempt = panel("logIn");
			await vi.waitFor(() => expect(checks).toBe(1));

			await saveGlobalSettings({ ...getStoredSettings(), serverUrl: "https://other.example" });
			release();
			await attempt;

			expect(lastState()).toEqual({ event: "authState", status: "loggedOut" });
		} finally {
			release();
			spy.mockRestore();
		}
	});

	it("doesn't check a key logged out while it was being stored", async () => {
		let stored = () => {};
		vi.mocked(streamDeck.settings.setGlobalSettings).mockReturnValueOnce(
			new Promise<void>((resolve) => {
				stored = resolve;
			}),
		);
		const attempt = panel("logIn");
		await vi.waitFor(() => expect(getStoredSettings().apiKey).toBe("key-1"));
		await panel("logOut");
		const spy = vi.spyOn(globalThis, "fetch");
		try {
			stored();
			await attempt;

			expect(spy.mock.calls.filter(([input]) => String(input).endsWith("/api/key"))).toEqual([]);
		} finally {
			spy.mockRestore();
		}
	});

	it("leaves a newer attempt in place when an older one's save fails", async () => {
		let fail = () => {};
		const write = new Promise<void>((_resolve, reject) => {
			fail = () => reject(new Error("not saved"));
		});
		vi.mocked(streamDeck.settings.setGlobalSettings).mockReturnValueOnce(write);
		const first = panel("logIn");
		await vi.waitFor(() => expect(getStoredSettings().apiKey).toBe("key-1"));
		// A second login whose browser tab is never answered.
		vi.mocked(streamDeck.system.openUrl).mockResolvedValue();
		const second = panel("logIn");

		fail();
		await first;
		await panel("getAuthState");

		expect(lastState()).toEqual({ event: "authState", status: "loggingIn" });
		await panel("logOut");
		await second;
	});

	it("keeps a login that a newer accepted write stored, though its own write failed", async () => {
		let fail = () => {};
		vi.mocked(streamDeck.settings.setGlobalSettings).mockReturnValueOnce(new Promise<void>((_resolve, reject) => {
			fail = () => reject(new Error("not saved"));
		}));
		const login = panel("logIn");
		await vi.waitFor(() => expect(getStoredSettings().apiKey).toBe("key-1"));
		await saveGlobalSettings({ ...getStoredSettings(), serverUrl: `${bot.url}/` });

		fail();
		await login;

		expect(getStoredSettings().apiKey).toBe("key-1");
		expect(bot.keys.has("key-1")).toBe(true);
	});

	it("won't log in to another machine over plain HTTP", async () => {
		await panel("logIn", "http://192.168.1.5:3000");

		expect(lastState()).toMatchObject({ status: "loggedOut", message: expect.stringContaining("needs an https://") });
		expect(streamDeck.system.openUrl).not.toHaveBeenCalled();
	});

	it("keeps a pasted key shown as in use when Log in is refused", async () => {
		await handleAuthMessage({ event: "logIn", serverUrl: "http://192.168.1.5:3000", apiKey: "pasted" });

		expect(lastState()).toMatchObject({ status: "apiKey", message: expect.stringContaining("needs an https://") });
	});

	it("doesn't show another server's login key as in use when Log in is refused", async () => {
		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "theirs", loginServerUrl: bot.url });

		await handleAuthMessage({ event: "logIn", serverUrl: "http://192.168.1.5:3000", apiKey: "theirs" });

		expect(lastState()).toMatchObject({ status: "loggedOut" });
	});

	it("asks for a Server URL first", async () => {
		await panel("logIn", "  ");

		expect(lastState()).toEqual({ event: "authState", status: "loggedOut", message: "Enter the Server URL first." });
		expect(streamDeck.system.openUrl).not.toHaveBeenCalled();
	});

	it("keeps a Server URL edited while the failing login was being written", async () => {
		let fail = () => {};
		vi.mocked(streamDeck.settings.setGlobalSettings).mockImplementationOnce(
			() => new Promise<void>((_resolve, reject) => {
				fail = () => reject(new Error("not saved"));
			}),
		);
		const attempt = panel("logIn");
		await vi.waitFor(() => expect(getStoredSettings().apiKey).not.toBe(""));
		// Rejected too: had Stream Deck accepted it, the key would be stored after all.
		vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(new Error("not saved"));
		await saveGlobalSettings({ ...getStoredSettings(), serverUrl: "https://new.example" }).catch(() => {});
		fail();
		await attempt;

		expect(getStoredSettings()).toMatchObject({ serverUrl: "https://new.example", apiKey: "" });
	});
});

describe("a login key and another server", () => {
	it("is withheld until the Server URL is the issuer's again", async () => {
		await saveGlobalSettings({ serverUrl: "https://other.example", apiKey: "k", loginServerUrl: bot.url });

		expect(getConnection()).toEqual({ serverUrl: "https://other.example", apiKey: "" });
		await panel("getAuthState");
		expect(lastState()).toEqual({ event: "authState", status: "loggedOut" });
		expect(bot.requests).toEqual([]);

		await saveGlobalSettings({ serverUrl: `${bot.url}/`, apiKey: "k", loginServerUrl: bot.url });
		expect(getConnection().apiKey).toBe("k");
	});
});

describe("log out", () => {
	beforeEach(async () => {
		bot.keys.add("k");
		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "k", loginServerUrl: bot.url });
	});

	it("still revokes the key when Stream Deck can't store the cleared one", async () => {
		vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValue(new Error("not saved"));

		await panel("logOut");

		expect(bot.keys.size).toBe(0);
		expect(getStoredSettings().apiKey).toBe("");
		expect(streamDeck.logger.error).toHaveBeenCalledWith(expect.stringContaining("clear the login"));
		// The clear is written again, and the panel is told it isn't stored yet.
		expect(streamDeck.settings.setGlobalSettings).toHaveBeenLastCalledWith(getStoredSettings());
		expect(lastState()).toMatchObject({ status: "loggedOut", message: expect.stringContaining("hasn't saved") });
		vi.mocked(streamDeck.settings.setGlobalSettings).mockResolvedValue();
		await persistSettings();
	});

	it("keeps the login, to try again, when it can neither store the clear nor reach the bot", async () => {
		bot.close();
		vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(new Error("not saved"));

		await panel("logOut");

		expect(getStoredSettings()).toMatchObject({ apiKey: "k", loginServerUrl: bot.url });
		expect(getPendingRevocations()).toEqual([]);
		expect(lastState()).toMatchObject({ settingsChanged: true, message: expect.stringContaining("Couldn't log out") });
	});

	it.each([
		[
			"keeps a Server URL edited meanwhile",
			async () => saveGlobalSettings({ ...getStoredSettings(), serverUrl: "https://new.example" }),
			{ serverUrl: "https://new.example", apiKey: "k" },
		],
		[
			"leaves a newer login and log out alone",
			async () => {
				await saveGlobalSettings({ serverUrl: bot.url, apiKey: "newer", loginServerUrl: bot.url });
				await saveGlobalSettings({ serverUrl: bot.url, apiKey: "" });
			},
			{ apiKey: "" },
		],
	])("when both fail, %s", async (_what, meanwhile, expected) => {
		vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(new Error("not saved"));
		let fail = () => {};
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
			() => new Promise((_resolve, reject) => {
				fail = () => reject(new Error("offline"));
			}),
		);
		try {
			const attempt = panel("logOut");
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			await meanwhile();
			fail();
			await attempt;
		} finally {
			spy.mockRestore();
		}

		expect(getStoredSettings()).toMatchObject(expected);
	});

	it("leaves a change made while the failing clear was being written", async () => {
		let failWrite = () => {};
		vi.mocked(streamDeck.settings.setGlobalSettings).mockImplementationOnce(
			() => new Promise<void>((_resolve, reject) => {
				failWrite = () => reject(new Error("not saved"));
			}),
		);
		const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
		try {
			const attempt = panel("logOut");
			await vi.waitFor(() => expect(getStoredSettings().apiKey).toBe(""));
			await saveGlobalSettings({ serverUrl: bot.url, apiKey: "newer", loginServerUrl: bot.url });
			await saveGlobalSettings({ serverUrl: bot.url, apiKey: "" });
			failWrite();
			await attempt;
		} finally {
			spy.mockRestore();
		}

		expect(getStoredSettings().apiKey).toBe("");
	});

	it("writes the restored login again when Stream Deck rejects that too", async () => {
		const rejected = new Error("not saved");
		const write = vi.mocked(streamDeck.settings.setGlobalSettings);
		write.mockClear();
		write.mockRejectedValueOnce(rejected).mockRejectedValueOnce(rejected);
		const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
		try {
			await panel("logOut");
		} finally {
			spy.mockRestore();
		}

		await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(3));
		expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ apiKey: "k" }));
	});

	it("leaves a key pasted and cleared in the panel while both fail", async () => {
		vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(new Error("not saved"));
		let fail = () => {};
		const spy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
			() => new Promise((_resolve, reject) => {
				fail = () => reject(new Error("offline"));
			}),
		);
		try {
			const attempt = panel("logOut");
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			for (const apiKey of ["pasted", ""]) {
				const { keyRevision } = getStoredSettings();
				await handleAuthMessage({ event: "saveConnection", serverUrl: bot.url, apiKey, keyRevision });
			}
			fail();
			await attempt;
		} finally {
			spy.mockRestore();
		}

		expect(getStoredSettings().apiKey).toBe("");
	});

	it("revokes the key when the panel can't be told", async () => {
		vi.mocked(streamDeck.ui.sendToPropertyInspector).mockRejectedValueOnce(new Error("closed"));

		await panel("logOut");

		expect(bot.keys.size).toBe(0);
		expect(streamDeck.logger.warn).toHaveBeenCalledWith(expect.stringContaining("tell the panel"));
	});

	it("revokes the key and clears it", async () => {
		await panel("logOut");

		expect(bot.keys.size).toBe(0);
		expect(getStoredSettings()).toEqual({ serverUrl: bot.url, apiKey: "", keyRevision: expect.any(Number) });
		expect(lastState()).toEqual({ event: "authState", status: "loggedOut", settingsChanged: true });
	});

	it("clears it even when the bot can't be reached, and says it may still be listed", async () => {
		bot.close();

		await panel("logOut");

		expect(getStoredSettings()).toMatchObject({ apiKey: "", pendingRevocations: [{ serverUrl: bot.url, apiKey: "k" }] });
		expect(lastState()).toMatchObject({ status: "loggedOut", message: expect.stringContaining("API Keys page") });
		// The notice outlives the panel: a later look still shows it.
		await panel("getAuthState");
		expect(lastState()).toMatchObject({ status: "loggedOut", message: expect.stringContaining("API Keys page") });
	});

	it("shows a key that arrived while the bot was answering, not a logout", async () => {
		const realFetch = fetch;
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (String(input).endsWith("/token/revoke")) await held;
			return realFetch(input, init);
		});
		try {
			const leaving = panel("logOut");
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			bot.keys.add("newer");

			await saveGlobalSettings({ serverUrl: bot.url, apiKey: "newer", loginServerUrl: bot.url });
			release();
			await leaving;

			expect(getStoredSettings().apiKey).toBe("newer");
			expect(lastState()).toEqual({ event: "authState", status: "loggedIn", name: "Sam" });
		} finally {
			release();
			spy.mockRestore();
		}
	});

	it("clears the key even when another login is waiting on the browser", async () => {
		await panel("logIn");
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const realFetch = fetch;
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (!String(input).endsWith("/token/revoke")) return realFetch(input, init);
			await held;
			return new Response("", { status: 502 });
		});
		try {
			const leaving = panel("logOut");
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			// A second login whose browser tab is never answered.
			vi.mocked(streamDeck.system.openUrl).mockResolvedValue();
			const attempt = panel("logIn");
			release();
			await leaving;

			expect(getStoredSettings().apiKey).toBe("");
			expect(lastState()).toMatchObject({ status: "loggingIn", message: expect.stringContaining("couldn't be revoked yet") });
			await panel("logOut");
			await attempt;
		} finally {
			release();
			spy.mockRestore();
		}
	});

	it("leaves a pasted key alone", async () => {
		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "k" });

		await panel("logOut");

		expect(bot.keys.has("k")).toBe(true);
		expect(getStoredSettings().apiKey).toBe("k");
	});
});

describe("login state", () => {
	it.each([
		["loggedIn", true],
		["apiKey", false],
	] as const)("reports %s for a working key", async (status, fromLogin) => {
		// Its own key: one that was ever a login key stays tied to that bot.
		const apiKey = `working-${status}`;
		bot.keys.add(apiKey);
		await saveGlobalSettings({ serverUrl: bot.url, apiKey, loginServerUrl: fromLogin ? bot.url : undefined });

		await panel("getAuthState");

		expect(lastState()).toEqual({ event: "authState", status, name: "Sam" });
	});

	it("is logged out, with the reason, for a key the bot refuses", async () => {
		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "gone", loginServerUrl: bot.url });

		await panel("getAuthState");

		expect(lastState()).toEqual({
			event: "authState",
			status: "loggedOut",
			message: "The bot no longer accepts this key. Log in again.",
		});
	});

	it("keeps the login when the bot can't be reached", async () => {
		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "k", loginServerUrl: bot.url });
		bot.close();

		await panel("getAuthState");

		expect(lastState()).toMatchObject({ status: "loggedIn", message: expect.stringContaining("Couldn't check") });
	});
});

describe("unread settings", () => {
	it.each(["getAuthState", "logIn", "logOut"])("sends the panel's key nowhere on %s", async (event) => {
		vi.mocked(hasGlobalSettings).mockReturnValueOnce(false);

		await handleAuthMessage({ event, serverUrl: bot.url, apiKey: "k" });

		expect(bot.requests).toEqual([]);
		expect(streamDeck.system.openUrl).not.toHaveBeenCalled();
		expect(lastState()).toMatchObject({ status: "loggedOut", message: expect.stringContaining("saved settings") });
	});
});

describe("a settings panel's save", () => {
	const loggedIn = () => ({ serverUrl: bot.url, apiKey: "new-login", loginServerUrl: bot.url });
	/** Sends a panel's save and returns what it's told. */
	const save = async (fields: Record<string, unknown>) => {
		await handleAuthMessage({ event: "saveConnection", ...fields });
		return lastState();
	};
	beforeEach(() => {
		bot.keys.add("old-login").add("new-login");
	});

	it.each([
		["no key, from before the first login", { apiKey: "" }],
		["a pasted key that login replaced", { apiKey: "pasted" }],
		["the login key that was replaced", { apiKey: "old-login", keyRevision: 1 }],
	])("keeps the login and takes the Server URL from an outdated panel with %s", async (_what, outdated) => {
		await saveGlobalSettings({ ...loggedIn(), apiKey: "old-login" });
		await saveGlobalSettings(loggedIn());
		const { keyRevision } = getStoredSettings();
		vi.mocked(streamDeck.settings.setGlobalSettings).mockClear();

		const reply = await save({ ...outdated, serverUrl: " https://b.example " });

		expect(reply).toEqual({ event: "settingsSaved", stale: true });
		expect(getStoredSettings()).toMatchObject({ ...loggedIn(), serverUrl: "https://b.example", keyRevision });
		// Nothing out of date is ever written, so a restart can't load it.
		for (const [written] of vi.mocked(streamDeck.settings.setGlobalSettings).mock.calls) {
			expect(written).toMatchObject({ apiKey: "new-login" });
		}
	});

	it("doesn't bring a logged-out key back", async () => {
		await saveGlobalSettings(loggedIn());
		const { serverUrl, apiKey, keyRevision } = getStoredSettings();
		await panel("logOut");

		await save({ serverUrl, apiKey, keyRevision });

		expect(getStoredSettings().apiKey).toBe("");
	});

	it("names the copy it answers", async () => {
		await saveGlobalSettings(loggedIn());
		const { keyRevision } = getStoredSettings();

		const reply = await save({ serverUrl: bot.url, apiKey: "new-login", keyRevision, copy: "mine" });

		expect(reply).toMatchObject({ event: "settingsSaved", copy: "mine" });
	});

	it("takes a key pasted into an up-to-date panel, keeping the replaced login to revoke", async () => {
		await saveGlobalSettings(loggedIn());
		const { keyRevision = 0 } = getStoredSettings();

		const reply = await save({ serverUrl: bot.url, apiKey: "pasted", keyRevision });

		expect(reply).toEqual({ event: "settingsSaved", keyRevision: keyRevision + 1 });
		expect(getStoredSettings()).toEqual({
			serverUrl: bot.url,
			apiKey: "pasted",
			keyRevision: keyRevision + 1,
			pendingRevocations: [{ serverUrl: bot.url, apiKey: "new-login" }],
		});
	});

	it("keeps a login a login when only the Server URL changes", async () => {
		await saveGlobalSettings(loggedIn());
		const { keyRevision } = getStoredSettings();

		await save({ serverUrl: "https://b.example", apiKey: "new-login", keyRevision });

		expect(getStoredSettings()).toEqual({ ...loggedIn(), serverUrl: "https://b.example", keyRevision });
		expect(bot.requests).toEqual([]);
	});

	it("writes a save Stream Deck rejected again", async () => {
		vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(new Error("not saved"));
		const { keyRevision } = getStoredSettings();

		await save({ serverUrl: "https://b.example", apiKey: "", keyRevision });

		expect(streamDeck.settings.setGlobalSettings).toHaveBeenCalledTimes(2);
		expect(streamDeck.settings.setGlobalSettings).toHaveBeenLastCalledWith(getStoredSettings());
	});

	it("refuses a later save from a copy it has refused, whatever revision it counts", async () => {
		await saveGlobalSettings(loggedIn());
		const { keyRevision = 0 } = getStoredSettings();
		const send = (apiKey: string, revision: number, copy: string) =>
			save({ serverUrl: bot.url, apiKey, keyRevision: revision, copy });

		await send("first", keyRevision - 1, "a");
		expect(await send("second", keyRevision, "a")).toEqual({ event: "settingsSaved", copy: "a", stale: true });
		expect(getStoredSettings().apiKey).toBe("new-login");

		await send("third", keyRevision, "b");
		expect(getStoredSettings().apiKey).toBe("third");
	});

	it("won't bring back a key while its revocation is out", async () => {
		await saveGlobalSettings(loggedIn());
		const realFetch = fetch;
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			await held;
			return realFetch(input, init);
		});
		try {
			const leaving = panel("logOut");
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());

			const reply = await save({ serverUrl: bot.url, apiKey: "new-login", keyRevision: getStoredSettings().keyRevision });

			expect(reply).toEqual({ event: "settingsSaved", stale: true });
			expect(getStoredSettings().apiKey).toBe("");
			release();
			await leaving;
		} finally {
			release();
			spy.mockRestore();
		}
	});

	it("says the settings are unsaved until a write is accepted", async () => {
		initAuthInspector();
		await saveGlobalSettings(loggedIn());
		await panel("getAuthState");
		const rejected = new Error("not saved");
		vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(rejected).mockRejectedValueOnce(rejected);

		await save({ serverUrl: bot.url, apiKey: "new-login", keyRevision: getStoredSettings().keyRevision });
		const unsaved = expect.objectContaining({ message: expect.stringContaining("hasn't saved") });
		expect(states()).toContainEqual(unsaved);
		await persistSettings();

		await vi.waitFor(() => expect(lastState()).not.toHaveProperty("message", expect.stringContaining("hasn't saved")));
	});

	it("saves nothing while the settings are unread", async () => {
		vi.mocked(hasGlobalSettings).mockReturnValueOnce(false);

		await save({ serverUrl: "https://b.example", apiKey: "x" });

		expect(streamDeck.settings.setGlobalSettings).not.toHaveBeenCalled();
	});
});

describe("initAuthInspector", () => {
	it("drops a key check still out when its panel closes", async () => {
		initAuthInspector();
		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "checked-late" });
		const closed = vi.mocked(streamDeck.ui.onDidDisappear).mock.calls[0]?.[0] as (() => void) | undefined;
		let answer = () => {};
		const spy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
			() => new Promise((_resolve, reject) => {
				answer = () => reject(new Error("offline"));
			}),
		);
		try {
			const check = panel("getAuthState");
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			closed?.();
			answer();
			await check;
		} finally {
			spy.mockRestore();
		}
		vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(new Error("no"));
		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "" }).catch(() => {});
		await persistSettings();

		expect(closed).toBeDefined();
		expect(states()).toEqual([]);
	});

	it("keeps the showing panel's state when an older panel's close arrives late", async () => {
		initAuthInspector();
		const closed = vi.mocked(streamDeck.ui.onDidDisappear).mock.calls[0]?.[0] as (() => void) | undefined;
		const ui = streamDeck.ui as { action?: { id: string } };
		ui.action = { id: "b" };
		try {
			await panel("getAuthState");
			closed?.();
			vi.mocked(streamDeck.ui.sendToPropertyInspector).mockClear();
			vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(new Error("no"));
			await saveGlobalSettings({ serverUrl: bot.url, apiKey: "" }).catch(() => {});
			await persistSettings();

			await vi.waitFor(() => expect(states()).not.toEqual([]));

			ui.action = { id: "c" };
			closed?.();
			vi.mocked(streamDeck.ui.sendToPropertyInspector).mockClear();
			vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(new Error("no"));
			await saveGlobalSettings({ serverUrl: bot.url, apiKey: "" }).catch(() => {});
			await persistSettings();

			expect(states()).toEqual([]);
		} finally {
			delete ui.action;
		}
	});

	it("sends a closed panel's state to no other panel", async () => {
		initAuthInspector();
		await panel("getAuthState");
		const closed = vi.mocked(streamDeck.ui.onDidDisappear).mock.calls[0]?.[0] as (() => void) | undefined;
		closed?.();
		vi.mocked(streamDeck.ui.sendToPropertyInspector).mockClear();
		vi.mocked(streamDeck.settings.setGlobalSettings).mockRejectedValueOnce(new Error("no"));

		await saveGlobalSettings({ serverUrl: bot.url, apiKey: "" }).catch(() => {});
		await persistSettings();

		expect(closed).toBeDefined();
		expect(states()).toEqual([]);
	});

	it("answers the panel's messages and ignores the actions' own", async () => {
		initAuthInspector();
		const listener = panelListener();

		listener({ payload: { event: "refreshCommands" } });
		listener({ payload: { event: "getAuthState" } });

		await vi.waitFor(() => expect(states()).toEqual([{ event: "authState", status: "loggedOut" }]));
	});

	it("updates the panel's notice when a revocation fails, then succeeds", async () => {
		initAuthInspector();
		await panel("getAuthState");
		const spy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("offline"));
		try {
			await discardKey(bot.url, "unused");
			await vi.waitFor(() => expect(lastState()).toMatchObject({ message: expect.stringContaining("API Keys page") }));

			await revokeNow("unused");

			await vi.waitFor(() => expect(lastState()).toEqual({ event: "authState", status: "loggedOut" }));
		} finally {
			spy.mockRestore();
		}
	});

	it("logs a panel it couldn't update", async () => {
		initAuthInspector();
		await panel("getAuthState");
		vi.mocked(streamDeck.ui.sendToPropertyInspector).mockRejectedValueOnce(new Error("closed"));
		bot.keys.add("unused");

		await discardKey(bot.url, "unused");

		await vi.waitFor(() => expect(streamDeck.logger.warn).toHaveBeenCalledWith(expect.stringContaining("update the panel")));
	});

	it("logs a request that fails", async () => {
		initAuthInspector();
		const listener = panelListener();
		vi.mocked(streamDeck.ui.sendToPropertyInspector).mockRejectedValueOnce(new Error("closed"));

		listener({ payload: { event: "getAuthState" } });

		await vi.waitFor(() => expect(streamDeck.logger.error).toHaveBeenCalledWith("Panel request failed: Error: closed"));
	});
});
