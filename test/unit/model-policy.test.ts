import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "vitest";
import { isDatedDuplicate } from "../../extensions/lib/models/model-catalog.ts";
import {
	BUILTIN_PROVIDER_POLICIES,
	crossesProvider,
	findConfigured,
	forcedReasoningLevel,
	isMovingAlias,
	isReasoningMandatoryError,
	isSelectableVariant,
	isSnapshotDatedId,
	modelIdentity,
	modelsContainedToSession,
	reasoningRetryLevel,
	stripSnapshotDate,
	withReasoningFallback,
} from "../../extensions/lib/models/model-policy.ts";

describe("isSelectableVariant", () => {
	it("excludes batch/free/online/thinking endpoint variants and OpenRouter's moving ~…-latest redirect aliases", () => {
		expect(isSelectableVariant(model("openrouter", "deepseek/deepseek-v4-flash"))).toBe(true);
		expect(isSelectableVariant(model("openrouter", "deepseek/deepseek-v4-flash-0731:batch"))).toBe(false);
		expect(isSelectableVariant(model("openrouter", "z-ai/glm-4.6:free"))).toBe(false);
		expect(isSelectableVariant(model("openrouter", "~deepseek/deepseek-v4-flash-latest"))).toBe(false);
		expect(isSelectableVariant(model("openrouter", "~anthropic/claude-sonnet-latest"))).toBe(false);
	});
});

describe("isMovingAlias", () => {
	it("matches -latest aliases and OpenRouter's ~ redirects, not dated or plain ids", () => {
		for (const id of ["gpt-daybreak-blue-latest", "mistral-large-latest", "chatgpt-4o-latest", "~anthropic/claude-sonnet-latest", "mistral-small-latest:free"]) expect(isMovingAlias(id), id).toBe(true);
		for (const id of ["gpt-6.1-sol", "mistral-small-2506", "claude-haiku-4-5-20251001", "latest-model", "foo-latestx"]) expect(isMovingAlias(id), id).toBe(false);
	});
});

describe("stripSnapshotDate / isDatedDuplicate", () => {
	it("strips a trailing -YYYYMMDD or a real -MMDD, and nothing else", () => {
		expect(stripSnapshotDate("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
		expect(stripSnapshotDate("deepseek/deepseek-v4-flash-0731")).toBe("deepseek/deepseek-v4-flash");
		expect(stripSnapshotDate("deepseek/deepseek-v4-pro-0813")).toBe("deepseek/deepseek-v4-pro");
		expect(stripSnapshotDate("mistral-large-2411")).toBe("mistral-large-2411"); // month 24: a version, not a date
		expect(stripSnapshotDate("deepseek/deepseek-v4-flash-vision-exp")).toBe("deepseek/deepseek-v4-flash-vision-exp");
		expect(stripSnapshotDate("llama-3.1-405b")).toBe("llama-3.1-405b");
	});

	it("recognises both snapshot shapes as dated", () => {
		expect(isSnapshotDatedId("claude-haiku-4-5-20251001")).toBe(true);
		expect(isSnapshotDatedId("deepseek/deepseek-v4-flash-0731")).toBe(true);
		expect(isSnapshotDatedId("deepseek/deepseek-v4-flash")).toBe(false);
		expect(isSnapshotDatedId("mistral-large-2411")).toBe(false);
	});

	it("collapses a snapshot only onto its exact undated alias", () => {
		const pool = [
			{ id: "deepseek/deepseek-v4-flash" },
			{ id: "deepseek/deepseek-v4-flash-0731" },
			{ id: "deepseek/deepseek-v4-flash-vision-exp" },
			{ id: "deepseek/deepseek-v4-pro-0813" },
			{ id: "claude-haiku-4-5" },
			{ id: "claude-haiku-4-5-20251001" },
		];
		expect(isDatedDuplicate({ id: "deepseek/deepseek-v4-flash-0731" }, pool)).toBe(true);
		expect(isDatedDuplicate({ id: "claude-haiku-4-5-20251001" }, pool)).toBe(true);
		expect(isDatedDuplicate({ id: "deepseek/deepseek-v4-pro-0813" }, pool)).toBe(false); // no undated alias listed
		expect(isDatedDuplicate({ id: "deepseek/deepseek-v4-flash-vision-exp" }, pool)).toBe(false); // not a snapshot
		expect(isDatedDuplicate({ id: "deepseek/deepseek-v4-flash" }, pool)).toBe(false);
	});
});

const model = (provider: string, id: string, input = 1, api = "openai-responses") =>
	({
		provider,
		id,
		name: id,
		api,
		baseUrl: `https://${provider}.example.test`,
		reasoning: true,
		input: ["text"],
		cost: { input, output: input * 4, cacheRead: input / 10, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 32_000,
	}) as any;

describe("findConfigured", () => {
	const direct = model("openai", "gpt-6.2-sol");
	const gateway = model("openrouter", "openai/gpt-6.2-sol");

	it("keeps a qualified choice on its named provider when credentials change", () => {
		expect(findConfigured([gateway, direct], "openai/gpt-6.2-sol")).toBe(direct);
		expect(findConfigured([gateway], "openai/gpt-6.2-sol")).toBeUndefined();
		expect(findConfigured([gateway], "openai/gpt-6.2")).toBeUndefined();
		expect(findConfigured([gateway], "openrouter/openai/gpt-6.2-sol")).toBe(gateway);
	});

	it("prefers an exact ID to a prefix and still resolves prefixes within the named provider", () => {
		const variant = model("openai", "gpt-6.2-sol-fast");
		const available = [gateway, variant, direct];
		expect(findConfigured(available, "gpt-6.2-sol")).toBe(direct);
		expect(findConfigured(available, "openai/gpt-6.2-sol")).toBe(direct);
		expect(findConfigured([gateway, direct], "openai/gpt-6.2")).toBe(direct);
	});
});

/** pi's built-in language-model providers: every provider with at least one chat model. */
const BUILTIN_PROVIDERS = getBuiltinProviders().filter((provider) => getBuiltinModels(provider).length > 0);
/** Provider names pi renamed inside the tested range, kept in the table for the older pi. */
const LEGACY_PROVIDER_NAMES = new Set(["azure-openai-responses"]);

describe("built-in provider policies", () => {
	it("classifies every built-in pi language-model provider explicitly", () => {
		const current = Object.keys(BUILTIN_PROVIDER_POLICIES).filter((provider) => !LEGACY_PROVIDER_NAMES.has(provider));
		expect(current.sort()).toEqual([...BUILTIN_PROVIDERS].sort());
		expect(BUILTIN_PROVIDERS.length).toBeGreaterThan(40);
	});

	it("contains Meta's own API and the Qwen individual plan like their siblings", () => {
		expect(BUILTIN_PROVIDER_POLICIES.meta).toEqual({ kind: "direct", profile: "meta" });
		expect(BUILTIN_PROVIDER_POLICIES["qwen-token-plan-individual"]).toEqual(BUILTIN_PROVIDER_POLICIES["qwen-token-plan"]);
	});

	it("keeps each legacy provider name on its successor's policy", () => {
		expect(BUILTIN_PROVIDER_POLICIES["azure-openai-responses"]).toMatchObject({ kind: "direct", profile: "openai" });
		for (const provider of LEGACY_PROVIDER_NAMES) expect(BUILTIN_PROVIDERS).not.toContain(provider);
	});

	it("marks opaque routers as session-only", () => {
		for (const provider of ["radius", "huggingface", "opencode", "opencode-go"]) {
			expect(BUILTIN_PROVIDER_POLICIES[provider]).toMatchObject({ kind: "opaque" });
		}
	});
});

describe("model identity and containment", () => {
	it("contains OpenRouter to the live model author and reuses a canonical profile", () => {
		const session = model("openrouter", "openai/gpt-5.6-sol", 5);
		const luna = model("openrouter", "openai/gpt-5.6-luna", 0.2);
		const haiku = model("openrouter", "anthropic/claude-haiku-4.5", 1);
		expect(modelIdentity(session)).toMatchObject({ profile: "openai", normalizedId: "gpt-5.6-sol" });
		// A different author (anthropic) is not contained to an openai-author session.
		expect(modelsContainedToSession([session, luna, haiku], session)).toEqual([session, luna]);
		expect(crossesProvider(haiku, session)).toBe(true);
		expect(crossesProvider(luna, session)).toBe(false);
	});

	it("reuses canonical profiles within a Vercel creator namespace", () => {
		const session = model("vercel-ai-gateway", "x-ai/grok-4.5", 3);
		const worker = model("vercel-ai-gateway", "x-ai/grok-4.3", 0.3);
		const other = model("vercel-ai-gateway", "zai/glm-5-turbo", 0.2);
		expect(modelIdentity(session).profile).toBe("xai");
		expect(modelsContainedToSession([session, worker, other], session)).toEqual([session, worker]);
		expect(crossesProvider(other, session)).toBe(true);
	});

	it("treats publisher prefixes as model names on a stable hosted provider", () => {
		const session = model("groq", "llama-3.3-70b-versatile", 0.6);
		const worker = model("groq", "openai/gpt-oss-20b", 0.075);
		expect(modelIdentity(session).containment).toBe("groq");
		expect(modelIdentity(worker).containment).toBe("groq");
		expect(modelsContainedToSession([session, worker], session)).toEqual([session, worker]);
	});

	it("profiles an Azure Foundry row by its own vendor, inside the one Azure containment", () => {
		const session = model("azure", "gpt-6-sol", 5);
		const foundry = model("azure", "deepseek-v4-pro", 1, "openai-completions");
		expect(modelIdentity(session)).toMatchObject({ containment: "azure", profile: "openai" });
		expect(modelIdentity(foundry)).toMatchObject({ containment: "azure", profile: "deepseek" });
		expect(crossesProvider(foundry, session)).toBe(false);
	});

	it("keeps opaque routers on the exact session model", () => {
		const session = model("huggingface", "Qwen/Qwen3-Coder-Next", 0.2);
		const other = model("huggingface", "openai/gpt-oss-20b", 0.05);
		expect(modelsContainedToSession([session, other], session)).toEqual([session]);
	});

	it("separates Cloudflare gateway routes after pi strips source prefixes", () => {
		const openai = model("cloudflare-ai-gateway", "gpt-5.6-sol", 5, "openai-responses");
		const luna = model("cloudflare-ai-gateway", "gpt-5.6-luna", 0.2, "openai-responses");
		const claude = model("cloudflare-ai-gateway", "claude-haiku-4-5", 1, "anthropic-messages");
		expect(modelsContainedToSession([openai, luna, claude], openai)).toEqual([openai, luna]);
	});

	it("normalizes Bedrock region-qualified family IDs", () => {
		const session = model("amazon-bedrock", "us.anthropic.claude-sonnet-5", 2, "bedrock-converse-stream");
		const haiku = model(
			"amazon-bedrock",
			"us.anthropic.claude-haiku-4-5-20251001-v1:0",
			1,
			"bedrock-converse-stream",
		);
		const euHaiku = model(
			"amazon-bedrock",
			"eu.anthropic.claude-haiku-4-5-20251001-v1:0",
			1,
			"bedrock-converse-stream",
		);
		expect(modelIdentity(session)).toMatchObject({ profile: "anthropic", normalizedId: "claude-sonnet-5" });
		// Region normalization: the US-qualified Haiku shares the US session's
		// containment; the EU-qualified one is a different geography and does not.
		expect(modelIdentity(haiku).normalizedId).toBe("claude-haiku-4-5-20251001");
		expect(modelsContainedToSession([session, haiku, euHaiku], session)).toEqual([session, haiku]);
	});

	it("reads every Bedrock geography prefix the catalog uses, not only us/eu/apac/au/global", () => {
		for (const geo of ["jp", "in", "ca", "us-gov"]) {
			const session = model("amazon-bedrock", `${geo}.anthropic.claude-sonnet-5`, 2, "bedrock-converse-stream");
			const haiku = model("amazon-bedrock", `${geo}.anthropic.claude-haiku-4-5-20251001-v1:0`, 1, "bedrock-converse-stream");
			const usHaiku = model("amazon-bedrock", "us.anthropic.claude-haiku-4-5-20251001-v1:0", 1, "bedrock-converse-stream");
			expect(modelIdentity(session)).toMatchObject({ profile: "anthropic", normalizedId: "claude-sonnet-5", confidence: "family" });
			expect(modelsContainedToSession([session, haiku, usHaiku], session)).toEqual([session, haiku]);
		}
	});

	it("fails unknown custom providers closed", () => {
		const session = model("custom", "flagship", 10);
		const cheap = model("custom", "cheap", 0.01);
		expect(modelsContainedToSession([session, cheap], session)).toEqual([session]);
	});
});

describe("forcedReasoningLevel / reasoningRetryLevel", () => {
	const withMap = (map: Record<string, string | null> | undefined, reasoning = true) =>
		({ ...model("google", "gemini-x"), reasoning, thinkingLevelMap: map }) as never;

	it("omits reasoning for non-reasoning models and models that support off", () => {
		expect(forcedReasoningLevel(withMap(undefined, false))).toBeUndefined();
		expect(forcedReasoningLevel(withMap(undefined))).toBeUndefined();
		expect(forcedReasoningLevel(withMap({ minimal: null }))).toBeUndefined();
	});

	it("returns the lowest supported level when off is marked unsupported", () => {
		// pi's catalog marks can't-disable-thinking models with thinkingLevelMap.off: null
		// (e.g. google/gemini-3.6-flash).
		expect(forcedReasoningLevel(withMap({ off: null }))).toBe("minimal");
		expect(forcedReasoningLevel(withMap({ off: null, minimal: null }))).toBe("low");
	});

	it("retry level is the lowest real level the model supports", () => {
		expect(reasoningRetryLevel(withMap(undefined))).toBe("minimal");
		expect(reasoningRetryLevel(withMap({ off: null, minimal: null }))).toBe("low");
		// Even a metadata-free non-reasoning model gets a real level: the provider
		// just told us thinking is mandatory, so the metadata is wrong.
		expect(reasoningRetryLevel(withMap(undefined, false))).toBe("minimal");
	});
});

describe("isReasoningMandatoryError", () => {
	it("matches the provider phrasings for thinking-cannot-be-disabled", () => {
		// The message Gemini 3.7 Flash actually returns (via 400).
		expect(isReasoningMandatoryError("400: Reasoning is mandatory for this endpoint and cannot be disabled.")).toBe(true);
		expect(isReasoningMandatoryError("thinking cannot be disabled for this model")).toBe(true);
		expect(isReasoningMandatoryError("reasoning must be enabled")).toBe(true);
		expect(isReasoningMandatoryError("Thinking is required for gemini-3.7-flash")).toBe(true);
		// Anthropic's Opus 5.5 and Sonnet 5.5 400s, verbatim (findings §43).
		expect(
			isReasoningMandatoryError(
				'"thinking.type.disabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.',
			),
		).toBe(true);
		expect(
			isReasoningMandatoryError('To turn thinking off on this model, send "thinking": {"type": "between_tools"} instead of {"type": "disabled"}.'),
		).toBe(true);
	});

	it("does not match unrelated provider errors", () => {
		expect(isReasoningMandatoryError("model not found")).toBe(false);
		expect(isReasoningMandatoryError("invalid api key")).toBe(false);
		expect(isReasoningMandatoryError("rate limit exceeded")).toBe(false);
		expect(isReasoningMandatoryError("maximum context length exceeded. Reduce the prompt")).toBe(false);
	});
});

describe("withReasoningFallback", () => {
	const offOk = () => model("openai", "gpt-x"); // supports off (no thinkingLevelMap)
	const mustThink = () => ({ ...model("google", "gemini-x"), thinkingLevelMap: { off: null } }) as never;
	const ok = (extra: Record<string, unknown> = {}) => ({ stopReason: "stop", ...extra });
	const mandatory = () => ({ stopReason: "error", errorMessage: "400: Reasoning is mandatory and cannot be disabled." });

	it("sends no reasoning and never retries for a model that supports off", async () => {
		const seen: (string | undefined)[] = [];
		const res = await withReasoningFallback(offOk(), (r) => {
			seen.push(r);
			return Promise.resolve(ok({ value: 1 }));
		});
		expect(seen).toEqual([undefined]);
		expect(res).toMatchObject({ value: 1 });
	});

	it("sends the proactive level up front for a catalog-marked can't-disable model", async () => {
		const seen: (string | undefined)[] = [];
		await withReasoningFallback(mustThink(), (r) => {
			seen.push(r);
			return Promise.resolve(ok());
		});
		expect(seen).toEqual(["minimal"]); // no error, no retry — one call at the floor
	});

	it("retries once at the floor when a metadata-gap model 400s on the off request", async () => {
		const seen: (string | undefined)[] = [];
		const res = await withReasoningFallback(offOk(), (r) => {
			seen.push(r);
			return Promise.resolve(seen.length === 1 ? mandatory() : ok({ value: 2 }));
		});
		expect(seen).toEqual([undefined, "minimal"]); // off first, then retried at the floor
		expect(res).toMatchObject({ value: 2 });
	});

	it("does not retry a non-reasoning error", async () => {
		let calls = 0;
		const res = await withReasoningFallback(offOk(), () => {
			calls++;
			return Promise.resolve({ stopReason: "error", errorMessage: "model not found" });
		});
		expect(calls).toBe(1);
		expect(res.stopReason).toBe("error");
	});

	it("memoizes the learned level so a later call skips the failed round-trip", async () => {
		const learned = new Map<string, "minimal" | "low" | "medium" | "high" | "xhigh" | "max">();
		// First call learns via the 400.
		const seen1: (string | undefined)[] = [];
		await withReasoningFallback(
			offOk(),
			(r) => {
				seen1.push(r);
				return Promise.resolve(seen1.length === 1 ? mandatory() : ok());
			},
			learned,
		);
		expect(seen1).toEqual([undefined, "minimal"]);
		// Second call sends the learned level up front — one call, no failed attempt.
		const seen2: (string | undefined)[] = [];
		await withReasoningFallback(
			offOk(),
			(r) => {
				seen2.push(r);
				return Promise.resolve(ok());
			},
			learned,
		);
		expect(seen2).toEqual(["minimal"]);
	});
});
