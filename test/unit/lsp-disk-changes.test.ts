/**
 * The client's side of files changed on disk (tools/lsp/client.ts
 * `applyDiskChanges`, `refreshOpenFiles`): what a server receives when a
 * file it holds open, or one it never opened, changes outside the session's
 * edit tools. The server is a real child process (helpers/recording-lsp-server.ts),
 * so the bytes on the pipe are what is checked.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LspClient, pathToUri } from "../../extensions/tools/lsp/client.ts";
import type { LspDiagnostic } from "../../extensions/tools/lsp/format.ts";
import { diag } from "./helpers/lsp-diagnostics.ts";
import { RECORDING_SERVER } from "./helpers/recording-lsp-server.ts";

interface Recorded {
	received: Array<{ method: string; params: { textDocument?: { uri: string; version?: number; text?: string }; contentChanges?: Array<{ text: string }>; changes?: Array<{ uri: string; type: number }> } }>;
	capabilities: { workspace?: { didChangeWatchedFiles?: unknown } };
}

describe("files changed on disk", () => {
	let dir: string;
	let client: LspClient;
	const received = async () => (await client.request("test/received", null)) as Recorded;
	const publish = (uri: string, diagnostics: LspDiagnostic[], version?: number) =>
		client.request("test/publishDiagnostics", { uri, diagnostics, version });

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "lsp-disk-"));
		client = new LspClient({ command: process.execPath, args: ["-e", RECORDING_SERVER] }, dir);
		await client.start();
	});
	afterEach(async () => {
		await client.stop();
		rmSync(dir, { recursive: true, force: true });
	});

	/** Write `text` and move the file's mtime, so a stat check sees it even within one clock tick. */
	const write = (path: string, text: string, secondsAhead = 0) => {
		writeFileSync(path, text);
		const when = new Date(Date.now() + secondsAhead * 1000);
		utimesSync(path, when, when);
	};

	it("advertises watched-file events without dynamic registration", async () => {
		// Dynamic registration would make a server leave file watching to this client, which watches nothing.
		expect((await received()).capabilities.workspace?.didChangeWatchedFiles).toEqual({ dynamicRegistration: false });
	});

	it("re-sends an open file from disk, and announces the others in one watched-files event", async () => {
		const open = join(dir, "open.src");
		const changed = join(dir, "changed.src");
		const created = join(dir, "created.src");
		const deleted = join(dir, "deleted.src");
		write(open, "one");
		client.syncFile(open, "src");
		write(open, "two", 5);
		write(changed, "x");
		write(created, "y");

		expect(client.applyDiskChanges([{ path: open }, { path: changed }, { path: created, type: "created" }, { path: deleted, type: "changed" }])).toEqual([pathToUri(open)]);
		const { received: sent } = await received();
		expect(sent.map((message) => message.method)).toEqual(["textDocument/didOpen", "textDocument/didChange", "workspace/didChangeWatchedFiles"]);
		expect(sent[1].params).toEqual({ textDocument: { uri: pathToUri(open), version: 2 }, contentChanges: [{ text: "two" }] });
		// The disk decides that a missing file is deleted, whatever the caller said.
		expect(sent[2].params.changes).toEqual([
			{ uri: pathToUri(changed), type: 2 },
			{ uri: pathToUri(created), type: 1 },
			{ uri: pathToUri(deleted), type: 3 },
		]);
	});

	it("closes a deleted open file and announces the deletion, and sends nothing for an unchanged one", async () => {
		const kept = join(dir, "kept.src");
		const gone = join(dir, "gone.src");
		write(kept, "same");
		write(gone, "soon gone");
		client.syncFile(kept, "src");
		client.syncFile(gone, "src");
		await received();
		unlinkSync(gone);

		expect(client.applyDiskChanges([{ path: kept }, { path: gone, type: "deleted" }])).toEqual([pathToUri(gone)]);
		const { received: sent } = await received();
		expect(sent).toEqual([
			{ method: "textDocument/didClose", params: { textDocument: { uri: pathToUri(gone) } } },
			{ method: "workspace/didChangeWatchedFiles", params: { changes: [{ uri: pathToUri(gone), type: 3 }] } },
		]);

		// Closed: a file of that name written again is new to the server, and opens again on the next sync.
		write(gone, "back");
		client.syncFile(gone, "src");
		expect((await received()).received.map((message) => message.method)).toEqual(["textDocument/didOpen"]);
	});

	const messages = (list: Array<{ message: string }>) => list.map((diagnostic) => diagnostic.message);

	it.each([2, 3, undefined])("ignores an older publication while waiting for a refreshed file (reply version %s)", async (version) => {
		const file = join(dir, "refreshed.src");
		const uri = pathToUri(file);
		write(file, "first revision");
		await client.getDiagnostics(file, "src");
		await client.request("test/holdDiagnostics", null);

		write(file, "second revision", 5);
		expect(client.refreshOpenFiles()).toEqual([uri]);
		const read = client.getDiagnostics(file, "src");
		await publish(uri, [diag("delayed first revision")], 1);
		const visibleAfterOldReply = client.allDiagnostics().has(uri);
		const fresh = [diag("second revision")];
		await publish(uri, fresh, version);

		expect(await read).toEqual(fresh);
		expect(visibleAfterOldReply).toBe(false);
	});

	it.each(["app/(group)/page.ts", "packages/@scope/index.ts", "a+b.ts"])("matches the publication for %s when the server percent-encodes more of its URI", async (name) => {
		const file = join(dir, name);
		mkdirSync(dirname(file), { recursive: true });
		write(file, "broken");
		await client.request("test/holdDiagnostics", null);
		const read = client.getDiagnostics(file, "src", 2000);
		// vscode-uri's spelling, which typescript-language-server publishes under.
		const spelled = pathToUri(file).replace(/[@()+]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
		expect(spelled).not.toBe(pathToUri(file));
		const found = [diag("type error")];
		await publish(spelled, found);

		expect(await read).toEqual(found);
		expect([...client.allDiagnostics().keys()]).toEqual([pathToUri(file)]);
	});

	it("rejects a diagnostic read when the server exits instead of answering", async () => {
		const file = join(dir, "broken.src");
		write(file, "broken");
		await client.request("test/holdDiagnostics", null);
		const read = client.getDiagnostics(file, "src", 5000);
		client.request("test/crash", null).catch(() => {});
		await expect(read).rejects.toMatchObject({ failure: { kind: "exited", code: 3 } });
	});

	it("withholds the previous publication after a refresh and keeps it for an explicit timeout", async () => {
		const file = join(dir, "refreshed.src");
		const uri = pathToUri(file);
		write(file, "old error");
		const previous = await client.getDiagnostics(file, "src", 2000);
		write(file, "new error", 5);
		client.refreshOpenFiles();
		expect(client.allDiagnostics().has(uri)).toBe(false);

		// Expire the timeout before the recording server's reply reaches the event loop.
		vi.useFakeTimers();
		try {
			const result = vi.fn();
			const read = client.getDiagnostics(file, "src", 50).then(result);
			vi.advanceTimersByTime(49);
			await Promise.resolve();
			expect(result).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			await read;
			expect(result).toHaveBeenCalledWith(previous);
		} finally {
			vi.useRealTimers();
		}

		expect(client.allDiagnostics().has(uri)).toBe(false);
		const fresh = await client.getDiagnostics(file, "src", 2000);
		expect(messages(fresh)).toEqual(["new error"]);
		expect(client.allDiagnostics().get(uri)).toEqual(fresh);
	});

	it("waits for both open importers after the first check refreshes their dependency", async () => {
		const dependency = join(dir, "dep.ts");
		const first = join(dir, "first.ts");
		const second = join(dir, "second.ts");
		await client.request("test/holdDiagnostics", null);
		write(dependency, "export const value = 1;");
		const dependencyUri = client.syncFile(dependency, "typescript");
		for (const file of [first, second]) {
			write(file, 'import { value } from "./dep";');
			await publish(client.syncFile(file, "typescript"), [], 1);
		}

		write(dependency, "export const renamed = 1;", 5);
		expect(client.refreshOpenFiles(first)).toEqual([dependencyUri]);
		const firstRead = client.getDiagnostics(first, "typescript");
		expect(client.refreshOpenFiles(second)).toEqual([]);
		const secondRead = client.getDiagnostics(second, "typescript");

		const missingExport = [diag("Module has no exported member 'value'.")];
		for (const file of [first, second]) await publish(pathToUri(file), missingExport, 1);
		expect(await Promise.all([firstRead, secondRead])).toEqual([missingExport, missingExport]);
		// With no further change, the second importer can use this publication again.
		expect(await client.getDiagnostics(second, "typescript")).toEqual(missingExport);
	});

	it("withholds workspace diagnostics for a requested importer that has not opened yet", async () => {
		const dependency = join(dir, "dep.ts");
		const importer = join(dir, "importer.ts");
		write(dependency, "export const value = 1;");
		const dependencyUri = client.syncFile(dependency, "typescript");
		write(importer, 'import { value } from "./dep";');
		const importerUri = pathToUri(importer);
		await publish(importerUri, []);
		expect(client.allDiagnostics().has(importerUri)).toBe(true);

		write(dependency, "export const renamed = 1;", 5);
		expect(client.refreshOpenFiles(importer)).toEqual([dependencyUri]);
		expect(client.allDiagnostics().has(importerUri)).toBe(false);
	});

	it("rejects a diagnostic read after an unreported deletion and closes the open copy", async () => {
		const file = join(dir, "dead.src");
		write(file, "old error");
		expect(messages(await client.getDiagnostics(file, "src", 2000))).toEqual(["old error"]);
		unlinkSync(file);

		await expect(client.getDiagnostics(file, "src", 50)).rejects.toMatchObject({ code: "ENOENT", path: file });
		expect(client.allDiagnostics().has(pathToUri(file))).toBe(false);
		expect((await received()).received.map((message) => message.method)).toContain("textDocument/didClose");
	});

	it("rejects a diagnostic read for a missing file it never opened", async () => {
		const file = join(dir, "misspelled.src");
		await expect(client.getDiagnostics(file, "src", 50)).rejects.toMatchObject({ code: "ENOENT", path: file });
		expect((await received()).received).toEqual([]);
	});

	it("keeps the open copy when a read fails for a reason other than a missing path", async () => {
		const file = join(dir, "blocked.src");
		write(file, "old error");
		await client.getDiagnostics(file, "src", 2000);
		await received();
		unlinkSync(file);
		mkdirSync(file);

		expect(client.applyDiskChanges([{ path: file }])).toEqual([]);
		await expect(client.getDiagnostics(file, "src", 50)).rejects.toMatchObject({ code: "EISDIR" });
		expect((await received()).received).toEqual([]);
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps the open copy while its directory is inaccessible", async () => {
		const file = join(dir, "open.src");
		write(file, "one");
		const uri = client.syncFile(file, "src");
		await received();

		chmodSync(dir, 0o600);
		try {
			await expect(client.getDiagnostics(file, "src")).rejects.toMatchObject({ code: "EACCES", path: file });
			expect(client.refreshOpenFiles()).toEqual([]);
			expect(client.applyDiskChanges([{ path: file }, { path: join(dir, "other.src") }])).toEqual([]);
			expect((await received()).received).toEqual([]);
		} finally {
			chmodSync(dir, 0o700);
		}

		write(file, "two", 5);
		expect(client.refreshOpenFiles()).toEqual([uri]);
	});

	it("waits for a new publish when a deleted file comes back with new text", async () => {
		const seen = join(dir, "seen.src");
		const unseen = join(dir, "unseen.src");
		for (const file of [seen, unseen]) {
			write(file, "old error");
			await client.getDiagnostics(file, "src", 2000);
		}
		// The deletion was reported, then the file came back: a fresh didOpen.
		unlinkSync(seen);
		client.applyDiskChanges([{ path: seen }]);
		write(seen, "new error", 5);
		expect(messages(await client.getDiagnostics(seen, "src", 2000))).toEqual(["new error"]);
		// Deleted and written again between two looks: the open copy changes.
		unlinkSync(unseen);
		write(unseen, "new error", 5);
		expect(messages(await client.getDiagnostics(unseen, "src", 2000))).toEqual(["new error"]);
	});

	it("refreshes only the open files whose stat moved, skipping the one the caller syncs itself", async () => {
		const a = join(dir, "a.src");
		const b = join(dir, "b.src");
		const c = join(dir, "c.src");
		for (const path of [a, b, c]) {
			write(path, "v1");
			client.syncFile(path, "src");
		}
		await received();

		expect(client.refreshOpenFiles()).toEqual([]);
		// A touch with the same text sends nothing, and the new stat is kept, so the next refresh reads nothing.
		write(c, "v1", 5);
		expect(client.refreshOpenFiles(b)).toEqual([]);
		expect(client.allDiagnostics().has(pathToUri(b))).toBe(true);
		write(a, "v2", 5);
		write(b, "v2", 5);
		unlinkSync(b);

		expect(client.refreshOpenFiles(b)).toEqual([pathToUri(a)]);
		expect(client.allDiagnostics().has(pathToUri(b))).toBe(false);
		const { received: sent } = await received();
		expect(sent.map((message) => [message.method, message.params.textDocument?.uri])).toEqual([["textDocument/didChange", pathToUri(a)]]);
		expect(client.refreshOpenFiles(b)).toEqual([]);
		expect((await received()).received).toEqual([]);
	});
});
