// Shared property-inspector plumbing for every BCUK action: the Stream Deck WebSocket, the
// plugin-wide connection settings (Server URL, login or API key) and the status line. Each page defines
// optional hooks before this file's connect function is called by Stream Deck:
//   onButtonSettings(settings)  – per-button settings arrived
//   onPluginMessage(payload)    – the plugin sent a sendToPropertyInspector message
// A page with a dropdown filled from the plugin calls setupCatalogPage instead of handling the
// list's messages itself.
/* global onButtonSettings, onPluginMessage, showAuthState */

let ws = null;
let context = null;
let globals = { serverUrl: "", apiKey: "" };
// Names the settings last read, so the plugin can refuse every later save built on a refused one.
let copyId = newCopyId();
// Nothing is saved before the first read, as the empty form would overwrite what's stored.
let settingsRead = false;
// The handler setupCatalogPage registered for the plugin's list messages, if the page has one.
let catalogMessageHandler = null;
// Whether the plugin has been asked for the login state since the page opened.
let authAsked = false;
// Set after a login, so the page's list reloads once the new key has arrived.
let refreshAfterSettings = false;
// Refetches the page's list, set by setupCatalogPage on a page that has one.
let reloadCatalog = null;
// The pending timer that clears a success status, so a newer status can cancel it.
let statusTimer = null;

/**
 * Called by Stream Deck once the page has loaded.
 * Opens the WebSocket, registers the page and asks for its settings; incoming settings and plugin messages go to the page's hooks.
 * @param {number} port The port Stream Deck's WebSocket listens on.
 * @param {string} uuid This property inspector's context.
 * @param {string} registerEvent The event to register the page with.
 */
function connectElgatoStreamDeckSocket(port, uuid, registerEvent) {
	ws = new WebSocket(`ws://127.0.0.1:${port}`);

	ws.onopen = () => {
		context = uuid;
		ws.send(JSON.stringify({ event: registerEvent, uuid }));
		ws.send(JSON.stringify({ event: "getSettings", context: uuid }));
		ws.send(JSON.stringify({ event: "getGlobalSettings", context: uuid }));
	};

	ws.onmessage = (e) => {
		const data = JSON.parse(e.data);
		if (data.event === "didReceiveSettings" && typeof onButtonSettings === "function") {
			onButtonSettings(data.payload.settings || {});
		}
		if (data.event === "didReceiveGlobalSettings") {
			receiveGlobalSettings(data.payload.settings || {});
		}
		if (data.event === "sendToPropertyInspector") {
			handlePluginMessage(data.payload);
		}
	};
}

/**
 * Shows delivered global settings, asks for the login state the first time, and reloads the
 * page's list if a login is waiting on the new key.
 * @param {object} settings The stored global settings.
 */
function receiveGlobalSettings(settings) {
	applyGlobalSettings(settings);
	if (!authAsked) {
		authAsked = true;
		sendAuthRequest("getAuthState");
	}
	if (refreshAfterSettings) {
		refreshAfterSettings = false;
		// Not a click on Refresh, which is disabled while an earlier fetch is still out.
		if (reloadCatalog) reloadCatalog();
	}
}

/**
 * Sends the plugin a login request with the connection the page is using.
 * @param {string} event "getAuthState", "logIn" or "logOut".
 */
function sendAuthRequest(event) {
	sendToPlugin({ event, serverUrl: globals.serverUrl, apiKey: globals.apiKey });
}

/**
 * Shows the plugin's login state. When the plugin has changed the saved settings, asks for them
 * again, as saving this page's old copy would undo that. Otherwise the form is left alone, so an
 * edit in progress isn't replaced.
 * @param {object} state The plugin's authState message.
 */
function handleAuthState(state) {
	if (typeof showAuthState === "function") showAuthState(state);
	if (state.justLoggedIn) refreshAfterSettings = true;
	if (state.justLoggedIn || state.settingsChanged) send("getGlobalSettings");
}

/**
 * Takes the plugin's answer to a save: the new key revision, or, for a save made from an
 * out-of-date copy, a request for the settings as they are now.
 * @param {{stale?: boolean, keyRevision?: number, copy?: string}} reply The plugin's settingsSaved message.
 */
function handleSettingsSaved(reply) {
	if (reply.stale) send("getGlobalSettings");
	// A reply to an earlier save mustn't take back the revision a later one has counted.
	// Nor may a reply to another panel, or to an older copy, move this one's on.
	else if (reply.copy === copyId) globals.keyRevision = Math.max(globals.keyRevision || 0, reply.keyRevision);
}

/**
 * Passes a plugin message to the catalog set up by {@link setupCatalogPage} and to the page's own
 * onPluginMessage hook, whichever the page has.
 * @param {object} payload The plugin's message.
 */
function handlePluginMessage(payload) {
	if (payload.event === "settingsSaved") {
		handleSettingsSaved(payload);
		return;
	}
	if (payload.event === "authState") {
		handleAuthState(payload);
		return;
	}
	if (catalogMessageHandler) catalogMessageHandler(payload);
	if (typeof onPluginMessage === "function") onPluginMessage(payload);
}

/**
 * Wires a page's dropdown to a list the plugin sends: fills it on the loaded message, shows the
 * error message, re-enables the refresh button after either, and makes the refresh button save
 * the connection fields and ask the plugin to refetch with them.
 * @param {object} options How the page's list is named, delivered and drawn.
 * @param {string} options.selectId The dropdown's element id.
 * @param {string} options.placeholder The empty first option's text, e.g. "— select a command —".
 * @param {string} options.loadedEvent The plugin's "list loaded" message name.
 * @param {string} options.errorEvent The plugin's "list failed" message name.
 * @param {string} options.listKey The key holding the list in the loaded message.
 * @param {string} options.refreshEvent The message the refresh button sends.
 * @param {string} options.noun The list's name in status text, lower case, e.g. "commands".
 * @param {(select: HTMLSelectElement, items: Array<object>) => void} options.render Appends the
 *   items' options to the emptied dropdown.
 * @param {() => void} options.onLoaded Runs after each render, e.g. to reselect the saved value.
 * @returns {{isLoaded: () => boolean, redraw: () => void}} `isLoaded` says whether the plugin's
 *   list has been loaded into the dropdown yet; `redraw` renders the last loaded list again (e.g.
 *   after the page's filter changes), and does nothing before a list has loaded.
 */
function setupCatalogPage(options) {
	const select = document.getElementById(options.selectId);
	const refreshButton = document.getElementById("refreshBtn");
	const capitalised = options.noun.charAt(0).toUpperCase() + options.noun.slice(1);
	let loaded = false;
	let items = [];

	/** Empties the dropdown and renders the last loaded list after the placeholder. */
	const draw = () => {
		select.innerHTML = "";
		const placeholder = document.createElement("option");
		placeholder.value = "";
		placeholder.textContent = options.placeholder;
		select.appendChild(placeholder);
		options.render(select, items);
		options.onLoaded();
	};

	catalogMessageHandler = (payload) => {
		if (payload.event === options.loadedEvent) {
			items = payload[options.listKey] || [];
			loaded = true;
			draw();
			setStatus(`${capitalised} loaded.`, true);
		} else if (payload.event === options.errorEvent) {
			setStatus(`Error: ${payload.error}`);
		} else {
			return;
		}
		refreshButton.disabled = false;
	};

	/** Saves the form and asks the plugin for the list again. */
	const reload = () => {
		setStatus(`Fetching ${options.noun}…`);
		refreshButton.disabled = true;
		// Save first, and pass the fields along, so the plugin uses exactly what's in the form.
		const { serverUrl, apiKey } = saveGlobal();
		sendToPlugin({ event: options.refreshEvent, serverUrl, apiKey });
	};
	refreshButton.addEventListener("click", reload);
	reloadCatalog = reload;

	return {
		isLoaded: () => loaded,
		/** Renders the last loaded list again; does nothing before one has loaded. */
		redraw: () => {
			if (loaded) draw();
		},
	};
}

/**
 * Whether any of an item's fields contains the filter text, ignoring case and a leading "!" on the
 * filter (so "clap" and "!clap" both find "!clap").
 * @param {string} filter What the user typed; blank matches everything.
 * @param {...(string|null|undefined)} fields The item's searchable text, e.g. its command and category.
 * @returns {boolean} True when the filter is blank or found in at least one field.
 */
function matchesFilter(filter, ...fields) {
	const needle = filter.trim().toLowerCase().replace(/^!/, "");
	if (!needle) return true;
	return fields.some((field) => typeof field === "string" && field.toLowerCase().includes(needle));
}

/**
 * Groups a list by one of its fields, keeping the list's order within each group and the order in
 * which groups first appear, with items that have no value for the field in a last group.
 * @param {Array<object>} items The list, e.g. the bot's SFX triggers.
 * @param {string} key The field to group by, e.g. "categoryName".
 * @returns {Array<{label: string|null, items: Array<object>}>} One entry per distinct value, the
 *   ungrouped items last under a null label.
 */
function groupByField(items, key) {
	const groups = new Map();
	for (const item of items) {
		const label = typeof item[key] === "string" && item[key] ? item[key] : null;
		if (!groups.has(label)) groups.set(label, []);
		groups.get(label).push(item);
	}
	const ungrouped = groups.get(null);
	groups.delete(null);
	const result = [...groups].map(([label, grouped]) => ({ label, items: grouped }));
	if (ungrouped) result.push({ label: null, items: ungrouped });
	return result;
}

/**
 * A name for a newly read copy of the settings.
 * @returns {string} One no other copy has.
 */
function newCopyId() {
	return `${Date.now()}-${Math.random()}`;
}

/**
 * Shows the stored global settings in the connection fields, leaving a field the user has edited
 * and not yet saved.
 * @param {object} s The stored global settings.
 */
function applyGlobalSettings(s) {
	const previous = globals;
	copyId = newCopyId();
	settingsRead = true;
	const authButton = document.getElementById("authBtn");
	if (authButton) authButton.disabled = false;
	globals = readGlobalSettings(s);
	showField("serverUrl", previous.serverUrl, globals.serverUrl);
	showField("apiKey", shownKey(previous), shownKey(globals));
	updateUrlWarning();
}

/**
 * What the key field shows for some settings: a login key is never shown.
 * @param {{apiKey: string, loginServerUrl?: string}} settings The settings.
 * @returns {string} The pasted key, or an empty string.
 */
function shownKey(settings) {
	return settings.loginServerUrl ? "" : settings.apiKey;
}

/**
 * Replaces a field's value, unless it holds an edit that hasn't been saved.
 * @param {string} id The field's element id.
 * @param {string} previous What the field held when last read or saved.
 * @param {string} next What to show.
 */
function showField(id, previous, next) {
	const field = document.getElementById(id);
	if (field.value.trim() === previous) field.value = next;
}

/**
 * Reads the connection fields of raw global settings, ignoring fields of the wrong type. Must match
 * the plugin's readGlobalSettings (src/globalSettings.ts): src/piCommon.test.ts runs the same cases against both.
 * @param {object} raw Settings as stored by Stream Deck.
 * @returns {{serverUrl: string, apiKey: string, loginServerUrl?: string, keyRevision?: number}} The trimmed Server URL
 *   and the API key, each empty if unset, and `loginServerUrl` when the key came from a login.
 */
function readGlobalSettings(raw) {
	const settings = {
		serverUrl: typeof raw.serverUrl === "string" ? raw.serverUrl.trim() : "",
		apiKey: typeof raw.apiKey === "string" ? raw.apiKey : "",
	};
	if (typeof raw.loginServerUrl === "string" && raw.loginServerUrl) settings.loginServerUrl = raw.loginServerUrl;
	if (typeof raw.keyRevision === "number") settings.keyRevision = raw.keyRevision;
	return settings;
}

/**
 * Asks the plugin to save the form's connection fields as the plugin-wide settings. The page never
 * writes them itself, so an out-of-date copy can't be stored. An empty key field keeps a login key, which the field
 * never shows; typing a key replaces it. Nothing is sent for an unedited form: this page's copy
 * may not have caught up with a key the plugin has just saved. Nor before the settings are read,
 * when an edit is left in the form to be saved afterwards.
 * @returns {{serverUrl: string, apiKey: string, loginServerUrl?: string, keyRevision?: number}} The saved settings.
 */
function saveGlobal() {
	if (!settingsRead) return globals;
	const serverUrl = document.getElementById("serverUrl").value.trim();
	const apiKey = document.getElementById("apiKey").value.trim();
	const { loginServerUrl, keyRevision } = globals;
	const next = !apiKey && loginServerUrl ? { serverUrl, apiKey: globals.apiKey, loginServerUrl } : { serverUrl, apiKey };
	// Sent back as read, so the plugin can tell that this copy is out of date.
	if (keyRevision !== undefined) next.keyRevision = keyRevision;
	const rekeyed = next.apiKey !== globals.apiKey;
	const edited = rekeyed || next.serverUrl !== globals.serverUrl;
	globals = next;
	if (edited) sendToPlugin({ event: "saveConnection", serverUrl, apiKey: next.apiKey, keyRevision, copy: copyId });
	// The plugin counts each key change once, so a second edit before its reply isn't out of date.
	if (rekeyed) globals.keyRevision = (keyRevision || 0) + 1;
	updateUrlWarning();
	return globals;
}

/** Warns when the Server URL would send the API key over plain HTTP to a non-local host. */
function updateUrlWarning() {
	const el = document.getElementById("urlWarning");
	if (!el) return;
	const insecure = isPlainHttpToRemote(globals.serverUrl);
	el.textContent = insecure ? "Plain HTTP sends your API key unencrypted. Use https:// if the bot has it." : "";
}

/**
 * Whether a Server URL sends the API key over plain HTTP to another machine. A URL that doesn't
 * parse doesn't count: the plugin rejects it and never sends the key.
 * @param {string} url The Server URL as typed.
 * @returns {boolean} True for a parseable http:// URL whose host isn't this machine.
 */
function isPlainHttpToRemote(url) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	return parsed.protocol === "http:" && !isLoopbackUrl(url);
}

/**
 * Whether a URL's host is this machine. Matches the plugin's isLoopbackHost (src/serverUrl.ts), which
 * src/piCommon.test.ts checks with a shared case table:
 * localhost, [::1] and all of 127.x.x.x. The host is parsed, so user-info such as
 * http://127.0.0.1:x@remote.example can't pass for loopback; an unparseable URL isn't loopback.
 * @param {string} url The Server URL.
 * @returns {boolean} True for a URL whose host is this machine.
 */
function isLoopbackUrl(url) {
	let host;
	try {
		host = new URL(url).hostname;
	} catch {
		return false;
	}
	return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Sends an event for this property inspector to Stream Deck; does nothing until the socket is open.
 * @param {string} event The Stream Deck event name.
 * @param {object} payload The event's payload.
 */
function send(event, payload) {
	if (!ws || ws.readyState !== WebSocket.OPEN) return;
	ws.send(JSON.stringify({ event, context, payload }));
}

/**
 * Saves this button's own settings.
 * @param {object} settings The button's complete settings (they replace what's stored).
 */
function setButtonSettings(settings) {
	send("setSettings", settings);
}

/**
 * Sends a message to the plugin (it arrives as the action's onSendToPlugin).
 * @param {object} payload The message.
 */
function sendToPlugin(payload) {
	send("sendToPlugin", payload);
}

/**
 * Selects a button's saved value in a dropdown. If the list has loaded but no longer has it
 * (e.g. a command renamed or deleted on the bot), adds it as "<label> (not found)" instead of
 * silently showing the placeholder, so it's clear why the key now shows an alert.
 * @param {HTMLSelectElement} select The dropdown.
 * @param {string} value The saved value; nothing happens when it's empty.
 * @param {string} label Text for the "(not found)" option.
 * @param {boolean} listLoaded Whether the plugin's list has been loaded into the dropdown yet.
 */
function selectSaved(select, value, label, listLoaded) {
	if (!value) return;
	const present = [...select.options].some((opt) => opt.value === value);
	if (!present && listLoaded) {
		const opt = document.createElement("option");
		opt.value = value;
		opt.textContent = `${label} (not found)`;
		select.appendChild(opt);
	}
	select.value = value;
}

/**
 * Shows a status line under the form; a success message clears itself after 3 seconds.
 * @param {string} msg The text to show.
 * @param {boolean} isOk Whether it's a success message (styled green) rather than an error or progress.
 */
function setStatus(msg, isOk = false) {
	const el = document.getElementById("status");
	// Leave Voice's page has no list, so no status line.
	if (!el) return;
	// A newer message replaces the old one, so the old one's timer mustn't clear it early.
	if (statusTimer !== null) clearTimeout(statusTimer);
	statusTimer = null;
	el.textContent = msg;
	el.className = isOk ? "ok" : "";
	if (isOk) {
		statusTimer = setTimeout(() => {
			el.textContent = "";
			el.className = "";
			statusTimer = null;
		}, 3000);
	}
}

/** Saves an edited connection field and asks whether it's logged in. */
function saveAndCheckLogin() {
	saveGlobal();
	sendAuthRequest("getAuthState");
}

document.getElementById("serverUrl").addEventListener("change", saveAndCheckLogin);
document.getElementById("apiKey").addEventListener("change", saveAndCheckLogin);
