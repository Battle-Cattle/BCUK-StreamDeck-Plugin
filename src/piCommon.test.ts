import { readFileSync } from "node:fs";
import { type Context, createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { streamDeckModuleMock } from "./test-utils/streamdeckMock";
import { globalSettingsCases, loopbackHostCases } from "./test-utils/globalSettingsCases";

vi.mock("@elgato/streamdeck", () => streamDeckModuleMock());

import { readGlobalSettings } from "./globalSettings";
import { isLoopbackHost } from "./serverUrl";

type PiCommon = {
	readGlobalSettings: (raw: unknown) => { serverUrl: string; apiKey: string };
	isLoopbackUrl: (url: string) => boolean;
};

// Runs pi-common.js as the classic script it is, with just enough DOM for its top-level listeners,
// and returns its function declarations from the script's global scope.
function loadPiCommon(): PiCommon {
	const source = readFileSync(new URL("../com.expiredminotaur.bcuk.sdPlugin/ui/pi-common.js", import.meta.url), "utf8");
	const element = { value: "", textContent: "", addEventListener: () => undefined };
	const context = createContext({ document: { getElementById: () => element }, URL });
	runInContext(source, context);
	return context as unknown as PiCommon;
}

const pi = loadPiCommon();

describe("global settings: plugin and property inspector agree", () => {
	it.each(globalSettingsCases)("$name", ({ raw, expected }) => {
		expect(readGlobalSettings(raw)).toEqual(expected);
		// The PI's object comes from another realm, so compare its fields rather than the object.
		expect({ ...pi.readGlobalSettings(raw) }).toEqual(expected);
	});
});

describe("loopback detection: plugin and property inspector agree", () => {
	it.each(loopbackHostCases)("%s → %s", (host, loopback) => {
		expect(isLoopbackHost(host)).toBe(loopback);
		expect(pi.isLoopbackUrl(`http://${host}:3000/`)).toBe(loopback);
	});
});

type FakeElement = {
	value: string;
	label: string;
	textContent: string;
	className: string;
	innerHTML: string;
	disabled: boolean;
	children: FakeElement[];
	readonly options: FakeElement[];
	listeners: Record<string, () => void>;
	appendChild: (child: FakeElement) => void;
	addEventListener: (event: string, listener: () => void) => void;
};

function fakeElement(): FakeElement {
	const el: FakeElement = {
		value: "",
		label: "",
		textContent: "",
		className: "",
		disabled: false,
		children: [],
		listeners: {},
		get innerHTML() {
			return "";
		},
		set innerHTML(_html: string) {
			el.children = [];
		},
		// Like a real <select>'s, includes the options inside its <optgroup>s.
		get options() {
			return el.children.flatMap((child) => (child.children.length > 0 ? child.options : [child]));
		},
		appendChild: (child) => el.children.push(child),
		addEventListener: (event, listener) => {
			el.listeners[event] = listener;
		},
	};
	return el;
}

type CatalogPage = {
	setupCatalogPage: (options: Record<string, unknown>) => { isLoaded: () => boolean; redraw: () => void };
	handlePluginMessage: (payload: Record<string, unknown>) => void;
	setStatus: (msg: string, isOk?: boolean) => void;
};

// Loads pi-common.js into a page with the given elements (missing ids return null, like a real
// page), with an open socket whose sent messages are recorded, then runs the page's own script.
function loadPage(ids: string[], pageScript = "") {
	const elements = Object.fromEntries(ids.map((id) => [id, fakeElement()]));
	const sent: Array<Record<string, unknown>> = [];
	// Pending setTimeout callbacks by id, so a test can fire them or see them cancelled.
	const timers = new Map<number, () => void>();
	let nextTimer = 1;
	const source = readFileSync(new URL("../com.expiredminotaur.bcuk.sdPlugin/ui/pi-common.js", import.meta.url), "utf8");
	const context = createContext({
		document: { getElementById: (id: string) => elements[id] ?? null, createElement: () => fakeElement() },
		URL,
		WebSocket: { OPEN: 1 },
		setTimeout: (callback: () => void) => {
			timers.set(nextTimer, callback);
			return nextTimer++;
		},
		clearTimeout: (id: number) => timers.delete(id),
	});
	runInContext(source, context);
	runInContext("ws = { readyState: 1, send: (m) => sentMessages.push(JSON.parse(m)) };", Object.assign(context, { sentMessages: sent }));
	runInContext(pageScript, context);
	// Looks up one of the page's elements, failing the test if the page wasn't given that id.
	const el = (id: string): FakeElement => {
		const element = elements[id];
		if (!element) throw new Error(`The test page has no #${id}`);
		return element;
	};
	// Fires every pending timer, as if their delays had all passed.
	const runTimers = () => {
		const pending = [...timers.values()];
		timers.clear();
		for (const callback of pending) callback();
	};
	return { pi: context as unknown as CatalogPage, el, sent, runTimers };
}

const catalogOptions = (render = vi.fn(), onLoaded = vi.fn()) => ({
	selectId: "command",
	placeholder: "— select a command —",
	loadedEvent: "commandsLoaded",
	errorEvent: "commandsError",
	listKey: "commands",
	refreshEvent: "refreshCommands",
	noun: "commands",
	render,
	onLoaded,
});

describe("setupCatalogPage", () => {
	const ids = ["command", "refreshBtn", "status", "serverUrl", "apiKey", "urlWarning"];

	it("fills the dropdown after the placeholder on the loaded message, then re-enables refresh", () => {
		const { pi, el } = loadPage(ids);
		const render = vi.fn();
		const onLoaded = vi.fn();
		const page = pi.setupCatalogPage(catalogOptions(render, onLoaded));
		el("refreshBtn").disabled = true;

		pi.handlePluginMessage({ event: "commandsLoaded", commands: [{ id: 1 }] });

		expect(el("command").children.map((c) => c.textContent)).toEqual(["— select a command —"]);
		expect(render).toHaveBeenCalledWith(el("command"), [{ id: 1 }]);
		expect(onLoaded).toHaveBeenCalled();
		expect(page.isLoaded()).toBe(true);
		expect(el("status").textContent).toBe("Commands loaded.");
		expect(el("refreshBtn").disabled).toBe(false);
	});

	it("shows the error message and re-enables refresh without loading anything", () => {
		const { pi, el } = loadPage(ids);
		const render = vi.fn();
		const page = pi.setupCatalogPage(catalogOptions(render));
		el("refreshBtn").disabled = true;

		pi.handlePluginMessage({ event: "commandsError", error: "Invalid API key" });

		expect(el("status").textContent).toBe("Error: Invalid API key");
		expect(render).not.toHaveBeenCalled();
		expect(page.isLoaded()).toBe(false);
		expect(el("refreshBtn").disabled).toBe(false);
	});

	it("ignores another page's messages", () => {
		const { pi, el } = loadPage(ids);
		const render = vi.fn();
		pi.setupCatalogPage(catalogOptions(render));
		el("refreshBtn").disabled = true;

		pi.handlePluginMessage({ event: "channelsLoaded", channels: [] });

		expect(render).not.toHaveBeenCalled();
		expect(el("refreshBtn").disabled).toBe(true);
	});

	it("renders the last loaded list again on redraw, and does nothing before one has loaded", () => {
		const { pi, el } = loadPage(ids);
		const render = vi.fn();
		const page = pi.setupCatalogPage(catalogOptions(render));

		page.redraw();
		expect(render).not.toHaveBeenCalled();

		pi.handlePluginMessage({ event: "commandsLoaded", commands: [{ id: 1 }] });
		el("command").children.push(fakeElement());
		page.redraw();

		expect(render).toHaveBeenCalledTimes(2);
		expect(render).toHaveBeenLastCalledWith(el("command"), [{ id: 1 }]);
		expect(el("command").children.map((c) => c.textContent)).toEqual(["— select a command —"]);
	});

	it("saves the form's connection and asks the plugin to refetch with it when refresh is clicked", () => {
		const { pi, el, sent } = loadPage(ids);
		pi.setupCatalogPage(catalogOptions());
		(pi as unknown as { receiveGlobalSettings: (s: object) => void }).receiveGlobalSettings({});
		sent.length = 0;
		el("serverUrl").value = " https://bot.example ";
		el("apiKey").value = "k";

		const click = el("refreshBtn").listeners.click;
		expect(click).toBeDefined();
		click?.();

		expect(el("refreshBtn").disabled).toBe(true);
		expect(el("status").textContent).toBe("Fetching commands…");
		expect(sent.map((m) => (m.payload as { event: string }).event)).toEqual(["saveConnection", "refreshCommands"]);
		expect({ ...sent[1]?.payload as object }).toEqual({ event: "refreshCommands", serverUrl: "https://bot.example", apiKey: "k" });
	});
});

describe("plain-HTTP warning", () => {
	const warning = "Plain HTTP sends your API key unencrypted. Use https:// if the bot has it.";

	it.each([
		["http://bot.lan:3000", warning],
		["HTTP://203.0.113.7", warning],
		["http://localhost:3000", ""],
		["https://bot.example", ""],
		["bot.lan:3000", ""],
		["http://", ""],
		["", ""],
	])("%s → %j", (serverUrl, expected) => {
		const { pi, el } = loadPage(["serverUrl", "apiKey", "urlWarning"]);

		(pi as unknown as { applyGlobalSettings: (s: Record<string, string>) => void }).applyGlobalSettings({ serverUrl, apiKey: "k" });

		expect(el("urlWarning").textContent).toBe(expected);
	});
});

describe("setStatus", () => {
	it("does nothing on a page without a status line", () => {
		const { pi } = loadPage(["serverUrl", "apiKey", "urlWarning"]);

		expect(() => pi.setStatus("Fetching…")).not.toThrow();
	});

	it("clears a success message once its delay passes", () => {
		const { pi, el, runTimers } = loadPage(["status", "serverUrl", "apiKey", "urlWarning"]);

		pi.setStatus("Commands loaded.", true);
		runTimers();

		expect(el("status").textContent).toBe("");
		expect(el("status").className).toBe("");
	});

	it("doesn't let an earlier success message's timer clear a newer message", () => {
		const { pi, el, runTimers } = loadPage(["status", "serverUrl", "apiKey", "urlWarning"]);

		pi.setStatus("Commands loaded.", true);
		pi.setStatus("No commands match.");
		runTimers();

		expect(el("status").textContent).toBe("No commands match.");
	});
});


describe("matchesFilter", () => {
	const { matchesFilter } = loadPiCommon() as unknown as {
		matchesFilter: (filter: string, ...fields: Array<string | null | undefined>) => boolean;
	};

	it.each([
		["", true],
		["  ", true],
		["clap", true],
		["!CLAP", true],
		["  Cla ", true],
		["memes", true],
		["boo", false],
		["!", true],
	])("%j → %s", (filter, expected) => {
		expect(matchesFilter(filter, "!clap", "Memes")).toBe(expected);
	});

	it("skips missing fields", () => {
		expect(matchesFilter("x", null, undefined)).toBe(false);
	});
});

describe("groupByField", () => {
	const { groupByField } = loadPiCommon() as unknown as {
		groupByField: (items: Array<Record<string, unknown>>, key: string) => Array<{ label: string | null; items: unknown[] }>;
	};

	it("keeps the list's order, with uncategorised items last", () => {
		const a1 = { c: "A", n: 1 };
		const none1 = { c: null, n: 2 };
		const b1 = { c: "B", n: 3 };
		const a2 = { c: "A", n: 4 };
		const none2 = { c: "", n: 5 };
		const groups = groupByField([a1, none1, b1, a2, none2], "c");

		expect(groups.map((g) => ({ label: g.label, items: [...g.items] }))).toEqual([
			{ label: "A", items: [a1, a2] },
			{ label: "B", items: [b1] },
			{ label: null, items: [none1, none2] },
		]);
	});

	it("returns no groups for an empty list", () => {
		expect(groupByField([], "c")).toHaveLength(0);
	});
});

describe("Play SFX page", () => {
	const html = readFileSync(new URL("../com.expiredminotaur.bcuk.sdPlugin/ui/play-sfx.html", import.meta.url), "utf8");
	// The page's own script is its one bare <script> (pi-common.js is loaded with a src).
	const scriptStart = html.indexOf("<script>") + "<script>".length;
	const inline = html.slice(scriptStart, html.indexOf("</script>", scriptStart));
	const ids = ["command", "filter", "refreshBtn", "status", "serverUrl", "apiKey", "urlWarning"];
	const triggers = [
		{ triggerCommand: "!airhorn", categoryName: null },
		{ triggerCommand: "!boo", categoryName: "Crowd" },
		{ triggerCommand: "!clap", categoryName: "Crowd" },
		{ triggerCommand: "!bonk", categoryName: "Memes" },
	];

	function openPage(savedCommand = "") {
		const page = loadPage(ids, inline);
		const pi = page.pi as CatalogPage & { onButtonSettings: (s: Record<string, unknown>) => void };
		pi.onButtonSettings({ command: savedCommand });
		pi.handlePluginMessage({ event: "commandsLoaded", triggers });
		// Types in the search box.
		const type = (text: string) => {
			page.el("filter").value = text;
			page.el("filter").listeners.input?.();
		};
		const groups = () =>
			page.el("command").children.slice(1).map((g) => [g.label, ...g.children.map((o) => o.textContent)]);
		const saved = () => page.sent.filter((m) => m.event === "setSettings").map((m) => ({ ...(m.payload as object) }));
		return { ...page, type, groups, saved };
	}

	it("groups the commands by category, uncategorised last", () => {
		const { groups } = openPage();

		expect(groups()).toEqual([
			["Crowd", "!boo", "!clap"],
			["Memes", "!bonk"],
			["Other", "!airhorn"],
		]);
	});

	it("lists only the commands matching the search, and says how many", () => {
		const { type, groups, el, saved } = openPage();

		type("bo");

		expect(groups()).toEqual([
			["Crowd", "!boo"],
			["Memes", "!bonk"],
		]);
		expect(el("status").textContent).toBe("2 of 4 commands match.");
		expect(saved()).toEqual([]);
	});

	it("matches on the category too", () => {
		const { type, groups } = openPage();

		type("crowd");

		expect(groups()).toEqual([["Crowd", "!boo", "!clap"]]);
	});

	it("picks and saves the command when only one matches", () => {
		const { type, el, saved } = openPage();

		type("cla");

		expect(el("command").value).toBe("!clap");
		expect(saved()).toEqual([{ command: "!clap" }]);
		expect(el("status").textContent).toBe("1 of 4 commands match.");
	});

	it("keeps the saved command listed when the search hides it", () => {
		const { type, groups, el, saved } = openPage("!bonk");

		type("zzz");

		expect(groups()).toEqual([["Memes", "!bonk"]]);
		expect(el("command").value).toBe("!bonk");
		expect(el("status").textContent).toBe("No commands match.");
		expect(saved()).toEqual([]);
	});

	it("restores the full list and clears the status when the search is cleared", () => {
		const { type, groups, el } = openPage();

		type("boo");
		type("");

		expect(groups()).toHaveLength(3);
		expect(el("status").textContent).toBe("");
	});

	it("applies a search typed before the list loaded once it arrives", () => {
		const page = loadPage(ids, inline);
		const pi = page.pi as CatalogPage & { onButtonSettings: (s: Record<string, unknown>) => void };
		pi.onButtonSettings({ command: "" });
		page.el("filter").value = "cla";
		page.el("filter").listeners.input?.();

		pi.handlePluginMessage({ event: "commandsLoaded", triggers });

		expect(page.el("command").value).toBe("!clap");
		expect(page.el("status").textContent).toBe("1 of 4 commands match.");
		const saved = page.sent.filter((m) => m.event === "setSettings").map((m) => ({ ...(m.payload as object) }));
		expect(saved).toEqual([{ command: "!clap" }]);
	});

	it("keeps \"Commands loaded.\" when the list arrives with a blank search", () => {
		const { el } = openPage();

		expect(el("status").textContent).toBe("Commands loaded.");
	});

	it("lists a saved command in its category when settings arrive after a search hid it", () => {
		const { pi, type, groups, el } = openPage();
		type("zzz");

		(pi as CatalogPage & { onButtonSettings: (s: Record<string, unknown>) => void }).onButtonSettings({ command: "!bonk" });

		expect(groups()).toEqual([["Memes", "!bonk"]]);
		expect(el("command").value).toBe("!bonk");
	});

	it("keeps a search's sole match picked when settings for another command arrive late", () => {
		const { pi, type, el, saved, groups } = openPage();
		type("cla");

		(pi as CatalogPage & { onButtonSettings: (s: Record<string, unknown>) => void }).onButtonSettings({ command: "!bonk" });

		expect(el("command").value).toBe("!clap");
		expect(saved().at(-1)).toEqual({ command: "!clap" });
		expect(groups()).toEqual([["Crowd", "!clap"]]);
	});

	it("drops the old saved command from the list when typing picks a sole match", () => {
		const { type, groups, el, saved } = openPage("!bonk");

		type("cla");

		expect(groups()).toEqual([["Crowd", "!clap"]]);
		expect(el("command").value).toBe("!clap");
		expect(saved()).toEqual([{ command: "!clap" }]);
	});

	it("ignores the search box until the list has loaded", () => {
		const page = loadPage(ids, inline);
		page.el("filter").value = "boo";
		page.el("filter").listeners.input?.();

		expect(page.el("command").children).toHaveLength(0);
		expect(page.el("status").textContent).toBe("");
	});

	it("saves a command picked from the dropdown", () => {
		const { el, saved } = openPage();

		el("command").value = "!boo";
		el("command").listeners.change?.();

		expect(saved()).toEqual([{ command: "!boo" }]);
	});
});

type ConnectionPage = CatalogPage & {
	receiveGlobalSettings: (settings: Record<string, unknown>) => void;
	saveGlobal: () => Record<string, unknown>;
};

// Loads pi-connection.js and pi-common.js into one page, as the HTML pages do, with an open socket.
function loadConnectionPage() {
	const ids = ["connection", "serverUrl", "apiKey", "urlWarning", "authBtn", "authStatus", "apiKeySection", "refreshBtn"];
	const elements = Object.fromEntries(ids.map((id) => [id, Object.assign(fakeElement(), { open: false })]));
	const sent: Array<{ event: string; payload?: Record<string, unknown> }> = [];
	const context = createContext({ document: { getElementById: (id: string) => elements[id] ?? null }, URL, WebSocket: { OPEN: 1 } });
	for (const name of ["pi-connection.js", "pi-common.js"]) {
		runInContext(readFileSync(new URL(`../com.expiredminotaur.bcuk.sdPlugin/ui/${name}`, import.meta.url), "utf8"), context);
	}
	runInContext("ws = { readyState: 1, send: (m) => sentMessages.push(JSON.parse(m)) };", Object.assign(context, { sentMessages: sent }));
	const el = (id: string) => elements[id]!; // Every id the tests use is in `ids` above.
	const requests = () => sent.filter((m) => m.event === "sendToPlugin").map((m) => m.payload);
	return { pi: context as unknown as ConnectionPage, el, sent, requests };
}

const login = { serverUrl: "https://bot.example", apiKey: "secret", loginServerUrl: "https://bot.example" };

describe("connection section", () => {
	it("asks for the login state once, when the settings first arrive", () => {
		const { pi: page, requests } = loadConnectionPage();

		page.receiveGlobalSettings(login);
		page.receiveGlobalSettings(login);

		expect(requests()).toEqual([{ event: "getAuthState", serverUrl: login.serverUrl, apiKey: "secret" }]);
	});

	it("never shows a login key, and keeps it when the form is saved", () => {
		const { pi: page, el } = loadConnectionPage();
		page.receiveGlobalSettings(login);
		expect(el("apiKey").value).toBe("");

		el("serverUrl").value = "https://other.example";

		expect({ ...page.saveGlobal() }).toEqual({ ...login, serverUrl: "https://other.example" });
	});

	it("sends back the key revision it read, so the plugin can spot an out-of-date save", () => {
		const { pi: page, el } = loadConnectionPage();
		page.receiveGlobalSettings({ ...login, keyRevision: 3 });
		el("serverUrl").value = "https://other.example";

		expect({ ...page.saveGlobal() }).toEqual({ ...login, serverUrl: "https://other.example", keyRevision: 3 });
	});

	it("asks the plugin to save, never writing the settings itself", () => {
		const { pi: page, el, sent } = loadConnectionPage();
		page.receiveGlobalSettings({ ...login, keyRevision: 3 });
		sent.length = 0;
		el("serverUrl").value = "https://other.example";

		page.saveGlobal();

		expect(sent.map((m) => m.event)).toEqual(["sendToPlugin"]);
		expect({ ...sent[0]?.payload }).toEqual({
			event: "saveConnection", serverUrl: "https://other.example", apiKey: "secret", keyRevision: 3, copy: expect.any(String),
		});
	});

	it("saves nothing before the settings are read, and keeps the edit to save afterwards", () => {
		const { pi: page, el, requests } = loadConnectionPage();
		el("serverUrl").value = "https://early.example";

		page.saveGlobal();

		expect(requests().filter((r) => r?.event === "saveConnection")).toEqual([]);

		page.receiveGlobalSettings(login);

		expect(page.saveGlobal().serverUrl).toBe("https://early.example");
		expect(requests().filter((r) => r?.event === "saveConnection")).toHaveLength(1);
	});

	it("takes the new key revision from the plugin's answer, leaving the form alone", () => {
		const { pi: page, el, sent, requests } = loadConnectionPage();
		page.receiveGlobalSettings(login);
		el("serverUrl").value = "https://typed.example";
		page.saveGlobal();
		const copy = requests().find((r) => r?.event === "saveConnection")?.copy;
		sent.length = 0;
		el("serverUrl").value = "typing";

		page.handlePluginMessage({ event: "settingsSaved", keyRevision: 4, copy });

		expect(sent).toEqual([]);
		expect(el("serverUrl").value).toBe("typing");
		expect(page.saveGlobal().keyRevision).toBe(4);
	});

	it("ignores the revision in an answer to another copy", () => {
		const { pi: page } = loadConnectionPage();
		page.receiveGlobalSettings({ ...login, keyRevision: 3 });

		page.handlePluginMessage({ event: "settingsSaved", keyRevision: 4, copy: "another panel's" });

		expect(page.saveGlobal().keyRevision).toBe(3);
	});

	it("reads the settings again after a save the plugin found out of date", () => {
		const { pi: page, sent } = loadConnectionPage();

		page.handlePluginMessage({ event: "settingsSaved", stale: true });

		expect(sent.map((m) => m.event)).toEqual(["getGlobalSettings"]);
	});

	it("counts its own key change, so a second edit before the reply isn't out of date", () => {
		const { pi: page, el, requests } = loadConnectionPage();
		page.receiveGlobalSettings({ serverUrl: login.serverUrl, apiKey: "old", keyRevision: 3 });
		for (const apiKey of ["first", "second"]) {
			el("apiKey").value = apiKey;
			page.saveGlobal();
		}
		const copy = requests().find((r) => r?.event === "saveConnection")?.copy;
		page.handlePluginMessage({ event: "settingsSaved", keyRevision: 4, copy });

		const saves = requests().filter((r) => r?.event === "saveConnection");
		expect(saves.map((r) => r?.keyRevision)).toEqual([3, 4]);
		expect(page.saveGlobal().keyRevision).toBe(5);
	});

	it("names the same copy of the settings in each save until it reads them again", () => {
		const { pi: page, el, requests } = loadConnectionPage();
		const edit = (url: string) => {
			el("serverUrl").value = url;
			page.saveGlobal();
		};
		page.receiveGlobalSettings(login);
		edit("https://one.example");
		edit("https://two.example");
		page.receiveGlobalSettings(login);
		edit("https://three.example");

		const copies = requests().filter((r) => r?.event === "saveConnection").map((r) => r?.copy);
		expect(copies[0]).toBe(copies[1]);
		expect(copies[2]).not.toBe(copies[1]);
	});

	it("keeps an unsaved edit when the settings are read again", () => {
		const { pi: page, el } = loadConnectionPage();
		page.receiveGlobalSettings({ serverUrl: "https://a.example", apiKey: "old" });
		el("serverUrl").value = "https://typing.example";

		page.receiveGlobalSettings({ serverUrl: "https://b.example", apiKey: "new" });

		expect(el("serverUrl").value).toBe("https://typing.example");
		expect(el("apiKey").value).toBe("new");
	});

	it("replaces a login key with one typed into the field", () => {
		const { pi: page, el } = loadConnectionPage();
		page.receiveGlobalSettings(login);
		el("apiKey").value = " pasted ";

		expect({ ...page.saveGlobal() }).toEqual({ serverUrl: login.serverUrl, apiKey: "pasted", keyRevision: 1 });
	});

	it("checks the login again when a field is edited", () => {
		const { pi: page, el, sent, requests } = loadConnectionPage();
		page.receiveGlobalSettings({});
		sent.length = 0;
		el("serverUrl").value = "https://bot.example";

		el("serverUrl").listeners.change!(); // pi-common.js adds it on load.

		expect(requests()).toEqual([
			{ event: "saveConnection", serverUrl: "https://bot.example", apiKey: "", copy: expect.stringMatching(/./) },
			{ event: "getAuthState", serverUrl: "https://bot.example", apiKey: "" },
		]);
	});

	it.each([
		[{ status: "loggedOut" }, "Log in", ""],
		[{ status: "loggedOut", message: "Login cancelled" }, "Log in", "Login cancelled"],
		[{ status: "loggedIn", name: "Sam" }, "Log out", "Logged in as Sam"],
		[{ status: "loggedIn" }, "Log out", "Logged in"],
		[{ status: "apiKey", name: "Sam" }, "Log in", "Using Sam's API key"],
		[{ status: "apiKey" }, "Log in", "Using an API key"],
		[{ status: "loggingIn" }, "Log in", "Waiting for you to allow access in your browser… Press Log in to start again."],
	])("shows %o", (state, button, text) => {
		const { pi: page, el } = loadConnectionPage();

		page.handlePluginMessage({ event: "authState", ...state });

		expect(el("authBtn").textContent).toBe(button);
		expect(el("authStatus").textContent).toBe(text);
	});

	it("doesn't save an unedited form over a key the plugin may have just saved", () => {
		const { pi: page, el, sent } = loadConnectionPage();
		page.receiveGlobalSettings(login);
		el("serverUrl").value = "https://other.example";
		el("authBtn").listeners.click!();
		sent.length = 0;

		el("authBtn").listeners.click!();

		expect(sent.map((m) => m.payload?.event)).not.toContain("saveConnection");
	});

	it("keeps the Log in button off until the settings are read", () => {
		const { pi: page, el } = loadConnectionPage();
		expect((el("authBtn") as { disabled?: boolean }).disabled).toBe(true);

		page.receiveGlobalSettings(login);

		expect((el("authBtn") as { disabled?: boolean }).disabled).toBe(false);
	});

	it("saves the form, then logs in or out with the button", () => {
		const { pi: page, el, sent } = loadConnectionPage();
		page.receiveGlobalSettings({});
		sent.length = 0;
		el("serverUrl").value = "https://bot.example";

		el("authBtn").listeners.click!(); // pi-connection.js adds it on load.
		page.handlePluginMessage({ event: "authState", status: "loggedIn" });
		el("authBtn").listeners.click!();

		expect(sent.map((m) => m.payload?.event ?? m.event)).toEqual([
			"saveConnection", "logIn", "logOut",
		]);
	});

	it("reads the settings again only when the plugin changed them, leaving an edit alone", () => {
		const { pi: page, sent } = loadConnectionPage();

		page.handlePluginMessage({ event: "authState", status: "loggedIn" });
		expect(sent).toEqual([]);
		page.handlePluginMessage({ event: "authState", status: "loggedOut", settingsChanged: true });

		expect(sent.map((m) => m.event)).toEqual(["getGlobalSettings"]);
	});

	it("reloads the list after a login once the new settings arrive, even with Refresh disabled", () => {
		const { pi: page, el, requests } = loadConnectionPage();
		runInContext(
			'setupCatalogPage({ selectId: "refreshBtn", refreshEvent: "refreshCommands", noun: "commands" });',
			page as unknown as Context,
		);
		el("refreshBtn").disabled = true;

		page.handlePluginMessage({ event: "authState", status: "loggedIn", justLoggedIn: true });
		expect(requests()).toEqual([]);
		page.receiveGlobalSettings(login);

		expect(requests()).toContainEqual({ event: "refreshCommands", serverUrl: login.serverUrl, apiKey: "secret" });
	});
});
