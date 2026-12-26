/**
 * Lines whose words, options or paths the pre-gate once read differently from
 * the shell and the programs that run them. Each was run for real first: every
 * one executed, wrote or read something the gate had called safe, or ran `rm`
 * past a `Bash(rm:*)` deny rule.
 */
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { bashMatchForms, findBashAllowRule, matchesBashPattern, parseRules } from "../../extensions/lib/rules/matcher.ts";
import { bashParserReady } from "../../extensions/lib/shell/bash-parser.ts";
import { analyzeShellCommand, parseCommand } from "../../extensions/lib/shell/shell-analysis.ts";

let cwd = "";
beforeAll(async () => {
	await bashParserReady();
	const root = realpathSync(mkdtempSync(join(tmpdir(), "shell-regressions-")));
	cwd = join(root, "proj");
	mkdirSync(cwd);
	mkdirSync(join(root, "outside", "sub"), { recursive: true });
	writeFileSync(join(root, "outside", "secret.txt"), "x");
	writeFileSync(join(cwd, "a.txt"), "x");
	symlinkSync(join(root, "outside", "sub"), join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");
});

const verdict = (command: string) => analyzeShellCommand({ command, cwd, home: "/home/u" }).verdict;
const denied = (command: string) => bashMatchForms(command).some((form) => matchesBashPattern("rm:*", form));

describe("words the grammar splits where bash does not", () => {
	it("sees a command that starts with a backslash after a line end", () => {
		for (const command of ["ls\n\\rm -rf x", "git status\n\n\\rm x", "ls # note\n\\rm x", 'git commit -m "fix "\n\\rm x', "ls\n\\\nrm x"]) {
			expect(verdict(command), command).toBe("escalate");
			expect(denied(command), command).toBe(true);
		}
	});

	it("does not take a # inside a word for a comment", () => {
		for (const command of ["echo a \\ # ; rm x", "echo a\v# ; rm x", "echo a\f# ; rm x", "echo a\r# ; rm x", "\v# ; rm x", "\u00a0# ; rm x"]) {
			expect(verdict(command), JSON.stringify(command)).toBe("escalate");
			expect(denied(command), JSON.stringify(command)).toBe(true);
		}
	});

	it("does not split a redirect target or a word after an escaped blank", () => {
		expect(verdict("echo x >&1'/../../y z'")).toBe("escalate");
		expect(parseCommand("cat a\\ \\\nb").parseFailed).toBe(true);
	});

	it("still proves ordinary lines", () => {
		for (const command of ["ls\nls a.txt", "ls # note\nls", "ls &&\n\\cat a.txt", "ls \\\n  -la", "cat - <<'EOF'\nhi\nEOF", "\n  ls a.txt\n", "ls >/dev/null 2>&1", "cat <<-EOF\n\thi # there\n\tEOF"]) {
			expect(verdict(command), command).toBe("safe");
		}
	});

	it("keeps an ordinary commit through a heredoc parseable", () => {
		expect(parseCommand("git commit -F - <<'EOF'\nTitle\n\n\\rm in a body # x\nEOF").parseFailed).toBe(false);
	});
});

describe("heredocs", () => {
	it("reads the words after a heredoc delimiter as arguments", () => {
		expect(parseCommand("cat <<EOF ../x -n\nEOF").segments[0].tokens.map((token) => token.value)).toEqual(["cat", "../x", "-n"]);
		for (const command of ["cat <<EOF /etc/hosts\nEOF", "git diff <<EOF --output=f\nEOF", "sort <<EOF -o f\nEOF"]) expect(verdict(command), command).toBe("escalate");
		expect(denied("rm <<EOF -rf x\nEOF")).toBe(true);
	});

	it("sees every expansion bash runs in a heredoc body", () => {
		for (const body of ["  $(rm x)", "a\n\t$(rm x) b", "  $(echo \")\"; rm x)", "  ${a:-$(rm x)}", "  $[$(rm x)]", "  $((1+$(rm x)))"]) {
			const command = `cat <<A\n${body}\nA`;
			expect(verdict(command), command).toBe("escalate");
			expect(denied(command), command).toBe(true);
		}
		for (const body of ["  $TOKEN", "a\n  ${TOKEN}"]) expect(verdict(`cat <<A\n${body}\nA`), body).toBe("escalate");
		for (const body of ["  $(cat a.txt)", "  costs 5$ (each)"]) expect(verdict(`cat <<A\n${body}\nA`), body).toBe("safe");
		expect(verdict("cat <<'A'\n  $(rm x)\nA")).toBe("safe");
	});

	it("ends a heredoc only on the line bash ends it", () => {
		for (const command of ["cat <<A;ls\nx\nA\nrm x\necho $(date) y", 'cat <<A\n A\necho "\nA\nrm x #"', "cat <<-A\n\tx\n  A\nrm x\n\tA", 'echo a <<"A"\n\\\nA\n\\\n\nrm x\nA\n']) {
			expect(parseCommand(command).parseFailed, command).toBe(true);
			expect(denied(command), command).toBe(true);
		}
		for (const command of ["cat <<'A B'\nx\nA B\nls", "cat <<-A\n\tx\n\tA\nls", "cat <<A | cat\n$(date) x\nA", "cat << A && ls\nx\nA\n"]) expect(verdict(command), command).toBe("safe");
	});
});

describe("words the walker lost or misspelled", () => {
	it("keeps an option that ends in a digit before a redirect", () => {
		expect(parseCommand("rm -rf2>f x").segments[0].tokens.map((token) => token.value)).toEqual(["rm", "-rf2", "x"]);
		for (const command of ["git diff --output=f2>/dev/null", "tree -oo2>/dev/null"]) expect(verdict(command), command).toBe("escalate");
		for (const command of ["ls -1>/dev/null", "ls 2>/dev/null", "ls a.txt 2>&1"]) expect(verdict(command), command).toBe("safe");
	});

	it("drops an empty backtick pair, as bash does", () => {
		expect(verdict("cat ..``/x")).toBe("escalate");
		expect(denied("r``m x")).toBe(true);
	});

	it("keeps the word that touches a closed descriptor", () => {
		expect(verdict("cat a.txt 2>&-/etc/passwd")).toBe("escalate");
		expect(verdict("cat a.txt 2>&-")).toBe("safe");
	});

	it("keeps blank text inside double quotes", () => {
		const words = (command: string) => parseCommand(command).segments[0].tokens.map((token) => token.value);
		expect(words('echo " " "$x  " "\t$x"')).toEqual(["echo", " ", "$x  ", "\t$x"]);
	});

	it("treats a >& target bash 3.2 expands again as unknown", () => {
		for (const command of ["echo x >&'$(rm x)'", 'echo x >&\\"/tmp/x', "echo x >&'~/x'"]) expect(verdict(command), command).toBe("escalate");
		expect(verdict("echo x >&out.txt")).toBe("safe");
	});
});

describe("deny forms", () => {
	it("see past NAME+=value and NAME[i]=value, eval -- and ${ cmd; }", () => {
		for (const command of ["A+=b rm x", "A[1]=b rm x", "env A+=b rm x", 'eval -- "rm x"', "echo ${ rm x; }"]) expect(denied(command), command).toBe(true);
		expect(verdict("LANG+=/x ls")).toBe("escalate");
		expect(verdict("LANG=C ls")).toBe("safe");
	});
});

describe("options that do not take the next word", () => {
	it("sees the option after one whose value is only ever attached", () => {
		for (const command of ["git diff -U --output=f", "git diff --unified --output=f", "git log --min-parents --output=f", "git log --max-parents --output=f", "git show --format --output=f"]) {
			expect(verdict(command), command).toBe("escalate");
		}
	});

	it("read-checks the file after BSD grep's --context", () => {
		expect(verdict("grep --context root /etc/passwd")).toBe("escalate");
		expect(verdict("grep --context=3 root a.txt")).toBe("safe");
	});

	it("reads every letter of a tree cluster", () => {
		for (const command of ["tree -Lo 1 out.txt", "tree -Po x out.txt"]) expect(verdict(command), command).toBe("escalate");
		for (const command of ["tree -L2", "tree -aL 2 .", "tree -L 2 -I node_modules"]) expect(verdict(command), command).toBe("safe");
	});
});

describe("a .. after a linked directory", () => {
	it("climbs from where the link points", () => {
		for (const command of ["cat link/../secret.txt", "echo x > link/../w.txt", "head -1 ./link/../secret.txt"]) expect(verdict(command), command).toBe("escalate");
		const removal = analyzeShellCommand({ command: "rm link/../secret.txt", cwd, home: "/home/u" });
		expect(removal.containedNonNetwork).toBe(false);
		expect(removal.writes[0].outsideCwd).toBe(true);
		for (const command of ["cat ./sub/../a.txt", "cat ../proj/a.txt"]) expect(verdict(command), command).toBe("safe");
	});
});

describe("a literal heredoc body that starts with a backslash", () => {
	it("is data, and still the input of a shell", () => {
		for (const command of ["cat <<'EOF'\n\\documentclass{article}\nx\nEOF", "cat <<'EOF'\n\\section{One two}\\nrm x\nEOF\nls", "cat <<-'EOF'\n\t\\x\n\tEOF"]) {
			expect(verdict(command), command).toBe("safe");
			expect(denied(command), command).toBe(false);
		}
		for (const command of ["bash <<'EOF'\n\\rm x\nEOF", "cat <<'EOF'\n\\x\nEOF\nrm x\nEOF", "cat <<'EOF' 'a\nb'\n\\x\nEOF\nrm x", "cat <<EOF\n\\x $(rm x)\nEOF"]) {
			expect(verdict(command), command).toBe("escalate");
			expect(denied(command), command).toBe(true);
		}
	});
});

describe("a wildcard rule", () => {
	it("spans the lines of an argument", () => {
		const covers = (pattern: string, command: string) => bashMatchForms(command).some((form) => matchesBashPattern(pattern, form));
		expect(covers("git commit *", 'git commit -m "Fix\n\nbody"')).toBe(true);
		expect(covers("* --force*", 'git push -o "a\nb" --force')).toBe(true);
	});

	it("does not allow a command behind a # that bash keeps in a word", () => {
		expect(findBashAllowRule(parseRules(["Bash(ls:*)"]), "\u00a0# ; touch pwned\nls")).toBeUndefined();
	});
});

describe("a copied directory that holds a link", () => {
	it("is not contained where cp -r follows the link", () => {
		mkdirSync(join(cwd, "tree"));
		const contained = (command: string) => analyzeShellCommand({ command, cwd, home: "/home/u" }).containedNonNetwork;
		expect(contained("cp -r tree copy")).toBe(true);
		symlinkSync(join(cwd, "link"), join(cwd, "tree", "inner"), process.platform === "win32" ? "junction" : "dir");
		for (const command of ["cp -r tree copy", "cp -pr tree copy"]) expect(contained(command), command).toBe(process.platform !== "darwin");
		expect(contained("cp -R tree copy")).toBe(true);
		expect(contained("cp -r t* copy")).toBe(process.platform !== "darwin");
	});
});
