import { describe, expect, it } from "vitest";
import { isPreapprovedHost, isPreapprovedUrl, PREAPPROVED_HOSTS } from "../../extensions/lib/rules/preapproved-hosts.ts";

describe("preapproved documentation sites", () => {
	it("lists each site once", () => {
		expect(new Set(PREAPPROVED_HOSTS).size).toBe(PREAPPROVED_HOSTS.length);
		expect(PREAPPROVED_HOSTS).toHaveLength(96);
	});

	it("matches a whole host on any path, and nothing else on that domain", () => {
		expect(isPreapprovedUrl("https://docs.python.org/3/library/json.html")).toBe(true);
		expect(isPreapprovedUrl("https://docs.python.org/")).toBe(true);
		expect(isPreapprovedUrl("https://python.org/")).toBe(false);
		expect(isPreapprovedUrl("https://evil.docs.python.org.example/")).toBe(false);
		expect(isPreapprovedUrl("https://example.com/")).toBe(false);
	});

	it("matches a path entry only at its prefix's folder boundary", () => {
		expect(isPreapprovedUrl("https://go.dev/doc")).toBe(true);
		expect(isPreapprovedUrl("https://go.dev/doc/effective_go")).toBe(true);
		expect(isPreapprovedUrl("https://go.dev/doctor")).toBe(false);
		expect(isPreapprovedUrl("https://go.dev/blog/")).toBe(false);
		expect(isPreapprovedUrl("https://huggingface.co/docs/transformers")).toBe(true);
		expect(isPreapprovedUrl("https://huggingface.co/models")).toBe(false);
	});

	it("refuses a path entry behind a percent-encoded slash, backslash or dot", () => {
		expect(isPreapprovedHost("go.dev", "/doc/..%2f..%2fblog")).toBe(false);
		expect(isPreapprovedHost("go.dev", "/doc/%5c")).toBe(false);
		expect(isPreapprovedHost("go.dev", "/doc/%252e")).toBe(false);
	});

	it("covers every page of the one whole GitHub organization", () => {
		expect(isPreapprovedUrl("https://github.com/anthropics/claude-code/issues/1")).toBe(true);
		expect(isPreapprovedUrl("https://github.com/anthropics")).toBe(true);
	});

	it("covers only a repository's root and main branch for the other GitHub entries", () => {
		expect(isPreapprovedUrl("https://github.com/anthropic-experimental/repo")).toBe(true);
		expect(isPreapprovedUrl("https://github.com/anthropic-experimental/repo/")).toBe(true);
		expect(isPreapprovedUrl("https://github.com/anthropic-experimental/repo/blob/main/README.md")).toBe(true);
		expect(isPreapprovedUrl("https://github.com/anthropic-experimental/repo/tree/main")).toBe(true);
		expect(isPreapprovedUrl("https://github.com/anthropic-experimental/repo/blob/dev/README.md")).toBe(false);
		expect(isPreapprovedUrl("https://github.com/anthropic-experimental/repo/issues/3")).toBe(false);
		expect(isPreapprovedUrl("https://raw.githubusercontent.com/anthropics/repo/refs/heads/main/README.md")).toBe(true);
		expect(isPreapprovedUrl("https://raw.githubusercontent.com/anthropics/repo/refs/heads/dev/README.md")).toBe(false);
		expect(isPreapprovedUrl("https://github.com/someone/repo")).toBe(false);
	});

	it("is false for text that is not a URL", () => {
		expect(isPreapprovedUrl("not a url")).toBe(false);
	});
});
