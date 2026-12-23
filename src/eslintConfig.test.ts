import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

/**
 * Lints `code` as if it were src/json.ts and returns the ids of the import restrictions it breaks.
 */
async function restrictionsBroken(code: string): Promise<(string | null)[]> {
	const [result] = await new ESLint().lintText(code, { filePath: "src/json.ts" });
	return (result?.messages ?? []).map((m) => m.ruleId).filter((id) => id?.startsWith("no-restricted-"));
}

describe("eslint.config.js", () => {
	it("rejects a type imported from @elgato/utils, in either form", { timeout: 60_000 }, async () => {
		expect(await restrictionsBroken('import type { JsonValue } from "@elgato/utils";\nexport type X = JsonValue;\n'))
			.toEqual(["no-restricted-imports"]);
		expect(await restrictionsBroken('export type X = import("@elgato/utils").JsonValue;\n'))
			.toEqual(["no-restricted-syntax"]);
	});
});
