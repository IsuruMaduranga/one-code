/**
 * The rows of a `grep` or `find` result that come from files a `Read` deny
 * rule names (pure). A search of a folder runs, since refusing it would close
 * the whole project to a model that searches with these tools, but the rows
 * of a denied file are left out and counted. Ask rules leave rows alone: the
 * user is asked when the file itself is read or searched.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseRules, patternsNamingUnder } from "../../lib/rules/matcher.ts";

/** Whether one of the `deny` rules refuses reading a file, by its path under the searched `folder`; undefined when none names a path. */
export function deniedRead(deny: string[], folder: string, cwd: string): ((path: string) => boolean) | undefined {
	const patterns = parseRules(deny).flatMap((rule) => (rule.tool === "read" && rule.pattern ? [rule.pattern] : []));
	if (patterns.length === 0) return undefined;
	const naming = patternsNamingUnder(patterns, folder, cwd);
	// The name must exist: matched text may read like another row (`a.ts:1: see b.pem:2: x`).
	return (path) => naming(path).length > 0 && existsSync(join(folder, path));
}

/** grep's `path:N: text` and `path-N- text`: every place the path may end, since a path or a text may hold the separator too. */
const SEPARATOR = /:\d+: |-\d+- /g;

export function withoutDeniedRows(tool: "grep" | "find", text: string, denied: (path: string) => boolean): string {
	const verdicts = new Map<string, boolean>();
	const isDenied = (path: string) => {
		let verdict = verdicts.get(path);
		if (verdict === undefined) verdicts.set(path, (verdict = path !== "" && denied(path)));
		return verdict;
	};
	const rows = text.split("\n");
	const kept = rows.filter((row) => !(tool === "find" ? isDenied(row) : [...row.matchAll(SEPARATOR)].some((match) => isDenied(row.slice(0, match.index)))));
	const hidden = rows.length - kept.length;
	return hidden === 0 ? text : `${kept.join("\n").trim()}\n\n[${hidden} ${hidden === 1 ? "line" : "lines"} left out: a permission rule denies reading the file.]`.trim();
}
