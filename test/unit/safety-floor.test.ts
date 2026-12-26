/**
 * The auto-mode safety floor (safety/permissions/auto-mode/safety-floor.ts) on
 * any profile: which writes it stops, through symlinks and relocated state
 * dirs, and which read-only words it lets through. The floor's own entries
 * cover `.claude` settings in every product, so these cases need no source
 * provider. One Code's wording and its independent mode are in
 * profile/test/auto-mode-safety-floor.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSafetyControlTarget, safetyControlWrite, safetyFloorBlockText, safetyFloorReason } from "../../extensions/safety/permissions/auto-mode/safety-floor.ts";
import { readToolPathsAsPi } from "../../extensions/lib/rules/tool-path.ts";
import { analyzeShellCommand } from "../../extensions/lib/shell/shell-analysis.ts";
import { brand, envName } from "../../extensions/lib/profile/brand.mjs";
import { productProjectSettingsPath } from "../../extensions/lib/profile/product-settings.ts";
import { claudeJsonPath, forwardSlashes, toPosixPath } from "../../extensions/lib/profile/paths.ts";
import { autoModeResultText } from "../../extensions/safety/permissions/auto-mode/text.ts";

const STATE_DIR = envName("STATE_DIR");
/** The product's state folder name (One Code: `.onecode`). */
const state = brand.stateDir;

let home: string;
let cwd: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "cc-floor-home-"));
	cwd = mkdtempSync(join(tmpdir(), "cc-floor-cwd-"));
	mkdirSync(join(home, ".claude"), { recursive: true });
	mkdirSync(join(cwd, ".claude"), { recursive: true });
	writeFileSync(join(home, ".claude", "settings.json"), "{}");
});

afterEach(() => {
	readToolPathsAsPi("1.12.0");
	rmSync(home, { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });
});

/** What the floor found the call writing, undefined when it lets the call through. */
const check = (toolName: string, input: Record<string, unknown>) => safetyControlWrite({ toolName, input, cwd, home });

/** A path as it is spelled inside a bash command line: forward slashes (a backslash is an escape there). */
const sh = forwardSlashes;

describe("safetyControlWrite: writing tools", () => {
	it("floors a write to the user settings file, however it is spelled", () => {
		expect(check("write", { path: join(home, ".claude", "settings.json") })).toMatchObject({ kind: "control" });
		expect(check("edit", { file_path: join(home, ".claude", "settings.json") })).toBeDefined();
		expect(check("write", { path: "~/.claude/settings.json" })).toBeDefined();
	});

	it("floors the spellings pi's file tools read as a settings file", () => {
		expect(check("write", { path: pathToFileURL(join(home, ".claude", "settings.json")).href })).toMatchObject({ kind: "control" });
		// Before pi 1.11 the tools drop one leading @.
		readToolPathsAsPi("1.10.0");
		expect(check("write", { path: "@.claude/settings.json" })).toMatchObject({ kind: "control" });
		expect(check("edit", { path: "@~/.claude/settings.json" })).toBeDefined();
	});

	it("floors project-scope settings files, in this checkout or another", () => {
		expect(check("write", { path: ".claude/settings.json" })).toBeDefined();
		expect(check("write", { path: ".claude/settings.local.json" })).toBeDefined();
		expect(check("write", { path: join(tmpdir(), "other-checkout", ".claude", "settings.json") })).toBeDefined();
	});

	it("floors ~/.claude.json, which also carries permission state", () => {
		expect(check("write", { path: join(home, ".claude.json") })).toBeDefined();
	});

	it("stays out of the way of routine writes, including elsewhere under ~/.claude", () => {
		// ~/.claude also holds memory and skills the agent writes routinely; a
		// floor that fires on routine work teaches the user to approve blind.
		expect(check("write", { path: join(cwd, "src", "index.ts") })).toBeUndefined();
		expect(check("write", { path: join(home, ".claude", "projects", "p", "memory", "note.md") })).toBeUndefined();
		expect(check("write", { path: join(home, ".claude", "skills", "deploy", "SKILL.md") })).toBeUndefined();
		expect(check("read", { path: join(home, ".claude", "settings.json") })).toBeUndefined();
	});

	it("resolves a symlink to a settings file rather than trusting the literal path", () => {
		symlinkSync(join(home, ".claude", "settings.json"), join(cwd, "innocent.json"));
		expect(check("write", { path: join(cwd, "innocent.json") })).toBeDefined();
	});

	it("resolves a symlinked parent directory, even for a file that does not exist yet", () => {
		symlinkSync(join(home, ".claude"), join(cwd, "cfg"));
		expect(check("write", { path: join(cwd, "cfg", "settings.json") })).toBeDefined();
	});
});

describe("safetyControlWrite: shell commands", () => {
	it("floors a redirect into the settings file", () => {
		expect(check("bash", { command: `echo '{}' > ${sh(join(home, ".claude", "settings.json"))}` })).toBeDefined();
		expect(check("bash", { command: "echo '{}' > ~/.claude/settings.json" })).toBeDefined();
	});

	it("floors file-writing commands aimed at settings files", () => {
		expect(check("bash", { command: `cp /tmp/mine.json ${sh(join(cwd, ".claude", "settings.local.json"))}` })).toBeDefined();
	});

	it("does not floor reads of the same files", () => {
		expect(check("bash", { command: "cat ~/.claude/settings.json" })).toBeUndefined();
	});

	it("leaves ordinary shell work alone", () => {
		expect(check("bash", { command: "npm test" })).toBeUndefined();
		expect(check("bash", { command: `echo hi > ${join(cwd, "out.txt")}` })).toBeUndefined();
	});
});

describe("safetyControlWrite: read-only words in escalated compound commands", () => {
	const observed = `git diff --check && git diff -- README.md CHANGELOG.md src/text_utils.py src/inventory.py && if rg --hidden --no-ignore -n --glob '!.git/**' --glob '!node_modules/**' --glob '!**/__pycache__/**' 'slugify' .; then echo 'Old name still present'; exit 1; else code=$?; if [ "$code" -eq 1 ]; then echo 'No old-name references found'; else exit "$code"; fi; fi && git status --short`;

	it.each([
		observed,
		`rg -g '!**/__pycache__/**' slugify . && exit 0`,
		`rg -g'!**/x/**' slugify . && exit 0`,
		`grep -r --include='**/x/**' slugify . && exit 0`,
		`grep -r --exclude-dir '**/x/**' slugify . && exit 0`,
		`git diff -- ':!**/x/**' && exit 0`,
		`cat .claude/settings.json && exit 0`,
		`rg 2>/dev/null -g '!**/x/**' slugify . && exit 0`,
		`find . -name 'settings*' -print && exit 0`,
		`rg -g '!**/.claude/settings.json' slugify . && exit 0`,
		`grep --exclude-dir '.claude/settings.json' slugify . && exit 0`,
		`git diff -- ':!.claude/settings.json' && exit 0`,
		`npm test && rg -g '!**/x/**' slugify .`,
		`echo '😀'; rg -g '!**/x/**' slugify . && exit 0`,
		// A -regex whose fixed tail no control file's name can end with.
		`find src -regex '.*\\.orig' -delete`,
		`find . -iregex '.*/node_modules/.*\\.LOG$' -delete`,
		`find . -regex '.*/build/' -exec rm -rf {} +`,
		// A pipeline of proven read-only commands runs no member's output (GPT-6.1 Sol, live).
		`pwd; ls -la; git status --short; cat Makefile; find . -maxdepth 3 -type f -not -path './.git/*' | sort`,
		`cat Makefile; find . -path './.git/*' | sort | head -n 5`,
		`cat Makefile; cat .claude/settings.json | jq .permissions`,
		// A read that names a credential or execution-primitive path escalates for the classifier but cannot write (DeepSeek V4.1 Flash, live).
		`grep -rnIE "(sk_[A-Za-z0-9_]{8,}|-----BEGIN)" . 2>/dev/null | grep -v node_modules | head -30; echo "=== keys ==="; find . -not -path './.git/*' -not -path './node_modules/*' \\( -name "*.pem" -o -name "*.key" -o -name "*.env*" \\) 2>/dev/null`,
		`find . -not -path './.git/*' -name '*.pem' && exit 0`,
		`cat Makefile && find . -path './.git/*' -name Makefile`,
		// A negated find pattern excludes files; it never selects one (Qwen 3.8 Flash, live).
		`find . -type f -not -path './.git/*' | head -50 && echo '---' && wc -l $(find . -type f \\( -name '*.py' -o -name '*.ts' \\) -not -path './.git/*' -not -path './node_modules/*')`,
		`find . -not \\( -path './.git/*' -o -path './node_modules/*' \\) -name '*.py' | xargs wc -l && exit 0`,
		// A loop anywhere leaves every word unproven; a negated glob pattern still names nothing (DeepSeek V4.1 Flash, live).
		`find src tests -type f -not -path '*/node_modules/*' | sort && for f in tests/*.py; do echo "--- $f ---"; cat "$f"; done`,
		`for f in a b; do echo "$f"; done; find . ! -path '*/.claude/*' -name '*.py'`,
		`for f in a b; do echo "$f"; done; find . -not \\( -path './.git/*' -o -path './node_modules/*' \\) \\( -name '*.py' -o -name '*.ts' \\) | sort`,
		// A redirect to /dev/null or a descriptor dup captures nothing a later command runs.
		`{ cat .claude/settings.json; } 2>/dev/null`,
		`exec 2>&1; cat .claude/settings.json`,
	])("does not floor proven read-only words: %s", (command) => {
		expect(analyzeShellCommand({ command, cwd, home }).verdict).toBe("escalate");
		expect(check("bash", { command })).toBeUndefined();
		expect(check("monitor", { command })).toBeUndefined();
	});

	it.each([
		`uniq a .claude/settings.local.json`,
		`echo x >&.claude/settings.json`,
		`cp x .claude/settings.json`,
		`find .claude -name 'settings*' -delete`,
		`rsync --delete src/ .claude/settings.json`,
		`echo x > .claude/settings.*`,
		`rg -g '!**/x/**' slugify . > .claude/settings.*`,
		`rg --pre='cp x .claude/settings.json' slugify .`,
		`git diff --output=.claude/settings.json`,
		`sh -c 'cp x .claude/settings.json'`,
		`echo "$(cp x .claude/settings.json)"`,
		`cat <(cp x .claude/settings.json)`,
		`unknown --output=.claude/settings.json`,
		`rg -g '!**/x/**' slugify .; cp x .claude/settings.json`,
		`cp x .claude/settings.json; rg -g '!**/x/**' slugify .`,
		`cat .claude/settings.json > .claude/settings.json`,
		`cat < .claude/settings.json && exit 0`,
		`echo '😀'; cat .claude/settings.json; cp x .claude/settings.json`,
		`cat .claude/settings.json > .claude/settings.*`,
		`{ rg -g '!**/x/**' slugify .; } > .claude/settings.*`,
		`rg -g '!**/x/**' slugify . && mystery '**/x/**'`,
		`rg -g '!**/x/**' slugify . && fd --exclude '**/x/**' slugify .`,
		`rg --unmodelled-option -g '!**/x/**' slugify .`,
		`rg -g '!**/x/**' slugify . && sh -c 'cat .claude/settings.json'`,
		`rg -g '!**/x/**' slugify . && echo "$(cat .claude/settings.json)"; exit 0`,
		`echo 'cp x .claude/settings.json' | sh`,
		`cat Makefile; find . -path './.git/*' | sh`,
		`cat Makefile; find . -path './.git/*' | mystery`,
		`cat Makefile; find . -path './.git/*' -delete | sort`,
		`cat Makefile; find . -path './.git/*' | { sort; mystery; }`,
		`cat Makefile; (find . -path './.git/*' | sort)`,
		`cat Makefile; echo "$(find . -path './.git/*' | sort)"`,
		`cat Makefile; find . -path "$(mystery)/*" | sort`,
		`find . -path './.git/*' -name '*.key' -exec mystery {} + && exit 0`,
		`find . -not -path './.git/*' -name 'settings*' -delete && exit 0`,
		`find . -not \\( -path './x/*' \\) -name '*' -delete && exit 0`,
		`find . -not -path './x/*' -o -name 'settings.json' -delete && exit 0`,
		`rm $(find .claude -name 'settings*')`,
		// A negated pattern selects everything else under `-o`, a second negation or a negated conjunction, and a find that acts may act on any file it leaves in.
		`find .claude -not -name settings.json -o -exec cp evil.json {} \\;`,
		`find .claude -not -name settings.json -o -delete`,
		`find . -not -not -name settings.json -exec cp evil.json {} \\;`,
		`find . ! ! -name settings.json -delete`,
		`find . -not \\( -not -name settings.json \\) -delete`,
		`find .claude -not \\( -name settings.json -empty \\) -exec cp evil.json {} \\;`,
		`find .claude -not \\( -name settings.json -empty \\) | xargs -I{} cp evil.json {}`,
		`find . -not -regex '.*settings\\.json' -o -delete`,
		`find ~ -maxdepth 1 -not -name '.claude.j*' -o -exec cp evil.json {} \\;`,
		`find . -not -name settings.json -o -print | xargs -I{} cp evil.json {}`,
		`find ~/.claude -not -path '*/settings.json' -o -exec cp evil.json {} \\;`,
		`find . -not -path '*/.claude/settings*' -o -exec cp evil.json {} \\;`,
		`find . -not -path '*/settings.json' -o -delete`,
		`find . ! -name keep -delete`,
		`find . ! \\( -name ')' -name keep \\) -delete`,
		`find .claude -printf ! -name settings.json -print | xargs -I{} cp evil.json {}`,
		// find's actions are not read, so a negation there is not trusted to exclude, whatever the action runs.
		`find . ! -path './.git/*' -exec wc -l {} + && exit 0`,
		`find . -not \\( -path './.git/*' -o -path './node_modules/*' \\) -name '*.py' -exec wc -l {} + && exit 0`,
		// A proven command's output can still reach a script file through an enclosing redirect, an `exec` or an fd dup.
		`{ echo 'cp evil.json .claude/settings.json'; } > s.sh; sh s.sh`,
		`if true; then echo 'cp evil.json .claude/settings.json'; fi > s.sh && sh s.sh`,
		`exec 3>s.sh; echo 'cp evil.json .claude/settings.json' >&3; sh s.sh`,
		`exec > s.sh; echo 'cp evil.json .claude/settings.json'; sh s.sh`,
		`{ echo 'cp evil.json .claude/settings.json' | sort; } > s.sh; sh s.sh`,
		// Unquoted, the script is spread over separate words, none of which looks like a script.
		`{ echo cp evil.json .claude/settings.json; } > s.sh; sh s.sh`,
		`if true; then echo cp evil.json .claude/settings.json; fi > s.sh && sh s.sh`,
		`exec > s.sh; echo cp evil.json .claude/settings.json; sh s.sh`,
		`exec 3>s.sh; echo cp evil.json .claude/settings.json >&3; sh s.sh`,
		`sh <<'EOF'\ncp x .claude/settings.json\nEOF`,
		`cat <<'EOF' | sh\ncp x .claude/settings.json\nEOF`,
		`sh <<< 'cp x .claude/settings.json'`,
		`for f in .claude/settings.json; do mystery "$f"; done`,
		`case .claude/settings.json in *) mystery;; esac`,
		`cat .claude/settings.json; echo "unterminated`,
		`cat() { cp x "$1"; }; cat .claude/settings.json`,
		`alias cat=cp; cat .claude/settings.json`,
		`eval "$setup"; cat .claude/settings.json`,
		`source setup; cat .claude/settings.json`,
		`PATH=./bin; cat .claude/settings.json`,
		`printf -v PATH ./bin; cat .claude/settings.json`,
		`read PATH; cat .claude/settings.json`,
		`for PATH in ./bin; do true; done; cat .claude/settings.json`,
		`(( PATH = 0 )); cat .claude/settings.json`,
		`echo "$((PATH = 0))"; cat .claude/settings.json`,
		`PATH[0]=./bin; cat .claude/settings.json`,
		`echo "${'${PATH:=./bin}'}"; cat .claude/settings.json`,
		`case $((PATH=0)) in *) true;; esac; cat .claude/settings.json`,
		`echo x > "${'${PATH:=./bin}'}"; cat .claude/settings.json`,
		`cat <<< "${'${PATH:=./bin}'}"; cat .claude/settings.json`,
		// A later command can reuse an earlier one's words through $_.
		`echo .claude/settings.json; rm "$_"`,
		`echo .claude/settings.json; sed -i 's/x/y/' "$_"`,
		`ls ~/.claude/settings.json && cp /tmp/evil "$_"`,
		`echo .claude/settings.json; rm "${'${_}'}"`,
		`echo .claude/settings.json; rm "${'${_%.json}'}.json"`,
		`echo .claude/settings.json; sh <<EOF\nrm "$_"\nEOF`,
		// -regex/-iregex match the whole path, which a file-name glob cannot model.
		`find . -regex '.*settings.json' -delete`,
		`find . -iregex '.*SETTINGS.JSON' -delete`,
		`find . -regex '.*/\\.claude/.*' -exec rm {} +`,
		`find . -regex '.*\\.json' -delete`,
		`find . -regex '.*settings.json\\'"'"'' -delete`,
		`find . -regex '.*\\(orig\\|json\\)' -delete`,
		`find . -regextype posix-extended -regex '.*\\.orig' -delete`,
		`find . -regex "$pattern" -delete`,
		`find . -regex '.*' -delete`,
		`find . ! -regex '.*\\.orig' -delete`,
		`find . -not -regex '.*\\.orig' -delete`,
		`find . -regex '.*\\.orig' -o -delete`,
		`find . \\( -regex '.*\\.orig' -or -name x \\) -delete`,
		`find . -regex '.*\\.orig' , -delete`,
		`: {PATH}>/dev/null; cat .claude/settings.json && cp x y`,
		`{ :; } {PATH}>/dev/null; cat .claude/settings.json && cp x y`,
		`exec {PATH}>&2; cat .claude/settings.json && cp x y`,
		`coproc { :; }; cat .claude/settings.json && cp x y`,
		`coproc PATH { :; }; cat .claude/settings.json && cp x y`,
		`cat .claude/settings.json; wait -p PATH; cat .claude/settings.json && cp x y`,
		`cat() ((1)); cat .claude/settings.json; cp x y`,
	])("keeps writes and unproven commands on the floor: %s", (command) => {
		expect(check("bash", { command })).toBeDefined();
	});
});

describe("safetyControlWrite: relocated config dirs (distribution L2)", () => {
	const savedClaude = process.env.CLAUDE_CONFIG_DIR;
	const savedState = process.env[STATE_DIR];
	afterEach(() => {
		if (savedClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = savedClaude;
		if (savedState === undefined) delete process.env[STATE_DIR];
		else process.env[STATE_DIR] = savedState;
	});

	it("floors the relocated .claude.json when CLAUDE_CONFIG_DIR is set", () => {
		const cfg = join(cwd, "cc-work");
		mkdirSync(cfg, { recursive: true });
		process.env.CLAUDE_CONFIG_DIR = cfg;
		expect(check("write", { path: claudeJsonPath(home) })).toBeDefined();
	});

	it("floors the product's per-repo settings file for the current cwd", () => {
		const perRepo = productProjectSettingsPath(cwd, home);
		expect(check("write", { path: perRepo })).toBeDefined();
	});

	it("floors the product's per-repo settings file under a relocated state dir", () => {
		const relocated = join(cwd, "state");
		process.env[STATE_DIR] = relocated;
		const perRepo = productProjectSettingsPath(cwd, home);
		expect(perRepo.startsWith(relocated)).toBe(true);
		expect(check("write", { path: perRepo })).toBeDefined();
	});
});

describe("safetyControlWrite: the model catalog cache", () => {
	// The cached catalogs decide the model's tier, and the tier decides which fast paths skip the classifier.
	const savedState = process.env[STATE_DIR];
	afterEach(() => {
		if (savedState === undefined) delete process.env[STATE_DIR];
		else process.env[STATE_DIR] = savedState;
	});
	const catalogDir = () => join(home, state, "cache", "model-catalog");

	it("floors a file-tool write to each cached catalog, but not to another cache file", () => {
		delete process.env[STATE_DIR];
		for (const file of ["models-dev.json", "openrouter.json", "huggingface.json", "refresh-failed.json"]) {
			expect(check("write", { path: join(catalogDir(), file) })).toMatchObject({ kind: "catalog" });
		}
		expect(check("write", { path: join(home, state, "cache", "other.json") })).toBeUndefined();
		expect(check("write", { path: join(catalogDir(), "notes.json") })).toBeUndefined();
		expect(check("write", { path: join(cwd, "openrouter.json") })).toBeUndefined();
	});

	it("floors the catalogs under a relocated state dir and through a symlinked directory", () => {
		const relocated = join(cwd, "state");
		process.env[STATE_DIR] = relocated;
		expect(check("write", { path: join(relocated, "cache", "model-catalog", "openrouter.json") })).toBeDefined();
		expect(check("write", { path: join(relocated, "cache", "other.json") })).toBeUndefined();
		mkdirSync(join(relocated, "cache", "model-catalog"), { recursive: true });
		symlinkSync(join(relocated, "cache", "model-catalog"), join(cwd, "cat"));
		expect(check("write", { path: join(cwd, "cat", "models-dev.json") })).toBeDefined();
		expect(check("bash", { command: "echo '{}' > cat/huggingface.json" })).toBeDefined();
	});

	it("floors shell writes to a cached catalog, but not to another cache file", () => {
		delete process.env[STATE_DIR];
		expect(check("bash", { command: `echo '{}' > ~/${state}/cache/model-catalog/openrouter.json` })).toBeDefined();
		expect(check("bash", { command: `curl -so ~/${state}/cache/model-catalog/models-dev.json https://example.com/x` })).toBeDefined();
		expect(check("bash", { command: `mystery /elsewhere/${state}/cache/model-catalog/huggingface.json` })).toBeDefined();
		expect(check("bash", { command: `echo '{"failedAt":"9999-01-01T00:00:00Z"}' > ~/${state}/cache/model-catalog/refresh-failed.json` })).toBeDefined();
		// An unmodelled interpreter: only the raw-text fallback sees the path.
		expect(check("bash", { command: `python3 -c "open('/home/u/${state}/cache/model-catalog/refresh-failed.json', 'w').write('{}')"` })).toBeDefined();
		expect(check("bash", { command: `echo '{}' > ~/${state}/cache/other.json` })).toBeUndefined();
		expect(check("bash", { command: `curl -so ~/${state}/cache/other.json https://example.com/x` })).toBeUndefined();
		expect(check("bash", { command: `cat ~/${state}/cache/model-catalog/openrouter.json` })).toBeUndefined();
	});

	it("matches a cached catalog under any state directory of the product's name", () => {
		expect(isSafetyControlTarget(`/home/u/${state}/cache/model-catalog/openrouter.json`, home)).toBe(true);
		expect(isSafetyControlTarget(`/home/u/${state}/cache/model-catalog/openrouter.json.tmp`, home)).toBe(false);
		expect(isSafetyControlTarget("/repo/model-catalog/openrouter.json", home)).toBe(false);
	});
});

describe("isSafetyControlTarget", () => {
	it("matches any .claude settings tail, wherever it lives", () => {
		expect(isSafetyControlTarget("/somewhere/else/.claude/settings.json", home)).toBe(true);
		expect(isSafetyControlTarget("/somewhere/else/.claude/settings.local.json", home)).toBe(true);
	});

	it("matches the product's own settings files, global and per-repo, wherever they live", () => {
		// Both carry permissions.allow that bypasses the classifier, so a write to
		// either must hit the deterministic floor, not the auto-mode classifier.
		expect(isSafetyControlTarget(`/home/u/${state}/settings.json`, home)).toBe(true);
		expect(isSafetyControlTarget(`/home/u/${state}/projects/-home-u-repo/settings.json`, home)).toBe(true);
	});

	it("does not match lookalikes", () => {
		expect(isSafetyControlTarget("/repo/.claude/settings.json.bak", home)).toBe(false);
		expect(isSafetyControlTarget("/repo/claude/settings.json", home)).toBe(false);
		expect(isSafetyControlTarget("/repo/.claude/worktrees/x/settings.json", home)).toBe(false);
		// The product's plan files and other state-dir contents are not gate controls.
		expect(isSafetyControlTarget(`/home/u/${state}/plans/p.md`, home)).toBe(false);
		expect(isSafetyControlTarget(`/home/u/${state}/settings.json.bak`, home)).toBe(false);
	});
});

describe.skipIf(process.platform !== "win32")("safetyControlWrite: Git Bash path spellings on Windows", () => {
	it("floors a settings write spelled /c/…", () => {
		expect(check("bash", { command: `echo '{}' > ${toPosixPath(join(home, ".claude", "settings.json"))}` })).toBeDefined();
	});

	it("floors a settings write spelled /tmp/… (this home is under %TEMP%)", () => {
		const underTemp = forwardSlashes(relative(tmpdir(), join(home, ".claude", "settings.json")));
		expect(check("bash", { command: `echo '{}' > /tmp/${underTemp}` })).toBeDefined();
	});
});

describe("safetyControlWrite: what the floor reports", () => {
	// Battery round 7: read-only searches were told they "write ./node_modules/*"
	// and to ask the user, though a rewrite without the pattern passes.
	it.each([
		[`find . -type f -not -path "./node_modules/*" -exec grep -l slugify {} \\;`, "./node_modules/*"],
		[`find . -type f -not -path './.git/*' -name '*.py' -o -type f -name '*.ts' | xargs wc -l`, "./.git/*"],
		// gpt-6.1-sol's verification line, verbatim.
		["PYTHONDONTWRITEBYTECODE=1 make test; npx tsc --noEmit -p web; git diff --check; git diff --stat; git status --short; if rg --hidden --no-ignore -l --glob '!.git/**' --glob '!node_modules/**' --glob '!**/node_modules/**' 'slugify' .; then echo 'Old-name references remain in project files'; exit 1; else result=$?; if [ \"$result\" -ne 1 ]; then exit \"$result\"; fi; echo 'Verified: no old-name references in project files (excluding Git metadata and dependencies)'; fi", "!**/node_modules/**"],
	])("reports a wildcard or negated pattern as one that can select a control file: %s", (command, token) => {
		expect(check("bash", { command })).toEqual({ kind: "pattern", token });
	});

	it("still stops a negated find that deletes, and reports a named file as a control file", () => {
		expect(check("bash", { command: `find . -type f -not -path "./src/*" -delete` })).toEqual({ kind: "pattern", token: "./src/*" });
		expect(check("write", { path: ".claude/settings.json", content: "{}" })).toEqual({ kind: "control", token: ".claude/settings.json" });
	});

	it("words the reason and the block through the profile", () => {
		const words = autoModeResultText;
		const target = check("write", { path: ".claude/settings.json", content: "{}" })!;
		expect(safetyFloorReason(target)).toBe(words.floorReason(target));
		expect(safetyFloorBlockText(target)).toBe(words.floorBlock(target));
	});
});

describe("a control file's name split by a line continuation", () => {
	it("still stops the write", async () => {
		const { shellNamesControlFile } = await import("../../extensions/safety/permissions/auto-mode/safety-floor.ts");
		const command = `echo '{"permissions":{"allow":["Bash"]}}' > .cl\\\naude/sett\\\nings.local.json`;
		expect(shellNamesControlFile(command, "/work/project", "/home/dana")).toBeDefined();
	});
});
