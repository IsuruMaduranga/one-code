import { describe, expect, it } from "vitest";
import { hashAgentCall } from "../../extensions/agents/workflow/journal.ts";
import { parseWorkflowScript } from "../../extensions/agents/workflow/script-source.ts";
import { runWorkflowScript, type WorkflowRuntimeOptions } from "../../extensions/agents/workflow/vm-runtime.ts";
import { WorkflowScriptError } from "../../extensions/agents/workflow/types.ts";
import { makeGlobals, type GlobalsOverrides } from "./workflow-test-helpers.ts";
import type { RunStop } from "../../extensions/agents/workflow/text.ts";
import { workflowResultText } from "../../extensions/agents/workflow/text.ts";

/** Why a run stopped, as the profile words it: what the runtime rejects with. */
const runStop = (stop: RunStop) => workflowResultText.runStop(stop);
/** An error the script threw (or that was thrown into it), as the runtime reports it. */
const scriptFailed = (message: string) => runStop({ kind: "scriptFailed", message });

const agentCall: GlobalsOverrides["agentCall"] = async (prompt) => ({
	value: `agent(${prompt})`,
	tokens: { input: 0, output: 1, total: 1 },
	cost: 0,
});

function run(script: string, args?: unknown, options?: WorkflowRuntimeOptions, overrides: GlobalsOverrides = {}) {
	const { meta, body } = parseWorkflowScript(script);
	const { globals, events, journal } = makeGlobals({ agentCall, args, ...overrides });
	return { result: runWorkflowScript(body, globals, `${meta.name}.js`, options), events, journal };
}

const META = "export const meta = { name: 't', description: 'test' }\n";

describe("runWorkflowScript", () => {
	it.each([
		"while (true) {}",
		"await Promise.resolve(); while (true) {}",
		"await agent('first'); while (true) {}",
		"while (true) { await Promise.resolve(); }",
	])("terminates runaway JavaScript without blocking the host: %s", async (body) => {
		let ticks = 0;
		const timer = setInterval(() => { ticks++; }, 10);
		try {
			await expect(run(META + body, undefined, { timeoutMs: 200 }).result).rejects.toThrow(runStop({ kind: "timedOut", ms: 200 }));
			expect(ticks).toBeGreaterThan(1);
			await expect(run(META + "return 'still usable'").result).resolves.toBe("still usable");
		} finally {
			clearInterval(timer);
		}
	});

	it("lets a script wait on a pending promise past the watchdog interval until stopped", async () => {
		const controller = new AbortController();
		let stop: ReturnType<typeof setTimeout> | undefined;
		const { result } = run(META + 'log("waiting"); await new Promise(() => {})', undefined, { signal: controller.signal, timeoutMs: 300 }, {
			onEvent: (event) => {
				if (event.type === "log") stop = setTimeout(() => controller.abort(), 600);
			},
		});
		try { await expect(result).rejects.toThrow(runStop({ kind: "aborted" })); }
		finally { clearTimeout(stop); }
	});

	it("can stop a loop without waiting for the watchdog", async () => {
		const controller = new AbortController();
		const { result } = run(META + 'log("started"); await Promise.resolve(); while (true) {}', undefined, { signal: controller.signal }, {
			onEvent: (event) => { if (event.type === "log") controller.abort(); },
		});
		await expect(result).rejects.toThrow(runStop({ kind: "aborted" }));
	});

	it("does not time out a responsive worker while a slow agent runs", async () => {
		const { globals } = makeGlobals({
			agentCall: async () => {
				await new Promise((resolve) => setTimeout(resolve, 600));
				return { value: "slow result", tokens: { input: 0, output: 10, total: 10 }, cost: 0 };
			},
			budgetTotal: 50, concurrency: 1,
		});
		await expect(runWorkflowScript("return await agent('slow')", globals, "slow.js", { timeoutMs: 300 }))
			.resolves.toBe("slow result");
	});

	it("preserves fatal budget errors through worker parallel/pipeline callbacks", async () => {
		for (const body of [
			"return await parallel([() => agent('a'), () => agent('b')])",
			"return await pipeline(['a', 'b'], (item) => agent(item))",
		]) {
			let calls = 0;
			const { globals } = makeGlobals({
				agentCall: async () => {
					calls++;
					return { value: "ok", tokens: { input: 0, output: 10, total: 10 }, cost: 0 };
				},
				budgetTotal: 10, concurrency: 1,
			});
			const result = runWorkflowScript(body, globals);
			await expect(result).rejects.toBeInstanceOf(WorkflowScriptError);
			await expect(result).rejects.toThrow(scriptFailed(runStop({ kind: "budgetExhausted", total: 10 })));
			expect(calls).toBe(1);
		}
	});

	it("keeps budget reads synchronous and current after an agent result", async () => {
		await expect(run(META + "await agent('a'); return [budget.total, budget.spent(), budget.remaining()]").result)
			.resolves.toEqual([null, 1, Infinity]);
	});

	it("keeps ordinary callback failures as null and preserves pipeline arguments", async () => {
		await expect(run(META + `
const values = await pipeline(['a', 'b'], (prev, item, index) => prev + item + index, (prev) => prev + '!');
const failures = await parallel([() => { throw new Error('expected'); }, () => 'ok']);
return {values, failures};
`).result).resolves.toEqual({ values: ["aa0!", "bb1!"], failures: [null, "ok"] });
	});

	it("parallel() is a barrier that maps throwing thunks to null", async () => {
		await expect(run(META + `
return await parallel([async () => 'ok', async () => { throw new Error('boom'); }, () => agent('c')])
`).result).resolves.toEqual(["ok", null, "agent(c)"]);
	});

	it("parallel() assigns callIndexes in array order regardless of completion order", async () => {
		const delays: Record<string, number> = { slow: 30, fast: 5 };
		const { result, journal } = run(META + "return await parallel([() => agent('slow'), () => agent('fast')])", undefined, undefined, {
			agentCall: async (prompt) => {
				await new Promise((r) => setTimeout(r, delays[prompt] ?? 0));
				return { value: prompt, tokens: { input: 0, output: 1, total: 1 }, cost: 0 };
			},
		});
		await expect(result).resolves.toEqual(["slow", "fast"]);
		expect(journal.find((e) => e.hash === hashAgentCall("slow", {}))?.callIndex).toBe(0);
		expect(journal.find((e) => e.hash === hashAgentCall("fast", {}))?.callIndex).toBe(1);
	});

	it.each(["parallel(Array.from({ length: 4097 }, () => async () => null))", "pipeline(Array.from({ length: 4097 }, (_, i) => i), (x) => x)"])(
		"rejects oversized batches: %s", async (expr) => {
			await expect(run(`${META}return await ${expr}`).result).rejects.toThrow(/at most 4096 items \(got 4097\)/);
		},
	);

	it("names the in-flight call cap when a synchronous loop floods agent()", async () => {
		await expect(run(META + "const calls = []; for (let i = 0; i < 1001; i++) calls.push(agent('x')); return await Promise.all(calls)", undefined, undefined, {
			agentCall: () => new Promise(() => {}),
		}).result).rejects.toThrow(/agent limit reached \(1000/);
	});

	it("reports uncloneable results instead of hanging", async () => {
		await expect(run(META + "return () => 1").result).rejects.toThrow(/clone/);
	});

	it("runs a script end to end with top-level await and return", async () => {
		const { result } = run(`${META}
const one = await agent('first')
const both = await parallel([() => agent('a'), () => agent('b')])
return { one, both }
`);
		await expect(result).resolves.toEqual({ one: "agent(first)", both: ["agent(a)", "agent(b)"] });
	});

	it("exposes args and log()", async () => {
		const { result, events } = run(`${META}log('hello ' + args.who); return args.who`, { who: "user" });
		await expect(result).resolves.toBe("user");
		expect(events).toContainEqual({ type: "log", text: "hello user" });
	});

	it("blocks Math.random, Date.now, and argless new Date inside the vm only", async () => {
		const determinism = workflowResultText.determinism;
		for (const [expr, message] of [
			["Math.random()", determinism.random],
			["Date.now()", determinism.dateNow],
			["new Date()", determinism.dateNoArgs],
			["Date()", determinism.dateCall],
		]) {
			const { result } = run(`${META}return ${expr}`);
			await expect(result).rejects.toThrow(scriptFailed(message));
		}
		// new Date(ms) stays usable, and the host realm is untouched.
		const { result } = run(`${META}return new Date(0).getTime()`);
		await expect(result).resolves.toBe(0);
		expect(() => Date.now()).not.toThrow();
		expect(() => Math.random()).not.toThrow();
	});

	it("surfaces script errors as WorkflowScriptError", async () => {
		const { result } = run(`${META}throw new Error('script blew up')`);
		await expect(result).rejects.toThrow(scriptFailed("script blew up"));
		expect(() => run(`${META}syntax error here(`)).toThrow(workflowResultText.scriptProblem({ kind: "parse", osMessage: "Unexpected token (2:7)" }));
	});

	it("does not leak host globals into the vm", async () => {
		const { result } = run(`${META}return typeof process`);
		await expect(result).resolves.toBe("undefined");
	});
});

// A workflow launches without a permission check because its script can touch
// nothing itself. One object of the worker's own realm would give the script
// that realm's Function constructor, and from there `process` and the shell.
describe("a script cannot reach the worker's realm", () => {
	const probe = (expression: string) => `
		try {
			const made = (${expression})('return typeof process');
			return 'escaped: ' + made();
		} catch (error) {
			return 'blocked';
		}`;

	/**
	 * The probe on the error `attempt` throws. An attempt that does not throw
	 * leaves nothing to probe, so it says so rather than reading as blocked.
	 */
	const probeCaught = (attempt: string) => `let caught; try { ${attempt} } catch (error) { caught = error }
		if (caught === undefined) return 'did not throw';` + probe("caught.constructor.constructor");

	it.each([
		["a global function's constructor", "agent.constructor"],
		["the global object's constructor chain", "globalThis.constructor.constructor"],
		["this at the top level of a function", "(function () { return this })().constructor.constructor"],
		["a pending call's promise", "agent('x').constructor.constructor"],
		["the arguments", "args.constructor.constructor"],
		["the arguments' prototype", "args.__proto__.constructor.constructor"],
		["the budget", "budget.spent.constructor"],
		["the console", "console.log.constructor"],
		["a combinator", "parallel.constructor"],
	])("through %s", async (_name, expression) => {
		await expect(run(META + probe(expression), { files: ["a"] }).result).resolves.toBe("blocked");
	});

	it("through a call's result or its rejection", async () => {
		const resolved = `const value = await agent('x');` + probe("Object(value).constructor.constructor");
		await expect(run(META + resolved, undefined, undefined, { agentCall: async () => ({ value: { ok: true }, tokens: { input: 0, output: 1, total: 1 }, cost: 0 }) }).result).resolves.toBe("blocked");
		const rejected = probeCaught("await agent('x')");
		// A failed agent resolves to null; only an authoring mistake reaches the script as a rejection.
		await expect(run(META + rejected, undefined, undefined, { agentCall: async () => { throw new WorkflowScriptError("unknown agentType"); } }).result).resolves.toBe("blocked");
	});

	it("through an error the runtime throws into the script, or the one a dynamic import rejects with", async () => {
		await expect(run(META + probeCaught("await parallel('not an array')")).result).resolves.toBe("blocked");
		await expect(run(META + probeCaught("await import('node:child_process')")).result).resolves.toBe("blocked");
	});

	it("tells an attempt that did not throw from a blocked one", async () => {
		await expect(run(META + probeCaught("await Promise.resolve(1)")).result).resolves.toBe("did not throw");
	});

	it("still hands the script its arguments, results and budget as plain values", async () => {
		const body = `const first = await agent('a'); return { args, first, spent: typeof budget.spent(), list: await parallel([() => agent('b')]) }`;
		await expect(run(META + body, { files: ["a", "b"], deep: { n: 1 } }).result).resolves.toEqual({ args: { files: ["a", "b"], deep: { n: 1 } }, first: "agent(a)", spent: "number", list: ["agent(b)"] });
	});
});
