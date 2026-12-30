import { describe, expect, it, vi } from "vitest";
import { streamDeckModuleMock } from "./test-utils/streamdeckMock";

vi.mock("@elgato/streamdeck", () => streamDeckModuleMock());

import streamDeck from "@elgato/streamdeck";
import {
	addPendingRevocation,
	connectionFor,
	getPendingRevocations,
	getStoredSettings,
	initGlobalSettings,
	hasUnsavedSettings,
	persistSettings,
	readGlobalSettings,
	removePendingRevocation,
	saveGlobalSettings,
} from "./globalSettings";

describe("readGlobalSettings", () => {
	it("reads a saved Server URL and API key", () => {
		expect(readGlobalSettings({ serverUrl: " https://a.example ", apiKey: "k" }))
			.toEqual({ serverUrl: "https://a.example", apiKey: "k" });
	});

	it("no longer builds a URL from the pre-1.2 host/port fields", () => {
		expect(readGlobalSettings({ host: "bot.lan", port: 3001, apiKey: "k" })).toEqual({ serverUrl: "", apiKey: "k" });
	});
});

describe("initGlobalSettings", () => {
	it("warns when a delivery sends the API key over plain HTTP to another machine", () => {
		initGlobalSettings();
		const onSettings = vi.mocked(streamDeck.settings.onDidReceiveGlobalSettings).mock.calls.at(-1)![0] as (
			ev: { settings: Record<string, unknown> },
		) => void;
		vi.mocked(streamDeck.logger.warn).mockClear();

		onSettings({ settings: { serverUrl: "http://bot.lan:3000", apiKey: "k" } });
		expect(streamDeck.logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("http://bot.lan:3000"));

		onSettings({ settings: { serverUrl: "https://bot.example.com", apiKey: "k" } });
		expect(streamDeck.logger.warn).toHaveBeenCalledTimes(1);
	});
});

describe("initGlobalSettings's initial request", () => {
	// Fresh copies of the module and its streamDeck mock, so no earlier delivery has been cached.
	async function freshApi() {
		vi.resetModules();
		const { default: sd } = await import("@elgato/streamdeck");
		const api = await import("./globalSettings");
		return { sd, api };
	}

	it("uses the reply, without relying on it firing onDidReceiveGlobalSettings", async () => {
		const { sd, api } = await freshApi();
		vi.mocked(sd.settings.getGlobalSettings).mockResolvedValueOnce({ serverUrl: "https://reply.example", apiKey: "r" });
		expect(api.hasGlobalSettings()).toBe(false);
		api.initGlobalSettings();
		await vi.waitFor(() => expect(api.getConnection()).toEqual({ serverUrl: "https://reply.example", apiKey: "r" }));
		expect(api.hasGlobalSettings()).toBe(true);
	});

	it("releases whenGlobalSettingsLoaded at the first delivery", async () => {
		const { sd, api } = await freshApi();
		vi.mocked(sd.settings.getGlobalSettings).mockResolvedValueOnce({ serverUrl: "https://reply.example", apiKey: "r" });
		const loaded = vi.fn();
		const waiting = api.whenGlobalSettingsLoaded().then(loaded);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(loaded).not.toHaveBeenCalled();

		api.initGlobalSettings();
		await waiting;

		expect(api.getConnection().apiKey).toBe("r");
	});

	it("releases whenGlobalSettingsLoaded when the request fails", async () => {
		const { sd, api } = await freshApi();
		vi.mocked(sd.settings.getGlobalSettings).mockRejectedValueOnce(new Error("socket closed"));
		api.initGlobalSettings();

		await api.whenGlobalSettingsLoaded();

		expect(api.hasGlobalSettings()).toBe(false);
	});

	it("still applies a delivery that follows a failed request", async () => {
		const { sd, api } = await freshApi();
		vi.mocked(sd.settings.getGlobalSettings).mockRejectedValueOnce(new Error("socket closed"));
		api.initGlobalSettings();
		await api.whenGlobalSettingsLoaded();

		const onSettings = vi.mocked(sd.settings.onDidReceiveGlobalSettings).mock.calls.at(-1)?.[0] as
			| ((ev: { settings: Record<string, unknown> }) => void)
			| undefined;
		if (!onSettings) throw new Error("initGlobalSettings didn't register a listener");
		onSettings({ settings: { serverUrl: "https://late.example", apiKey: "l" } });

		expect(api.getConnection()).toEqual({ serverUrl: "https://late.example", apiKey: "l" });
	});

	it("keeps a save that arrives before the reply", async () => {
		const { sd, api } = await freshApi();
		let reply: ((settings: Record<string, string>) => void) | undefined;
		vi.mocked(sd.settings.getGlobalSettings).mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }) as never);
		api.initGlobalSettings();
		const onSettings = vi.mocked(sd.settings.onDidReceiveGlobalSettings).mock.calls.at(-1)?.[0] as
			| ((ev: { settings: Record<string, unknown> }) => void)
			| undefined;
		if (!onSettings || !reply) throw new Error("initGlobalSettings didn't register a listener and request the settings");
		onSettings({ settings: { serverUrl: "https://saved.example", apiKey: "new" } });
		reply({ serverUrl: "https://stale.example", apiKey: "old" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(api.getConnection()).toEqual({ serverUrl: "https://saved.example", apiKey: "new" });
	});

	it("tells each listener about every delivery", async () => {
		const { sd, api } = await freshApi();
		const listener = vi.fn(() => api.getConnection());
		api.onGlobalSettingsChanged(listener);
		api.initGlobalSettings();
		const onSettings = vi.mocked(sd.settings.onDidReceiveGlobalSettings).mock.calls.at(-1)![0] as (
			ev: { settings: Record<string, unknown> },
		) => void;
		onSettings({ settings: { serverUrl: "https://one.example", apiKey: "1" } });
		onSettings({ settings: { serverUrl: "https://two.example", apiKey: "2" } });
		await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
		expect(listener.mock.results.map((r) => r.value)).toEqual([
			{ serverUrl: "https://one.example", apiKey: "1" },
			{ serverUrl: "https://two.example", apiKey: "2" },
		]);
	});

	it("logs a failed request", async () => {
		const { sd, api } = await freshApi();
		vi.mocked(sd.settings.getGlobalSettings).mockRejectedValueOnce(new Error("socket closed"));
		api.initGlobalSettings();
		await vi.waitFor(() => expect(sd.logger.error).toHaveBeenCalledWith(expect.stringContaining("socket closed")));
	});
});

describe("connectionFor", () => {
	it("withholds a login key from any server but its issuer, and passes other keys", async () => {
		await saveGlobalSettings({ serverUrl: "https://a.example", apiKey: "login", loginServerUrl: "https://a.example" });

		expect(connectionFor("a.example/", "login").apiKey).toBe("login");
		expect(connectionFor("https://b.example", "login").apiKey).toBe("");
		expect(connectionFor("https://b.example", "pasted").apiKey).toBe("pasted");
	});

	it("still withholds a login key that another has replaced", async () => {
		await saveGlobalSettings({ serverUrl: "https://a.example", apiKey: "first", loginServerUrl: "https://a.example" });
		await saveGlobalSettings({ serverUrl: "https://b.example", apiKey: "second", loginServerUrl: "https://b.example" });

		expect(connectionFor("https://b.example", "first").apiKey).toBe("");
		// While it waits to be revoked it goes nowhere, its own server included.
		expect(connectionFor("https://a.example", "first").apiKey).toBe("");
		await removePendingRevocation("first");
		expect(connectionFor("https://b.example", "first").apiKey).toBe("");
		expect(connectionFor("https://a.example", "first").apiKey).toBe("first");
	});
});

describe("pending revocations", () => {
	const login = { serverUrl: "https://a.example", apiKey: "one", loginServerUrl: "https://a.example" };
	const clear = async () => {
		await saveGlobalSettings({ serverUrl: "", apiKey: "" });
		for (const { apiKey } of getPendingRevocations()) await removePendingRevocation(apiKey);
	};

	it("keeps a replaced login key in the same write that replaces it", async () => {
		await clear();
		await saveGlobalSettings(login);
		await saveGlobalSettings({ serverUrl: "https://a.example", apiKey: "pasted" });

		expect(streamDeck.settings.setGlobalSettings).toHaveBeenLastCalledWith(expect.objectContaining({
			apiKey: "pasted",
			pendingRevocations: [{ serverUrl: "https://a.example", apiKey: "one" }],
		}));
	});

	it("doesn't keep a replaced pasted key, or drop entries a caller's old copy lacks", async () => {
		await clear();
		await addPendingRevocation({ serverUrl: "https://a.example", apiKey: "unused" });
		await saveGlobalSettings({ serverUrl: "", apiKey: "pasted" });
		await saveGlobalSettings({ serverUrl: "", apiKey: "other" });

		expect(getPendingRevocations()).toEqual([{ serverUrl: "https://a.example", apiKey: "unused" }]);
	});

	it("keeps a reclaimed key a login, with its issuer", async () => {
		await clear();
		await saveGlobalSettings(login);
		await saveGlobalSettings({ serverUrl: "https://a.example", apiKey: "" });
		await saveGlobalSettings({ serverUrl: "https://b.example", apiKey: "one" });

		expect(getStoredSettings()).toMatchObject({ apiKey: "one", loginServerUrl: "https://a.example" });
		expect(getStoredSettings()).not.toHaveProperty("pendingRevocations");
	});

	it("never lists the key in use", async () => {
		await clear();
		await saveGlobalSettings(login);
		await saveGlobalSettings({ serverUrl: "", apiKey: "" });
		await saveGlobalSettings(login);

		expect(getStoredSettings()).not.toHaveProperty("pendingRevocations");
	});

	it("is read back, dropping malformed entries", () => {
		const entry = { serverUrl: "https://a.example", apiKey: "k" };

		expect(readGlobalSettings({ pendingRevocations: [entry, { apiKey: "k" }, { ...entry, apiKey: "" }, 5, null] }))
			.toEqual({ serverUrl: "", apiKey: "", pendingRevocations: [entry] });
		expect(readGlobalSettings({ pendingRevocations: "no" })).toEqual({ serverUrl: "", apiKey: "" });
	});
});

describe("persistSettings", () => {
	it("stays unsaved when an older write is accepted after a newer one was rejected", async () => {
		initGlobalSettings();
		const write = vi.mocked(streamDeck.settings.setGlobalSettings);
		let accept = () => {};
		write.mockReturnValueOnce(new Promise<void>((resolve) => {
			accept = resolve;
		}));
		const older = saveGlobalSettings({ serverUrl: "https://a.example", apiKey: "" });
		write.mockRejectedValueOnce(new Error("no"));
		await saveGlobalSettings({ serverUrl: "https://b.example", apiKey: "" }).catch(() => {});

		accept();
		await older;

		expect(hasUnsavedSettings()).toBe(true);
		await persistSettings();
		expect(hasUnsavedSettings()).toBe(false);
	});

	it.each([
		["until one succeeds", 1, 2],
		["however long Stream Deck goes on rejecting them", 5, 6],
	])("retries a write Stream Deck rejects %s", async (_what, failures, writes) => {
		initGlobalSettings();
		const write = vi.mocked(streamDeck.settings.setGlobalSettings);
		write.mockClear();
		for (let i = 0; i < failures; i++) write.mockRejectedValueOnce(new Error("no"));
		vi.useFakeTimers();
		let made: number;
		try {
			await persistSettings();
			expect(hasUnsavedSettings()).toBe(true);
			await vi.advanceTimersByTimeAsync(1_000_000);
			made = write.mock.calls.length;
		} finally {
			vi.useRealTimers();
			write.mockReset(); // Drops any rejections left unused.
		}

		expect(made).toBe(writes);
		expect(hasUnsavedSettings()).toBe(false);
		expect(streamDeck.logger.error).toHaveBeenCalledWith(expect.stringContaining("save the settings"));
	});
});
