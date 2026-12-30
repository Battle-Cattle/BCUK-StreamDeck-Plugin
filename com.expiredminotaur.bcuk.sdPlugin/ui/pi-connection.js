// The connection section at the top of every BCUK property inspector: the Server URL, the Log in /
// Log out button with who is logged in, and the pasted-key field. Load it before pi-common.js,
// which reads and saves the fields.
/* global saveGlobal, sendAuthRequest */

// Whether the button logs out (a key from Log in is in use) or logs in.
let loggedIn = false;

document.getElementById("connection").innerHTML = `
<div class="row">
	<label for="serverUrl">Server URL</label>
	<input type="text" id="serverUrl" placeholder="https://bot.example.com" autocomplete="off" spellcheck="false" />
</div>
<div id="urlWarning"></div>
<div class="row">
	<label></label>
	<button id="authBtn">Log in</button>
</div>
<div id="authStatus"></div>
<details id="apiKeySection">
	<summary>Use an API key instead</summary>
	<div class="row">
		<label for="apiKey">API Key</label>
		<input type="password" id="apiKey" placeholder="64-char hex key" autocomplete="off" spellcheck="false" />
	</div>
</details>`;

/**
 * The status line's text for a login state.
 * @param {{status: string, name?: string, message?: string}} state The plugin's authState message.
 * @returns {string} Who is logged in or what is happening, followed by any problem.
 */
function authText(state) {
	const texts = {
		loggingIn: "Waiting for you to allow access in your browser… Press Log in to start again.",
		loggedIn: state.name ? `Logged in as ${state.name}` : "Logged in",
		apiKey: state.name ? `Using ${state.name}'s API key` : "Using an API key",
	};
	return [texts[state.status], state.message].filter(Boolean).join(". ");
}

/**
 * Shows the plugin's login state on the button and status line (pi-common.js calls this).
 * @param {{status: string, name?: string, message?: string}} state The plugin's authState message.
 */
function showAuthState(state) {
	loggedIn = state.status === "loggedIn";
	document.getElementById("authBtn").textContent = loggedIn ? "Log out" : "Log in";
	const status = document.getElementById("authStatus");
	status.textContent = authText(state);
	status.className = state.message ? "problem" : "";
	if (state.status === "apiKey") document.getElementById("apiKeySection").open = true;
}

// Off until pi-common.js has read the settings: before that there is no saved Server URL to use.
document.getElementById("authBtn").disabled = true;

document.getElementById("authBtn").addEventListener("click", () => {
	// Save first, so the plugin logs in to the Server URL shown.
	saveGlobal();
	sendAuthRequest(loggedIn ? "logOut" : "logIn");
});
