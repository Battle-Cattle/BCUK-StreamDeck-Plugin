import { beforeEach, describe, expect, it, vi } from "vitest";
import { streamDeckModuleMock } from "./test-utils/streamdeckMock";

vi.mock("@elgato/streamdeck", () => streamDeckModuleMock());
vi.mock("./apiClient", async () => (await import("./test-utils/actionMocks")).apiClientModuleMock());
vi.mock("./globalSettings", async () => (await import("./test-utils/actionMocks")).globalSettingsModuleMock());
// No sharing here, so each sync makes its own request and these tests control every response;
// advancedCommandList.test.ts covers the sharing.
vi.mock("./advancedCommandList", async () => {
	const api = await import("./apiClient");
	return {
		fetchAdvancedCommandList: vi.fn((connection: unknown) => api.apiRequest(connection as never, "/advanced-commands", undefined, 5000)),
		invalidateAdvancedCommandList: vi.fn(),
	};
});

import { apiRequest, logFailure } from "./apiClient";
import { invalidateAdvancedCommandList } from "./advancedCommandList";
import { whenGlobalSettingsLoaded } from "./globalSettings";
import { forgetKey, stateFor, syncToggleState, toggleCommand, trackedKeyCount, triggerCommand } from "./advancedCommandKeys";

let keyCount = 0;
function key(id = `key-${++keyCount}`) {
	return { id, showOk: vi.fn(), showAlert: vi.fn(), setState: vi.fn() };
}

/** An apiRequest result that resolves only when `resolve` is called, to control completion order. */
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => { resolve = r; });
	return { promise, resolve };
}

beforeEach(() => vi.clearAllMocks());

describe("triggerCommand", () => {
	it("fires the saved command and shows OK", async () => {
		vi.mocked(apiRequest).mockResolvedValue({ ok: true, data: {} });
		const k = key();
		await triggerCommand(k, "7");
		expect(apiRequest).toHaveBeenCalledWith(expect.anything(), "/advanced-commands/trigger", { commandId: 7 }, 5000);
		expect(k.showOk).toHaveBeenCalled();
	});

	it("alerts without a command, and on a failed request", async () => {
		const unset = key();
		await triggerCommand(unset, "");
		expect(unset.showAlert).toHaveBeenCalled();
		expect(apiRequest).not.toHaveBeenCalled();

		vi.mocked(apiRequest).mockResolvedValue({ ok: false, status: 409, error: "command_disabled" });
		const failed = key();
		await triggerCommand(failed, "7");
		expect(failed.showAlert).toHaveBeenCalled();
		expect(logFailure).toHaveBeenCalled();
	});
});

describe("toggleCommand", () => {
	it("maps enabled to state 0 and disabled to state 1", () => {
		expect(stateFor(true)).toBe(0);
		expect(stateFor(false)).toBe(1);
	});

	it("toggles the command and shows its new state", async () => {
		vi.mocked(apiRequest).mockResolvedValue({ ok: true, data: { isEnabled: false } });
		const k = key();
		await toggleCommand(k, "7");
		expect(apiRequest).toHaveBeenCalledWith(expect.anything(), "/advanced-commands/enabled", { commandId: 7 }, 5000);
		expect(k.setState).toHaveBeenCalledWith(1);
		expect(k.showOk).toHaveBeenCalled();
	});

	it("drops the shared command list after a press, which changed a command's state", async () => {
		vi.mocked(apiRequest).mockResolvedValueOnce({ ok: true, data: { isEnabled: true } });
		await toggleCommand(key(), "7");
		expect(invalidateAdvancedCommandList).toHaveBeenCalledTimes(1);
	});

	it("keeps the shared command list when a press fails", async () => {
		vi.mocked(apiRequest).mockResolvedValueOnce({ ok: false, status: null, error: "offline" });
		await toggleCommand(key(), "7");
		expect(invalidateAdvancedCommandList).not.toHaveBeenCalled();
	});

	it("alerts when the response lacks the new state, fails, or no command is set", async () => {
		vi.mocked(apiRequest).mockResolvedValueOnce({ ok: true, data: {} });
		const noState = key();
		await toggleCommand(noState, "7");
		expect(noState.showAlert).toHaveBeenCalled();
		expect(noState.setState).not.toHaveBeenCalled();

		vi.mocked(apiRequest).mockResolvedValueOnce({ ok: false, status: 404, error: "command_not_found" });
		const failed = key();
		await toggleCommand(failed, "7");
		expect(failed.showAlert).toHaveBeenCalled();

		const unset = key();
		await toggleCommand(unset, undefined);
		expect(unset.showAlert).toHaveBeenCalled();
		expect(apiRequest).toHaveBeenCalledTimes(2);
	});
});

describe("syncToggleState", () => {
	it("shows the command's current state", async () => {
		vi.mocked(apiRequest).mockResolvedValue({ ok: true, data: { commands: [{ id: 7, name: "Hydrate", isEnabled: true }] } });
		const k = key();
		await syncToggleState(k, "7");
		expect(apiRequest).toHaveBeenCalledWith(expect.anything(), "/advanced-commands", undefined, 5000);
		expect(k.setState).toHaveBeenCalledWith(0);
	});

	it("leaves an unconfigured key alone, without calling the bot", async () => {
		const unset = key();
		await syncToggleState(unset, "");
		expect(apiRequest).not.toHaveBeenCalled();
		expect(unset.showAlert).not.toHaveBeenCalled();
	});

	it("alerts when the command no longer exists", async () => {
		vi.mocked(apiRequest).mockResolvedValueOnce({ ok: true, data: { commands: [] } });
		const gone = key();
		await syncToggleState(gone, "7");
		expect(gone.setState).not.toHaveBeenCalled();
		expect(gone.showAlert).toHaveBeenCalled();
	});

	it("alerts when the bot can't be reached", async () => {
		vi.mocked(apiRequest).mockResolvedValueOnce({ ok: false, status: null, error: "offline" });
		const offline = key();
		await syncToggleState(offline, "7");
		expect(offline.setState).not.toHaveBeenCalled();
		expect(offline.showAlert).toHaveBeenCalled();
		expect(logFailure).toHaveBeenCalled();
	});

	it("doesn't ask the bot until the global settings have loaded", async () => {
		const settings = deferred<void>();
		vi.mocked(whenGlobalSettingsLoaded).mockReturnValueOnce(settings.promise);
		vi.mocked(apiRequest).mockResolvedValue({ ok: true, data: { commands: [{ id: 7, name: "Hydrate", isEnabled: true }] } });
		const k = key();

		const sync = syncToggleState(k, "7");
		await Promise.resolve();
		expect(apiRequest).not.toHaveBeenCalled();
		settings.resolve();
		await sync;

		expect(k.setState).toHaveBeenCalledWith(0);
	});

	it.each([
		["a failed sync", { ok: false as const, status: null, error: "offline" }],
		["a sync for a deleted command", { ok: true as const, data: { commands: [] } }],
	])("doesn't alert for %s that was superseded", async (_name, outcome) => {
		const stale = deferred<unknown>();
		vi.mocked(apiRequest)
			.mockReturnValueOnce(stale.promise as never)
			.mockResolvedValueOnce({ ok: true, data: { commands: [{ id: 8, name: "Stretch", isEnabled: false }] } });
		const k = key();

		const first = syncToggleState(k, "7");
		await syncToggleState(k, "8");
		stale.resolve(outcome);
		await first;

		expect(k.showAlert).not.toHaveBeenCalled();
	});

	it("discards a sync superseded by a newer sync for another command", async () => {
		const stale = deferred<unknown>();
		const fresh = deferred<unknown>();
		vi.mocked(apiRequest).mockReturnValueOnce(stale.promise as never).mockReturnValueOnce(fresh.promise as never);
		const k = key();

		const first = syncToggleState(k, "7");
		const second = syncToggleState(k, "8");
		fresh.resolve({ ok: true, data: { commands: [{ id: 8, name: "Stretch", isEnabled: false }] } });
		await second;
		stale.resolve({ ok: true, data: { commands: [{ id: 7, name: "Hydrate", isEnabled: true }] } });
		await first;

		expect(k.setState).toHaveBeenCalledTimes(1);
		expect(k.setState).toHaveBeenCalledWith(1);
	});

	it("discards a sync that finishes after a key press", async () => {
		const stale = deferred<unknown>();
		vi.mocked(apiRequest)
			.mockReturnValueOnce(stale.promise as never)
			.mockResolvedValueOnce({ ok: true, data: { isEnabled: false } });
		const k = key();

		const sync = syncToggleState(k, "7");
		await Promise.resolve(); // let the sync send its request before the press
		await toggleCommand(k, "7");
		stale.resolve({ ok: true, data: { commands: [{ id: 7, name: "Hydrate", isEnabled: true }] } });
		await sync;

		expect(k.setState).toHaveBeenCalledTimes(1);
		expect(k.setState).toHaveBeenCalledWith(1);
	});

	it("keeps a toggle's response from overwriting the state of a newly selected command", async () => {
		const pressed = deferred<unknown>();
		vi.mocked(apiRequest)
			.mockReturnValueOnce(pressed.promise as never)
			.mockResolvedValueOnce({ ok: true, data: { commands: [{ id: 8, name: "Stretch", isEnabled: false }] } });
		const k = key();

		const press = toggleCommand(k, "7");
		await syncToggleState(k, "8");
		pressed.resolve({ ok: true, data: { isEnabled: true } });
		await press;

		expect(k.setState).toHaveBeenCalledTimes(1);
		expect(k.setState).toHaveBeenCalledWith(1);
		expect(k.showOk).toHaveBeenCalled();
	});

	it("tracks keys independently", async () => {
		vi.mocked(apiRequest).mockResolvedValue({ ok: true, data: { commands: [{ id: 7, name: "Hydrate", isEnabled: true }] } });
		const a = key();
		const b = key();
		await Promise.all([syncToggleState(a, "7"), syncToggleState(b, "7")]);
		expect(a.setState).toHaveBeenCalledWith(0);
		expect(b.setState).toHaveBeenCalledWith(0);
	});
});

describe("forgetKey", () => {
	it("stops tracking keys once they disappear", async () => {
		vi.mocked(apiRequest).mockResolvedValue({ ok: true, data: { commands: [{ id: 7, name: "Hydrate", isEnabled: true }] } });
		const before = trackedKeyCount();
		const keys = [key(), key(), key()];
		await Promise.all(keys.map((k) => syncToggleState(k, "7")));
		expect(trackedKeyCount()).toBe(before + 3);

		for (const k of keys) forgetKey(k.id);

		expect(trackedKeyCount()).toBe(before);
	});

	it("leaves the state alone when a sync finishes after its key disappeared", async () => {
		const pending = deferred<unknown>();
		vi.mocked(apiRequest).mockReturnValueOnce(pending.promise as never);
		const k = key();
		const before = trackedKeyCount();

		const sync = syncToggleState(k, "7");
		forgetKey(k.id);
		pending.resolve({ ok: true, data: { commands: [{ id: 7, name: "Hydrate", isEnabled: true }] } });
		await sync;

		expect(k.setState).not.toHaveBeenCalled();
		expect(trackedKeyCount()).toBe(before);
	});

	it("doesn't let a sync from before a key disappeared overwrite the state after it reappears", async () => {
		const stale = deferred<unknown>();
		vi.mocked(apiRequest)
			.mockReturnValueOnce(stale.promise as never)
			.mockResolvedValueOnce({ ok: true, data: { commands: [{ id: 7, name: "Hydrate", isEnabled: false }] } });
		const k = key();

		const before = syncToggleState(k, "7");
		forgetKey(k.id);
		await syncToggleState(k, "7");
		stale.resolve({ ok: true, data: { commands: [{ id: 7, name: "Hydrate", isEnabled: true }] } });
		await before;

		expect(k.setState).toHaveBeenCalledTimes(1);
		expect(k.setState).toHaveBeenCalledWith(1);
	});
});
