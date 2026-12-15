// The guild the bot was last told to join from this Stream Deck, so Leave Voice can name it
// explicitly instead of relying on the bot finding the key owner in voice (which fails once the
// owner has already left). In memory only: after a plugin restart Leave falls back to presence.
let lastJoinedGuildId: string | null = null;
// Bumped on every set, so a slow Leave can tell whether a newer Join (even to the same guild) landed.
let generation = 0;

/**
 * Records the guild a successful Join Voice targeted, or clears it with null.
 * @param guildId The joined guild's id, or null when it's unknown or the bot has left.
 */
export function setLastJoinedGuildId(guildId: string | null): void {
	lastJoinedGuildId = guildId;
	generation += 1;
}

/**
 * The guild of the last successful Join Voice, if known.
 * @returns The guild id, or null if none has been recorded since startup or the last Leave Voice.
 */
export function getLastJoinedGuildId(): string | null {
	return lastJoinedGuildId;
}

/**
 * The current version of the remembered guild; changes on every set.
 * @returns A number to pass to `clearLastJoinedGuildIdIfUnchanged` later.
 */
export function getGuildStateGeneration(): number {
	return generation;
}

/**
 * Clears the remembered guild only if nothing has set it since `seenGeneration` was read, so a
 * slow Leave can't erase a guild a newer Join recorded.
 * @param seenGeneration The value `getGuildStateGeneration` returned before the request started.
 */
export function clearLastJoinedGuildIdIfUnchanged(seenGeneration: number): void {
	if (generation === seenGeneration) {
		setLastJoinedGuildId(null);
	}
}
