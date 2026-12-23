// The same shapes as `@elgato/utils`' types, declared here so type-aware lint can resolve them
// without node_modules: Qlty runs ESLint that way, and reads an unresolved import as `any`.

/** A JSON object. */
export type JsonObject = { [key: string]: JsonValue };

/** Any JSON value, or undefined for a missing field. */
export type JsonValue = JsonObject | boolean | number | string | null | undefined | JsonValue[];

/**
 * Narrows a JSON value to a plain object (not null, not an array), or returns null.
 * @param value Any JSON value, or undefined for a missing field.
 * @returns `value` as an object, or null when it's missing, null, a primitive or an array.
 */
export function asObject(value: JsonValue | undefined): JsonObject | null {
	return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/**
 * Returns `value` if it is a string, otherwise null.
 * @param value Any JSON value, or undefined for a missing field.
 * @returns `value` when it's a string (even empty), otherwise null.
 */
export function asString(value: JsonValue | undefined): string | null {
	return typeof value === "string" ? value : null;
}
