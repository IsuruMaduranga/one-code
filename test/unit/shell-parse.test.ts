import { describe, expect, it } from "vitest";
import { parseCommand } from "../../extensions/lib/shell/shell-parse.ts";
import { bashParserUnavailable } from "../../extensions/lib/shell/bash-parser.ts";
import { bashMatchForms, bashSubcommands, findBashAllowRule, parseRules } from "../../extensions/lib/rules/matcher.ts";

const words = (command: string) => parseCommand(command).segments.map((segment) => segment.tokens.map((token) => token.value));

describe("bash grammar", () => {
	it("is loaded by the test setup", () => {
		expect(bashParserUnavailable()).toBeUndefined();
	});
});

describe("parseCommand on tree-sitter-bash", () => {
	it("splits lists, pipelines and substitutions into simple commands, in source order", () => {
		expect(words("a x && b | c; d &")).toEqual([["a", "x"], ["b"], ["c"], ["d"]]);
		expect(words("echo $(rm -f v) `id`")).toEqual([["echo", "$(rm -f v)", "`id`"], ["rm", "-f", "v"], ["id"]]);
		expect(words("(cd a && rm b) | { wc; }")).toEqual([["cd", "a"], ["rm", "b"], ["wc"]]);
	});

	it("marks the commands that may not run when the line reaches them", () => {
		const conditional = (command: string) => parseCommand(command).segments.map((segment) => !!segment.conditional);
		expect(conditional("a && b || c; d")).toEqual([false, true, true, false]);
		expect(conditional("if a; then b; else c; fi; d")).toEqual([true, true, true, false]);
		expect(conditional("case x in y) a;; esac; f() { b; }; while a; do b; done; c")).toEqual([true, true, true, true, false]);
		expect(conditional("a; b")).toEqual([false, false]);
		expect(conditional("echo $(a && b)")).toEqual([false, false, true]);
	});

	it("numbers the direct members of each &&-only list", () => {
		const lists = (command: string) => parseCommand(command).segments.map((segment) => segment.andList);
		const [first, , , fourth] = lists("a && b && c; d && e");
		expect(lists("a && b && c; d && e")).toEqual([first, first, first, fourth, fourth]);
		expect(first).not.toBe(fourth);
		// A list with || in it, or a pipeline member: none. A subshell or substitution numbers its own.
		expect(lists("a && b || c")).toEqual([undefined, undefined, undefined]);
		expect(lists("a | b && c")).toEqual([undefined, undefined, expect.any(Number)]);
		const [outer, inner, innerToo] = lists("a && (b && c)");
		expect(inner).toBe(innerToo);
		expect(outer).not.toBe(inner);
		const [echo, a, b] = lists("echo $(a && b)");
		expect(echo).toBeUndefined();
		expect(a).toBe(b);
	});

	it("gives the words after a redirect target back to the command", () => {
		// The grammar hangs `arg` on the redirect; bash passes it to `cmd`.
		const [segment] = parseCommand("cmd 2>/dev/null arg").segments;
		expect(segment.tokens.map((token) => token.value)).toEqual(["cmd", "arg"]);
		expect(segment.redirects).toEqual(["/dev/null"]);
		expect(words("echo x > out rm -rf /")).toEqual([["echo", "x", "rm", "-rf", "/"]]);
	});

	it("classifies redirects: writes, inputs, and descriptor duplication", () => {
		const [segment] = parseCommand("cmd >a >>b >|c &>d &>>e >&f <g <&h 2>&1 >&- <&3").segments;
		expect(segment.redirects).toEqual(["a", "b", "c", "d", "e", "f"]);
		expect(segment.inputs.map((token) => token.value)).toEqual(["g", "h"]);
		expect(parseCommand("< in.txt sort").segments[0].tokens.map((token) => token.value)).toEqual(["sort"]);
	});

	it("gives a redirect on a compound command a segment of its own", () => {
		const { segments } = parseCommand("{ ls; } > out");
		expect(segments.map((segment) => [segment.tokens.map((token) => token.value), segment.redirects])).toEqual([
			[["ls"], []],
			[[], ["out"]],
		]);
		expect(parseCommand("while read l; do :; done < in.txt").segments.at(-1)?.inputs.map((token) => token.value)).toEqual(["in.txt"]);
	});

	it("removes quoting, applies escapes, and notices unquoted globs only", () => {
		const [segment] = parseCommand(`echo a\\ b "x\\"y" 'q*' r*.ts \\* $'\\x2e\\x2e' "a"'b'c`).segments;
		expect(segment.tokens.map((token) => token.value)).toEqual(["echo", "a b", 'x"y', "q*", "r*.ts", "*", "..", "abc"]);
		expect(segment.tokens.map((token) => !!token.glob)).toEqual([false, false, false, false, true, false, false, false]);
		expect(words("\\rm -rf x")[0][0]).toBe("rm");
	});

	it("reads $\"…\" as locale quoting and a lone $ as a literal", () => {
		expect(parseCommand('cat $"/etc/passwd"').unknownQuoting).toContain("locale quoting");
		expect(parseCommand('cat a$"b"').unknownQuoting).toContain("locale quoting");
		const plain = parseCommand('grep "x$" f x$');
		expect(plain.unknownQuoting).toBeUndefined();
		expect(plain.segments[0].tokens.map((token) => token.value)).toEqual(["grep", "x$", "f", "x$"]);
	});

	it("flags a version-dependent $'…' escape", () => {
		expect(parseCommand("echo $'\\u2e'").unknownQuoting).toContain("bash version");
	});

	it("names the first construct the pre-gate does not model, and still walks inside it", () => {
		expect(parseCommand("for f in *; do rm $f; done").complex).toBe("uses a for loop");
		expect(parseCommand("(ls)").complex).toContain("subshell");
		expect(parseCommand("echo {a,b}").complex).toContain("brace expansion");
		expect(parseCommand("echo x{1..3}").complex).toContain("brace expansion");
		expect(parseCommand("[[ -f x ]] && rm y").complex).toContain("test");
		expect(parseCommand("f() { rm x; }").complex).toContain("function");
		expect(parseCommand("ls -la && git status | wc -l").complex).toBeUndefined();
		expect(words("if true; then rm a; else rm b; fi")).toEqual([["true"], ["rm", "a"], ["rm", "b"]]);
	});

	it("records the enclosing constructs and subshell scopes", () => {
		const { segments } = parseCommand("while true; do sleep 1; done; (cd a); echo $(pwd) | wc");
		expect(segments.map((segment) => segment.enclosing)).toEqual([
			["while_statement"],
			["while_statement", "do_group"],
			["subshell"],
			[],
			["command_substitution"],
			[],
		]);
		const [, , cd, echo, pwd, wc] = segments;
		expect(cd.scopes).toHaveLength(1);
		expect(echo.scopes).toHaveLength(1);
		expect(pwd.scopes).toHaveLength(2);
		expect(wc.scopes).toHaveLength(1);
		expect(new Set([cd.scopes[0], echo.scopes[0], wc.scopes[0]]).size).toBe(3);
	});

	it("marks the commands of a pipeline's last member", () => {
		const { segments } = parseCommand("a | b | { c; d; }; e");
		expect(segments.map((segment) => !!segment.lastInPipeline)).toEqual([false, false, true, true, false]);
		// A subshell or substitution inside the last member is still a subshell.
		expect(parseCommand('a | echo "$(cd x)"').segments.map((segment) => !!segment.lastInPipeline)).toEqual([false, true, false]);
		expect(parseCommand("a | (cd x)").segments.map((segment) => !!segment.lastInPipeline)).toEqual([false, false]);
		// A pipeline inside a substitution or an earlier member cannot move the outer shell.
		expect(parseCommand('echo "$(true | cd x)"').segments.map((segment) => !!segment.lastInPipeline)).toEqual([false, false, false]);
		expect(parseCommand("{ a | cd x; } | b").segments.map((segment) => !!segment.lastInPipeline)).toEqual([false, false, true]);
	});

	it("marks a pipeline's last member in any shell as its tail", () => {
		// Under lastpipe it moves the later commands of its own shell (PR #13 review).
		expect(parseCommand('echo "$(true | cd x; y)"').segments.map((segment) => !!segment.pipelineShell)).toEqual([false, false, true, false]);
		expect(parseCommand("{ a | cd x; } | b").segments.map((segment) => !!segment.pipelineShell)).toEqual([false, true, true]);
		// A subshell or substitution inside the last member starts a shell of its own.
		expect(parseCommand("a | (cd x)").segments.map((segment) => !!segment.pipelineShell)).toEqual([false, false]);
		expect(parseCommand('a | echo "$(cd x)"').segments.map((segment) => !!segment.pipelineShell)).toEqual([false, true, false]);
	});

	it("detects only the background operator", () => {
		expect(parseCommand("a & b").background).toBe(true);
		expect(parseCommand("a && b 2>&1 &>log |& c").background).toBe(false);
	});

	it("fails closed on a syntax error or a construct the grammar lacks", () => {
		for (const command of ['echo "open', "echo $'open", "(ls", "if x; then y", "echo hi <> f"]) {
			expect(parseCommand(command).parseFailed, command).toBe(true);
		}
	});
});

describe("heredocs", () => {
	it("keeps a heredoc body out of the commands, but not the rest of its line", () => {
		const { segments } = parseCommand("cat <<EOF | sh\nrm -rf x\nEOF");
		expect(segments.map((segment) => segment.raw)).toEqual(["cat <<EOF", "sh"]);
		const [cat] = parseCommand("cat <<EOF > out.txt\nbody\nEOF").segments;
		expect(cat.redirects).toEqual(["out.txt"]);
		expect(cat.raw).toBe("cat <<EOF > out.txt");
	});

	it("walks the substitutions of an unquoted body, backticks included", () => {
		// The grammar parses $(…) in the body but leaves backticks as text.
		expect(words("cat <<EOF\nx `rm -rf a` $(rm b)\nEOF")).toEqual([["cat"], ["rm", "-rf", "a"], ["rm", "b"]]);
	});

	it("treats a quoted delimiter's body as data", () => {
		for (const delimiter of ["'EOF'", '"EOF"', "E\\OF"]) {
			expect(words(`cat <<${delimiter}\n\`rm x\` $(rm y)\nEOF`), delimiter).toEqual([["cat"]]);
		}
	});

	it("reads the usual commit-message form as git plus a cat of literal text", () => {
		const { segments, parseFailed } = parseCommand(`git commit -m "$(cat <<'EOF'\nFix \`rm\` handling\nEOF\n)"`);
		expect(parseFailed).toBe(false);
		expect(segments.map((segment) => segment.tokens[0].value)).toEqual(["git", "cat"]);
	});
});

describe("deny forms on the tree", () => {
	it("still meet a command on a line the grammar cannot parse", () => {
		// The heredoc's body comes after `; rm y`, which the grammar rejects.
		expect(parseCommand("cat <<EOF; rm y\nbody\nEOF").parseFailed).toBe(true);
		expect(bashMatchForms("cat <<EOF; rm y\nbody\nEOF")).toContain("rm y");
		expect(bashMatchForms("ls <> f; rm -f x")).toContain("rm -f x");
	});

	it("see the script a heredoc or here-string feeds a shell, and only a shell (PR #12 review)", () => {
		for (const command of ["sh <<'EOF'\nrm -rf x\nEOF", "cat <<EOF | sh\nrm -rf x\nEOF", "bash <<< 'rm -rf x'", "env bash -s <<'EOF'\nrm -rf x\nEOF"]) {
			expect(bashMatchForms(command), command).toContain("rm -rf x");
		}
		expect(bashMatchForms("git commit -F - <<'EOF'\nrm -rf x\nEOF")).not.toContain("rm -rf x");
		expect(bashMatchForms("echo 'rm -rf x'")).not.toContain("rm -rf x");
	});

	it("see what a -c script or a pipe from echo feeds a shell (PR #12 review)", () => {
		for (const command of [`sh -c 'eval "$(cat)"' <<< 'rm -rf x'`, "sh -c 'ls' <<'EOF'\nrm -rf x\nEOF", "echo 'rm -rf x' | sh", "printf 'rm -rf x' | bash", "echo -n rm -rf x | sh"]) {
			expect(bashMatchForms(command), command).toContain("rm -rf x");
		}
	});

	it("fail closed on a heredoc backtick the grammar cannot parse (PR #12 review)", () => {
		expect(parseCommand("cat <<EOF\nx `echo hi <> f`\nEOF").parseFailed).toBe(true);
		const allow = parseRules(["Bash(cat:*)", "Bash(echo:*)"]);
		expect(findBashAllowRule(allow, "cat <<EOF\nx `echo hi <> f`\nEOF")).toBeUndefined();
	});

	it("see the command a time group runs", () => {
		expect(bashMatchForms("time { rm -f v; }")).toContain("rm -f v");
	});

	it("leave allow rules to lines without unmodelled constructs", () => {
		expect(bashSubcommands("npm test && git status")).toEqual(["npm test", "git status"]);
		expect(bashSubcommands("(npm test)")).toBeUndefined();
		expect(bashSubcommands("for x in a; do npm test; done")).toBeUndefined();
	});
});

// bash deletes a backslash-newline before it splits words; a line where that
// joins two words must be read as bash reads it and never proved safe.
describe("a backslash before a line end that changes the words", () => {
	it("reads a substitution the continuation hides inside double quotes", () => {
		const parsed = parseCommand('echo "$\\\n(touch pwned; cat ../secret.txt > leaked.txt)"');
		expect(parsed.parseFailed).toBe(true);
		expect(parsed.segments.map((segment) => segment.tokens[0]?.value)).toEqual(expect.arrayContaining(["touch", "cat"]));
	});

	it("joins the two halves of a word", () => {
		const parsed = parseCommand("cat .\\\n./secret.txt");
		expect(parsed.parseFailed).toBe(true);
		expect(words("cat .\\\n./secret.txt")).toEqual([["cat", "../secret.txt"]]);
		expect(parseCommand("echo x > .cl\\\naude/sett\\\nings.local.json").segments[0].redirects).toEqual([".claude/settings.local.json"]);
	});

	it("sees the second command after a backslash, a carriage return and a newline", () => {
		const command = "echo hi \\\r\ntouch pwned";
		expect(parseCommand(command).parseFailed).toBe(true);
		expect(words(command)).toEqual([["echo", "hi"], ["touch", "pwned"]]);
		expect(bashMatchForms(command)).toContain("touch pwned");
	});

	it("leaves a continuation next to a list or pipe operator alone", () => {
		for (const command of ["npm run build &&\\\nnpm test", "cat a.txt |\\\nwc -l", "make;\\\nmake test", "npm run build\\\n&& npm test", "(\\\ncd sub && ls)"]) {
			expect(parseCommand(command).parseFailed, command).toBe(false);
		}
		expect(words("npm run build &&\\\nnpm test")).toEqual([["npm", "run", "build"], ["npm", "test"]]);
		// A redirect operator is no such neighbour: the word after it is joined to it.
		expect(parseCommand("echo x >&\\\n1").parseFailed).toBe(true);
		expect(parseCommand('echo "$\\\n(id)"').parseFailed).toBe(true);
		expect(parseCommand("echo x >\\\n|out.txt").parseFailed).toBe(true);
	});

	it("leaves a continuation between words alone, and an escaped backslash before a newline", () => {
		expect(parseCommand("ls \\\n  -la").parseFailed).toBe(false);
		expect(words("ls \\\n  -la")).toEqual([["ls", "-la"]]);
		expect(parseCommand("echo a\\\\\necho b").parseFailed).toBe(false);
		expect(words("echo a\\\\\necho b")).toEqual([["echo", "a\\"], ["echo", "b"]]);
	});
});

describe("a command where the grammar gives a word", () => {
	it("is a command of its own in a based number and in an assigned subscript", () => {
		for (const command of ["echo 2#$(mark x)", "echo 16#`mark x`", "echo hi >2#$(mark x)", "A[$(mark x)]=1", "A[i+`mark x`]=1 ls", "declare A[$(mark x)]=1"]) {
			expect(words(command), command).toContainEqual(["mark", "x"]);
			expect(bashMatchForms(command), command).toContain("mark x");
		}
	});

	it("makes the line unparsed in the default or the pattern of an expansion, and still meets a deny rule", () => {
		for (const command of ['echo "${a:-`mark x`}"', "echo ${a:-b `mark x` c}", "echo ${a:-<(mark x)}", "echo ${a/`mark x`/y}", "cat <<EOF\n ${a:-`mark x`}\nEOF"]) {
			expect(parseCommand(command).parseFailed, command).toBe(true);
			expect(bashMatchForms(command), command).toContain("mark x");
		}
	});

	it("leaves ordinary numbers, defaults and subscripts parsed", () => {
		for (const command of ["echo 2 16#ff", "head -n 5 x", 'echo "${a:-b c}"', "echo ${a:-b c  d}", "echo ${a:-\\`b}", "echo ${a/x/y}", "A[0]=1", "A[$i]=1", "A[i+1]=1", "git commit -m 'use `x` and $(y)'"]) expect(parseCommand(command).parseFailed, command).toBe(false);
	});
});
