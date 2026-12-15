import { describe, expect, it } from "vitest";
import {
	clearLastJoinedGuildIdIfUnchanged,
	getGuildStateGeneration,
	getLastJoinedGuildId,
	setLastJoinedGuildId,
} from "./voiceState";

describe("voiceState", () => {
	it("starts unknown, remembers the last joined guild, and can be cleared", () => {
		expect(getLastJoinedGuildId()).toBeNull();

		setLastJoinedGuildId("g1");
		expect(getLastJoinedGuildId()).toBe("g1");

		setLastJoinedGuildId("g2");
		expect(getLastJoinedGuildId()).toBe("g2");

		setLastJoinedGuildId(null);
		expect(getLastJoinedGuildId()).toBeNull();
	});

	it("clears conditionally only when nothing was set since the generation was read", () => {
		setLastJoinedGuildId("g1");
		const seen = getGuildStateGeneration();
		clearLastJoinedGuildIdIfUnchanged(seen);
		expect(getLastJoinedGuildId()).toBeNull();

		setLastJoinedGuildId("g2");
		const stale = getGuildStateGeneration();
		setLastJoinedGuildId("g2"); // a newer Join to the same guild
		clearLastJoinedGuildIdIfUnchanged(stale);
		expect(getLastJoinedGuildId()).toBe("g2");
	});
});
