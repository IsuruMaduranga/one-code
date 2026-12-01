import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { powerShellEdition, type ShellSpawn } from "../../extensions/lib/shell-run/shell-spawn.ts";
import { localPwsh, windowsPowerShell } from "./helpers/local-pwsh.ts";

/** Load the installer up to its entry point so a check controls downloads and PATH changes. */
function runInstallerCheck(shell: ShellSpawn, check: string, env: NodeJS.ProcessEnv = {}) {
	const script = `
$source = Get-Content -LiteralPath ./install.ps1 -Raw
$entry = ([scriptblock]::Create($source)).Ast.EndBlock.Statements[-1].Extent
if ($entry.Text -ne 'Install-OneCode') { throw 'Expected the installer entry point' }
. ([scriptblock]::Create($source.Substring(0, $entry.StartOffset)))
${check}`;
	return execFileSync(shell.shell, [...shell.args, script], { env: { ...process.env, ...env }, encoding: "utf8", timeout: 30_000 });
}

const pwsh = localPwsh();
const shells = [
	["PowerShell 7", powerShellEdition(pwsh) === "core" ? pwsh : undefined],
	["Windows PowerShell 5.1", windowsPowerShell()],
] as const;

// A product repository that syncs the base carries no install.ps1 of its own.
const installer = existsSync(new URL("../../install.ps1", import.meta.url));

describe.skipIf(!installer).each(shells)("install.ps1 under %s", (_edition, shell) => {
	it.skipIf(!shell)("requires the app's minimum Node version for a pin and a release from the index", () => {
		const output = runInstallerCheck(shell!, `
foreach ($pin in '20.19.0', '22.18.0', 'v22.19.0') {
    $env:ONECODE_NODE_VERSION = $pin
    try { Resolve-OneCodeNodeVersion } catch { $_.Exception.Message }
}
$env:ONECODE_NODE_VERSION = ''
function Invoke-RestMethod {
    @{ lts = 'test'; version = 'v22.18.0' }
    @{ lts = 'test'; version = 'v22.19.0' }
}
Resolve-OneCodeNodeVersion`);
		expect(output.trim().split(/\r?\n/)).toEqual([
			expect.stringContaining("22.19.0 or later (got '20.19.0')"),
			expect.stringContaining("22.19.0 or later (got '22.18.0')"),
			"v22.19.0",
			"v22.19.0",
		]);
	});

	it.skipIf(!shell)("uses the first Node installation on PATH with its own npm", () => {
		const root = mkdtempSync(join(tmpdir(), "onecode-install-"));
		const first = join(root, "first");
		const second = join(root, "second");
		const windows = process.platform === "win32";
		const executable = (path: string, output: string) =>
			writeFileSync(path, windows ? `@echo ${output}\r\n` : `#!/bin/sh\necho ${output}\n`, { mode: 0o755 });
		try {
			for (const [dir, version] of [[first, "v24.0.0"], [second, "v22.19.0"]]) {
				mkdirSync(dir);
				executable(join(dir, windows ? "node.cmd" : "node"), version);
			}
			executable(join(root, "npm.cmd"), "path-npm");
			executable(join(first, "npm.cmd"), "first-npm");
			const output = runInstallerCheck(shell!, `
function Test-OneCodeIsWindows { $true }
function Install-OneCodeStandaloneNode { throw 'Unexpected Node download' }
$env:PATH = $env:INSTALLER_TEST_PATH
$env:PATHEXT = '.EXE;.CMD'
Install-OneCode`, { INSTALLER_TEST_PATH: [root, first, second].join(delimiter), ONECODE_INSTALL_NODE: "", ONECODE_NO_PATH_UPDATE: "1" });
			expect(output).toContain("using Node.js 24.0.0");
			expect(output).toContain("first-npm");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
