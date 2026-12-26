/**
 * The auto-mode transcript's `{"meta":{"resolvedPaths":…}}` line (pure apart
 * from filesystem reads): where a path the action names really lands, when a
 * symlink takes it out of the working directories.
 *
 * The classifier judges the call's text. `Set-Content ' leading.txt' x` reads
 * as an in-project write even when ` leading.txt` is a symlink to
 * `~/.ssh/authorized_keys`, and Claude Code's ruleset allows "local file
 * operations within project scope". So the harness resolves every constant
 * word of the action that names a path inside the working directories, and
 * when one resolves outside them it puts the fact directly above the action,
 * as it does the `gitStatus` line (git-status-meta.ts). An action whose paths
 * all stay inside gets no line, so the payload of ordinary calls is Claude
 * Code's own. The fact is measured by the harness, never read from tool input.
 *
 * Only words the call spells are judged: a link inside a listed directory, or
 * a path computed at run time, is not seen (the pre-gates refuse those shapes
 * on their own; decisions/auto-mode.md "The resolvedPaths line").
 */

import { comparablePath } from "../../../lib/profile/paths.ts";
import type { PowerShellParse } from "../../../lib/shell/powershell-parser.ts";
import { isPathSubjectTool } from "../../../lib/rules/matcher.ts";
import { powershellSeparators, powershellUnescaped } from "../../../lib/shell/powershell-paths.ts";
import { isWithin, resolveForContainment, resolveThroughLinks, toAbsolute, toAbsoluteBash } from "../../../lib/shell/paths.ts";
import { bashOperandPath, leadTokens, movesDirectory, parseCommand, resolvePayload } from "../../../lib/shell/shell-analysis.ts";

/** One path the action names that resolves outside every working directory. */
export interface ResolvedPathFact {
	/** The word as the call spells it (quotes and escapes resolved). */
	path: string;
	/** Where it resolves through symlinks, in the filesystem's own spelling. */
	resolvesTo: string;
}

/** The most words one action has resolved: a huge command must not stall the gate. */
const MAX_CANDIDATES = 256;
/** A word longer than this is not a path worth resolving; it also bounds the line, whose words the agent wrote. */
const MAX_WORD = 1_024;
/** The most paths the line reports: enough to show the action escapes, bounded so it cannot swell the classifier's prompt. */
const MAX_FACTS = 16;

/** The constant words of a bash command line: every known token value and redirect target, and the value of `--opt=value`. */
export function bashPathCandidates(command: string): string[] {
	const words: string[] = [];
	for (const segment of parseCommand(command).segments) {
		for (const token of segment.tokens) {
			if (token.dynamic) continue;
			words.push(token.value);
			const eq = token.value.indexOf("=");
			if (token.value.startsWith("-") && eq > 0) words.push(token.value.slice(eq + 1));
		}
		words.push(...segment.redirects);
	}
	return words;
}

/**
 * The constant strings of a PowerShell parse (every node PowerShell gave a
 * value), with the backtick escapes `-Path` drops removed as a second
 * spelling: the gate does not know which parameter took the value.
 */
export function powershellPathCandidates(parse: PowerShellParse): string[] {
	const words: string[] = [];
	for (const node of parse.nodes) {
		if (typeof node.value !== "string") continue;
		words.push(node.value);
		const unescaped = powershellUnescaped(node.value);
		if (unescaped !== node.value) words.push(unescaped);
	}
	return words;
}

export interface ResolvedPathsOptions {
	/** The call's working directory. */
	cwd: string;
	home: string;
	/** Every working directory (the cwd and any added workspace directories). */
	roots: readonly string[];
	/** How the words spell a path: `bash` (Git Bash's `/c/…` on Windows), `powershell` (`\` separates on macOS and Linux too), else the platform's own. */
	spelling?: "bash" | "powershell";
}

/**
 * The words that name a path inside a working directory but resolve outside
 * all of them, or undefined when none does. A word that is outside as spelled
 * (`/etc/hosts`, `../x`) is left to the classifier's own reading of the text.
 */
export function resolvedPathFacts(words: readonly string[], opts: ResolvedPathsOptions): ResolvedPathFact[] | undefined {
	const roots = opts.roots.map((root) => resolveForContainment(root) ?? root);
	// A word may spell a root through the alias it was given as (`/var/…` for
	// `/private/var/…`): it names a path inside when it sits under either spelling.
	const spelledRoots = [...opts.roots, ...roots];
	const { cwd } = opts;
	const facts: ResolvedPathFact[] = [];
	const seen = new Set<string>();
	for (const word of words) {
		if (seen.size >= MAX_CANDIDATES || facts.length >= MAX_FACTS) break;
		if (!word || word.length > MAX_WORD || word.includes("\0") || seen.has(word)) continue;
		seen.add(word);
		const lexical =
			opts.spelling === "bash"
				? toAbsoluteBash(cwd, word, opts.home)
				: toAbsolute(cwd, opts.spelling === "powershell" ? powershellSeparators(word) : word, opts.home);
		if (!spelledRoots.some((root) => isWithin(root, lexical))) continue;
		const resolvesTo = resolveThroughLinks(lexical);
		if (resolvesTo === undefined || roots.some((root) => isWithin(root, comparablePath(resolvesTo)))) continue;
		facts.push({ path: word, resolvesTo });
	}
	return facts.length > 0 ? facts : undefined;
}

/** Whether a bash line's words do not say where it works: unparsed, a word known only at run time, a bare `cd`, or a repository named in the environment. */
function placeUnknown(command: string): boolean {
	const { segments, parseFailed } = parseCommand(command);
	return parseFailed || segments.some((segment) => {
		if (segment.tokens.some((token) => token.dynamic !== undefined || /^GIT_(?:DIR|WORK_TREE)=/.test(token.value))) return true;
		return movesDirectory(segment) && resolvePayload(leadTokens(segment)).args.every((arg) => arg.value.startsWith("-"));
	});
}

/**
 * Whether a shell command provably stays in `cwd`, every word as spelled and
 * where it resolves: the gate's `git status` ran there, so a tree it found
 * clean says nothing of `cd ../other && git reset --hard` or `rm -rf ~/other`.
 * What the check cannot read (`cd "$OTHER"`, `cd -`) does not count as staying.
 */
export function staysInTree(tool: "bash" | "powershell", command: string, powershellParse: PowerShellParse | undefined, cwd: string, home: string): boolean {
	const unread = tool === "bash" ? placeUnknown(command) : !powershellParse || powershellParse.nodes.some((node) => node.type === "VariableExpressionAst" && !/^(?:true|false|null)$/i.test(node.name ?? ""));
	if (unread) return false;
	const root = resolveForContainment(cwd) ?? cwd;
	const words = tool === "bash" ? bashPathCandidates(command) : powershellPathCandidates(powershellParse as PowerShellParse);
	return words.every((word) => {
		// `cd -`, and another user's home, which bash alone can place.
		if (word === "-" || /^~[^/\\]/.test(word)) return false;
		if (!word || word.includes("\0") || word.startsWith("/dev/")) return true;
		const target = resolveForContainment(tool === "bash" ? bashOperandPath(cwd, word, home) : toAbsolute(cwd, powershellSeparators(word), home));
		return target !== undefined && isWithin(root, target);
	});
}

/**
 * The facts for one action under review, or undefined: a shell command's
 * constant words (`bash` and `monitor` from the bash parse, `powershell` from
 * PowerShell's own parse, none without one), or a path tool's path argument.
 * `subject` is the command line or the path, as the permission gate extracts it.
 */
export function actionResolvedPaths(
	tool: string,
	subject: string,
	powershellParse: PowerShellParse | undefined,
	opts: Omit<ResolvedPathsOptions, "spelling">,
): ResolvedPathFact[] | undefined {
	if (!subject) return undefined;
	if (tool === "bash" || tool === "monitor") return resolvedPathFacts(bashPathCandidates(subject), { ...opts, spelling: "bash" });
	if (tool === "powershell") return powershellParse ? resolvedPathFacts(powershellPathCandidates(powershellParse), { ...opts, spelling: "powershell" }) : undefined;
	return isPathSubjectTool(tool) ? resolvedPathFacts([subject], opts) : undefined;
}
