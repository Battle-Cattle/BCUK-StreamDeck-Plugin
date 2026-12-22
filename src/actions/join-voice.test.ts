import { beforeEach, describe, expect, it, vi } from "vitest";
import { streamDeckModuleMock } from "../test-utils/streamdeckMock";
import { type CatalogSpy, fakeAction, fakeEvent } from "../test-utils/actionMocks";

vi.mock("@elgato/streamdeck", () => streamDeckModuleMock());
vi.mock("../apiClient", async () => (await import("../test-utils/actionMocks")).apiClientModuleMock());
vi.mock("../globalSettings", async () => (await import("../test-utils/actionMocks")).globalSettingsModuleMock());
const catalogs = vi.hoisted(() => ({ instances: [] as CatalogSpy[] }));
vi.mock("../inspectorCatalog", async () => (await import("../test-utils/actionMocks")).inspectorCatalogModuleMock(catalogs.instances));

import { apiRequest, logFailure } from "../apiClient";
import { getLastJoinedGuildId, setLastJoinedGuildId } from "../voiceState";
import { JoinVoiceAction } from "./join-voice";

beforeEach(() => {
	vi.clearAllMocks();
	setLastJoinedGuildId(null);
});

describe("JoinVoiceAction", () => {
	it("joins the configured channel and remembers its server for Leave Voice", async () => {
		vi.mocked(apiRequest).mockResolvedValue({ ok: true, data: {} });
		const action = fakeAction();

		await new JoinVoiceAction().onKeyDown(fakeEvent({ settings: { channelId: "c1", guildId: "g1" } }, action));

		expect(apiRequest).toHaveBeenCalledWith(expect.anything(), "/voice/join", { channelId: "c1" }, 35_000);
		expect(action.showOk).toHaveBeenCalled();
		expect(getLastJoinedGuildId()).toBe("g1");
	});

	it("alerts without a channel, without calling the bot", async () => {
		const action = fakeAction();

		await new JoinVoiceAction().onKeyDown(fakeEvent({ settings: { channelId: "", guildId: "" } }, action));

		expect(action.showAlert).toHaveBeenCalled();
		expect(apiRequest).not.toHaveBeenCalled();
	});

	it("alerts on a failed join and keeps the previous server", async () => {
		setLastJoinedGuildId("g0");
		vi.mocked(apiRequest).mockResolvedValue({ ok: false, status: 404, error: "not_found" });
		const action = fakeAction();

		await new JoinVoiceAction().onKeyDown(fakeEvent({ settings: { channelId: "c1", guildId: "g1" } }, action));

		expect(action.showAlert).toHaveBeenCalled();
		expect(logFailure).toHaveBeenCalledWith("Join Voice", expect.objectContaining({ ok: false }));
		expect(getLastJoinedGuildId()).toBe("g0");
	});

	it("keeps the later press's server when an earlier join answers last", async () => {
		let answerFirst!: (value: { ok: true; data: unknown }) => void;
		vi.mocked(apiRequest)
			.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve; }) as never)
			.mockResolvedValueOnce({ ok: true, data: {} });
		const join = new JoinVoiceAction();

		const first = join.onKeyDown(fakeEvent({ settings: { channelId: "c1", guildId: "g1" } }));
		await join.onKeyDown(fakeEvent({ settings: { channelId: "c2", guildId: "g2" } }));
		answerFirst({ ok: true, data: {} });
		await first;

		expect(getLastJoinedGuildId()).toBe("g2");
	});

	it("records an earlier join that answers after Leave cleared the later one", async () => {
		let answerFirst!: (value: { ok: true; data: unknown }) => void;
		vi.mocked(apiRequest)
			.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve; }) as never)
			.mockResolvedValueOnce({ ok: true, data: {} });
		const join = new JoinVoiceAction();

		const first = join.onKeyDown(fakeEvent({ settings: { channelId: "c1", guildId: "g1" } }));
		await join.onKeyDown(fakeEvent({ settings: { channelId: "c2", guildId: "g2" } }));
		setLastJoinedGuildId(null); // Leave Voice
		answerFirst({ ok: true, data: {} });
		await first;

		expect(getLastJoinedGuildId()).toBe("g1");
	});

	it("forgets the server after joining a channel saved without one", async () => {
		setLastJoinedGuildId("g0");
		vi.mocked(apiRequest).mockResolvedValue({ ok: true, data: {} });

		await new JoinVoiceAction().onKeyDown(fakeEvent({ settings: { channelId: "c1", guildId: "" } }));

		expect(getLastJoinedGuildId()).toBeNull();
	});

	it.each([
		["a new button", {}, { channelId: "", guildId: "" }],
		["a button saved without its server", { channelId: "c1" }, { channelId: "c1", guildId: "" }],
	])("fills in %s's missing fields", async (_name, settings, expected) => {
		const action = fakeAction();

		await new JoinVoiceAction().onWillAppear(fakeEvent({ settings }, action));

		expect(action.setSettings).toHaveBeenCalledWith(expected);
	});

	it("leaves current settings alone, even with no channel chosen", async () => {
		const action = fakeAction();

		await new JoinVoiceAction().onWillAppear(fakeEvent({ settings: { channelId: "", guildId: "" } }, action));

		expect(action.setSettings).not.toHaveBeenCalled();
	});

	it("parses the guilds list, and rejects a body without one", () => {
		new JoinVoiceAction();
		const { parse } = catalogs.instances.at(-1)!.options!;

		expect(parse({ guilds: [{ guildId: "g1", channels: [{ id: "c1", name: "General" }] }] }))
			.toEqual([expect.objectContaining({ id: "c1", guildId: "g1" })]);
		expect(parse({})).toBeNull();
		expect(parse({ guilds: "nope" })).toBeNull();
	});

	it("sends its catalog to the property inspector and refreshes it on request", async () => {
		const join = new JoinVoiceAction();
		const catalog = catalogs.instances.at(-1)!;

		await join.onPropertyInspectorDidAppear();
		await join.onSendToPlugin(fakeEvent({ event: "refreshChannels", serverUrl: "https://new.example", apiKey: "k2" }));
		await join.onSendToPlugin(fakeEvent({ event: "somethingElse", serverUrl: "x", apiKey: "y" }));

		expect(catalog.show).toHaveBeenCalledTimes(1);
		expect(catalog.refresh).toHaveBeenCalledTimes(1);
		expect(catalog.refresh).toHaveBeenCalledWith({ serverUrl: "https://new.example", apiKey: "k2" });
	});
});
