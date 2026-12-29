import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamDeckModuleMock } from "./test-utils/streamdeckMock";

vi.mock("@elgato/streamdeck", () => streamDeckModuleMock());
vi.mock("./appLogin", () => ({ revokeKey: vi.fn() }));

type Revoke = ReturnType<typeof vi.mocked<typeof import("./appLogin").revokeKey>>;

/** Fresh copies of the modules, so no key, timer or failure carries over. */
async function fresh(stored: Record<string, unknown> = {}, bot: (revoke: Revoke) => void = () => {}) {
	vi.resetModules();
	const { default: sd } = await import("@elgato/streamdeck");
	const { revokeKey } = await import("./appLogin");
	bot(vi.mocked(revokeKey));
	const settings = await import("./globalSettings");
	const revocations = await import("./revocations");
	vi.mocked(sd.settings.getGlobalSettings).mockResolvedValueOnce(stored as never);
	revocations.initRevocations();
	settings.initGlobalSettings();
	await settings.whenGlobalSettingsLoaded();
	return { sd, settings, revocations, revoke: vi.mocked(revokeKey) };
}

const entry = { serverUrl: "https://a.example", apiKey: "secret" };

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
	vi.resetAllMocks();
});

describe("revocations", () => {
	it("retries a stored key from an earlier run until the bot confirms, then forgets it", async () => {
		const { sd, settings, revocations, revoke } = await fresh({ pendingRevocations: [entry] }, (mock) => {
			mock.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(revocations.hasUnconfirmedRevocations()).toBe(true);
		expect(revoke).toHaveBeenLastCalledWith(entry.serverUrl, entry.apiKey);

		await vi.advanceTimersByTimeAsync(5_000);
		expect(revoke).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(30_000);

		expect(revoke).toHaveBeenCalledTimes(3);
		expect(settings.getPendingRevocations()).toEqual([]);
		expect(revocations.hasUnconfirmedRevocations()).toBe(false);
		expect(sd.settings.setGlobalSettings).toHaveBeenLastCalledWith({ serverUrl: "", apiKey: "" });
		const logged = JSON.stringify(vi.mocked(sd.logger.warn).mock.calls);
		expect(logged).not.toContain("secret");
		expect(logged).not.toContain("a.example");
	});

	it("revokes a key another operation's write stored, leaving a due retry alone", async () => {
		const { settings, revoke } = await fresh();
		revoke.mockResolvedValue(false);
		await settings.saveGlobalSettings({ serverUrl: entry.serverUrl, apiKey: entry.apiKey, loginServerUrl: entry.serverUrl });

		await settings.saveGlobalSettings({ serverUrl: entry.serverUrl, apiKey: "pasted" });
		await vi.advanceTimersByTimeAsync(0);
		await settings.saveGlobalSettings({ serverUrl: "https://b.example", apiKey: "pasted" });

		expect(revoke).toHaveBeenCalledExactlyOnceWith(entry.serverUrl, entry.apiKey);
	});

	it("revokes a login a panel replaced only once the write that replaces it is stored", async () => {
		const { sd, settings, revoke } = await fresh();
		revoke.mockResolvedValue(true);
		const { handleAuthMessage } = await import("./authInspector");
		await settings.saveGlobalSettings({ serverUrl: entry.serverUrl, apiKey: entry.apiKey, loginServerUrl: entry.serverUrl });
		const { keyRevision } = settings.getStoredSettings();
		vi.mocked(sd.settings.setGlobalSettings).mockRejectedValueOnce(new Error("no")).mockRejectedValueOnce(new Error("no"));

		await handleAuthMessage({ event: "saveConnection", serverUrl: entry.serverUrl, apiKey: "pasted", keyRevision });
		await vi.advanceTimersByTimeAsync(0);
		expect(revoke).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);

		expect(revoke).toHaveBeenCalledExactlyOnceWith(entry.serverUrl, entry.apiKey);
		expect(settings.getPendingRevocations()).toEqual([]);
	});

	it("starts afresh on a key that was reclaimed and then replaced again", async () => {
		const { settings, revoke, revocations } = await fresh();
		revoke.mockResolvedValue(false);
		const login = { serverUrl: entry.serverUrl, apiKey: entry.apiKey, loginServerUrl: entry.serverUrl };
		await settings.saveGlobalSettings(login);
		await settings.saveGlobalSettings({ serverUrl: entry.serverUrl, apiKey: "pasted" });
		await vi.advanceTimersByTimeAsync(0);

		await settings.saveGlobalSettings(login);
		expect(revocations.hasUnconfirmedRevocations()).toBe(false);
		await settings.saveGlobalSettings({ serverUrl: entry.serverUrl, apiKey: "pasted" });
		await vi.advanceTimersByTimeAsync(0);

		expect(revoke).toHaveBeenCalledTimes(2);
	});

	it("schedules nothing for a key reclaimed while the bot was being asked", async () => {
		const { settings, revoke, revocations } = await fresh();
		let answer: (revoked: boolean) => void = () => {};
		revoke.mockReturnValueOnce(new Promise<boolean>((resolve) => {
			answer = resolve;
		})).mockResolvedValue(false);
		const login = { serverUrl: entry.serverUrl, apiKey: entry.apiKey, loginServerUrl: entry.serverUrl };
		await settings.saveGlobalSettings(login);
		await settings.saveGlobalSettings({ serverUrl: entry.serverUrl, apiKey: "pasted" });
		await vi.advanceTimersByTimeAsync(0);

		await settings.saveGlobalSettings(login);
		answer(false);
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.getTimerCount()).toBe(0);
		await settings.saveGlobalSettings({ serverUrl: entry.serverUrl, apiKey: "pasted" });
		await vi.advanceTimersByTimeAsync(0);

		expect(revoke).toHaveBeenCalledTimes(2);
		expect(revocations.hasUnconfirmedRevocations()).toBe(true);
	});

	it("retries nothing while a restart would still load the key", async () => {
		const { sd, settings, revoke } = await fresh();
		let answer: (revoked: boolean) => void = () => {};
		revoke.mockReturnValueOnce(new Promise<boolean>((resolve) => {
			answer = resolve;
		})).mockResolvedValue(false);
		const login = { serverUrl: entry.serverUrl, apiKey: entry.apiKey, loginServerUrl: entry.serverUrl };
		const replacement = { serverUrl: entry.serverUrl, apiKey: "pasted" };
		await settings.saveGlobalSettings(login);
		await settings.saveGlobalSettings(replacement);
		await vi.advanceTimersByTimeAsync(0);
		await settings.saveGlobalSettings(login);
		vi.mocked(sd.settings.setGlobalSettings).mockRejectedValueOnce(new Error("no"));
		await settings.saveGlobalSettings(replacement).catch(() => {});

		answer(false);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(revoke).toHaveBeenCalledTimes(1);
		await settings.persistSettings();
		await vi.advanceTimersByTimeAsync(0);

		expect(revoke).toHaveBeenCalledTimes(2);
	});

	it("keeps asking at the longest delay", async () => {
		const { revocations, revoke } = await fresh();
		revoke.mockResolvedValue(false);
		await revocations.discardKey(entry.serverUrl, entry.apiKey);

		await vi.advanceTimersByTimeAsync(5_000 + 30_000 + 120_000 + 600_000 + 1_800_000 * 2);

		expect(revoke).toHaveBeenCalledTimes(7);
	});

	it("joins an attempt already out", async () => {
		const { revocations, revoke } = await fresh({ pendingRevocations: [entry] }, (mock) => {
			mock.mockReturnValue(new Promise(() => {}));
		});

		expect(revocations.revokeNow(entry.apiKey)).toBe(revocations.revokeNow(entry.apiKey));
		expect(revoke).toHaveBeenCalledTimes(1);
	});

	it("leaves a key that's back in use alone", async () => {
		const { settings, revocations, revoke } = await fresh();
		revoke.mockResolvedValue(false);
		await revocations.discardKey(entry.serverUrl, entry.apiKey);
		await settings.saveGlobalSettings({ serverUrl: entry.serverUrl, apiKey: entry.apiKey, loginServerUrl: entry.serverUrl });

		await vi.advanceTimersByTimeAsync(5_000);

		expect(revoke).toHaveBeenCalledTimes(1);
		await expect(revocations.revokeNow(entry.apiKey)).resolves.toBe(true);
	});

	it("writes again when Stream Deck won't store the list", async () => {
		const { sd, revocations, revoke } = await fresh();
		revoke.mockResolvedValue(true);
		vi.mocked(sd.settings.setGlobalSettings).mockRejectedValueOnce(new Error("no")).mockResolvedValueOnce()
			.mockRejectedValueOnce(new Error("no"));

		await expect(revocations.discardKey(entry.serverUrl, entry.apiKey)).resolves.toBe(true);

		// The add, its retry, the removal and its retry.
		expect(sd.settings.setGlobalSettings).toHaveBeenCalledTimes(4);
	});
});
