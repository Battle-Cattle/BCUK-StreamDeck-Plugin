import { beforeEach, describe, expect, it, vi } from "vitest";
import { streamDeckModuleMock } from "../test-utils/streamdeckMock";
import { fakeAction, fakeEvent } from "../test-utils/actionMocks";

vi.mock("@elgato/streamdeck", () => streamDeckModuleMock());
vi.mock("../apiClient", async () => (await import("../test-utils/actionMocks")).apiClientModuleMock());
vi.mock("../globalSettings", async () => (await import("../test-utils/actionMocks")).globalSettingsModuleMock());

import { apiRequest, logFailure } from "../apiClient";
import { getLastJoinedGuildId, setLastJoinedGuildId } from "../voiceState";
import { LeaveVoiceAction } from "./leave-voice";

beforeEach(() => {
	vi.clearAllMocks();
	setLastJoinedGuildId(null);
});

describe("LeaveVoiceAction", () => {
	it("names the server this Stream Deck last joined, then forgets it", async () => {
		setLastJoinedGuildId("g1");
		vi.mocked(apiRequest).mockResolvedValue({ ok: true, data: {} });
		const action = fakeAction();

		await new LeaveVoiceAction().onKeyDown(fakeEvent({ settings: {} }, action));

		expect(apiRequest).toHaveBeenCalledWith(expect.anything(), "/voice/leave", { guildId: "g1" }, 5000);
		expect(action.showOk).toHaveBeenCalled();
		expect(getLastJoinedGuildId()).toBeNull();
	});

	it("lets the bot find the key owner's server when none is known", async () => {
		vi.mocked(apiRequest).mockResolvedValue({ ok: true, data: {} });

		await new LeaveVoiceAction().onKeyDown(fakeEvent({ settings: {} }));

		expect(apiRequest).toHaveBeenCalledWith(expect.anything(), "/voice/leave", {}, 5000);
	});

	it("alerts on a network failure and keeps the server for a retry", async () => {
		setLastJoinedGuildId("g1");
		vi.mocked(apiRequest).mockResolvedValue({ ok: false, status: null, error: "timeout" });
		const action = fakeAction();

		await new LeaveVoiceAction().onKeyDown(fakeEvent({ settings: {} }, action));

		expect(action.showAlert).toHaveBeenCalled();
		expect(logFailure).toHaveBeenCalledWith("Leave Voice", expect.objectContaining({ ok: false }));
		expect(getLastJoinedGuildId()).toBe("g1");
	});

	it("forgets a guild the bot rejects and retries without it", async () => {
		setLastJoinedGuildId("g1");
		vi.mocked(apiRequest)
			.mockResolvedValueOnce({ ok: false, status: 403, error: "Key not approved for this guild" })
			.mockResolvedValueOnce({ ok: true, data: {} });
		const action = fakeAction();

		await new LeaveVoiceAction().onKeyDown(fakeEvent({ settings: {} }, action));

		expect(apiRequest).toHaveBeenNthCalledWith(1, expect.anything(), "/voice/leave", { guildId: "g1" }, 5000);
		expect(apiRequest).toHaveBeenNthCalledWith(2, expect.anything(), "/voice/leave", {}, 5000);
		expect(action.showOk).toHaveBeenCalled();
		expect(action.showAlert).not.toHaveBeenCalled();
		expect(getLastJoinedGuildId()).toBeNull();
	});

	it("still forgets the guild when the retry fails too", async () => {
		setLastJoinedGuildId("g1");
		vi.mocked(apiRequest).mockResolvedValue({ ok: false, status: 403, error: "Key not approved for this guild" });
		const action = fakeAction();

		await new LeaveVoiceAction().onKeyDown(fakeEvent({ settings: {} }, action));

		expect(action.showAlert).toHaveBeenCalled();
		expect(getLastJoinedGuildId()).toBeNull();
	});

	it.each([400, 401, 404, 405, 408, 429, 500, 503])("keeps the guild and doesn't retry on a %i", async (status) => {
		setLastJoinedGuildId("g1");
		vi.mocked(apiRequest).mockResolvedValue({ ok: false, status, error: "nope" });
		const action = fakeAction();

		await new LeaveVoiceAction().onKeyDown(fakeEvent({ settings: {} }, action));

		expect(apiRequest).toHaveBeenCalledTimes(1);
		expect(action.showAlert).toHaveBeenCalled();
		expect(getLastJoinedGuildId()).toBe("g1");
	});

	it.each(["API key not approved for this server", "forbidden", "Forbidden by proxy"])(
		"keeps the guild and doesn't retry on a 403 that isn't the bot's guild rejection (%s)",
		async (error) => {
			setLastJoinedGuildId("g1");
			vi.mocked(apiRequest).mockResolvedValue({ ok: false, status: 403, error });
			const action = fakeAction();

			await new LeaveVoiceAction().onKeyDown(fakeEvent({ settings: {} }, action));

			expect(apiRequest).toHaveBeenCalledTimes(1);
			expect(action.showAlert).toHaveBeenCalled();
			expect(getLastJoinedGuildId()).toBe("g1");
		},
	);

	it("doesn't erase a guild a newer Join recorded while the leave was in flight", async () => {
		setLastJoinedGuildId("g1");
		vi.mocked(apiRequest)
			.mockImplementationOnce(() => {
				setLastJoinedGuildId("g2");
				return Promise.resolve({ ok: false, status: 403, error: "Key not approved for this guild" });
			})
			.mockResolvedValueOnce({ ok: true, data: {} });
		const action = fakeAction();

		await new LeaveVoiceAction().onKeyDown(fakeEvent({ settings: {} }, action));

		// The superseded Leave must not send a guildless request that could end the new session.
		expect(apiRequest).toHaveBeenCalledTimes(1);
		expect(action.showAlert).toHaveBeenCalled();
		expect(action.showOk).not.toHaveBeenCalled();
		expect(getLastJoinedGuildId()).toBe("g2");
	});
});
