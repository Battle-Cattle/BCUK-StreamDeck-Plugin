import { describe, expect, it, vi } from "vitest";
import { streamDeckModuleMock } from "./test-utils/streamdeckMock";

vi.mock("@elgato/streamdeck", () => streamDeckModuleMock());

import { abandonAttempt, endAttempt, loginPending, startAttempt } from "./authState";

describe("login attempts", () => {
	it("abandons the earlier attempt when a new one starts", () => {
		const first = startAttempt();
		const second = startAttempt();

		expect(first.signal.aborted).toBe(true);
		expect(second.signal.aborted).toBe(false);
		abandonAttempt();
		expect(second.signal.aborted).toBe(true);
		expect(loginPending()).toBe(false);
	});

	it("keeps a newer attempt pending when an older one ends", () => {
		const first = startAttempt();
		const second = startAttempt();

		endAttempt(first);
		expect(loginPending()).toBe(true);
		endAttempt(second);
		expect(loginPending()).toBe(false);
	});
});
