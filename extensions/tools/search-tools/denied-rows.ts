/**
 * The rows of a `grep` or `find` result that come from files a `Read` deny
 * rule names (pure). A search of a folder runs, since refusing it would close
 * the whole project to a model that searches with these tools, but the rows
 * of a denied file are left out and counted. Ask rules leave rows alone: the
 * user is asked when the file itself is read or searched.
 */

/** grep's `path:N: text` and `path-N- text`: every place the path may end, since a path or a text may hold the separator too. */
const SEPARATOR = /:\d+: |-\d+- /g;

export function withoutDeniedRows(tool: "grep" | "find", text: string, denied: (path: string) => boolean): { text: string; hidden: number } {
	const verdicts = new Map<string, boolean>();
	const isDenied = (path: string) => {
		let verdict = verdicts.get(path);
		if (verdict === undefined) verdicts.set(path, (verdict = path !== "" && denied(path)));
		return verdict;
	};
	const rows = text.split("\n");
	const kept = rows.filter((row) => !(tool === "find" ? isDenied(row) : [...row.matchAll(SEPARATOR)].some((match) => isDenied(row.slice(0, match.index)))));
	const hidden = rows.length - kept.length;
	return hidden === 0 ? { text, hidden } : { text: `${kept.join("\n").trim()}\n\n[${hidden} ${hidden === 1 ? "line" : "lines"} left out: a permission rule denies reading the file.]`.trim(), hidden };
}
