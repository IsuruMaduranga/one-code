import { beforeEach, describe, expect, it } from "vitest";
import { DEFER_CHANNEL, deferredAddendumText, WITHHOLD_CHANNEL } from "../../extensions/lib/request/deferred.ts";
import toolSearchExtension from "../../extensions/request/tool-search/index.ts";
import { makeToolSearchFakePi, type Reminder } from "./helpers/tool-search-fake-pi.ts";
import { toolSearchResultText } from "../../extensions/lib/request/tool-search-text.ts";

/**
 * A withheld deferred tool leaves the session's surface: not active, not in the
 * live listing, not loadable, never announced. A later re-defer (a model
 * change) announces it at the next request unless the epoch already told it.
 */
const listings = (reminders: Reminder[]) => reminders.filter((r) => r.key === "deferred-tools");

describe("tool-search withhold", () => {
	let fake: ReturnType<typeof makeToolSearchFakePi>;
	beforeEach(() => {
		fake = makeToolSearchFakePi();
		toolSearchExtension(fake.pi as never);
		fake.addDeferred("web_fetch");
		fake.addDeferred("task_create");
		fake.pi.fire("session_start", {});
	});
	it("updates the live listing without the tool, synchronously", () => {
		expect(listings(fake.reminders).at(-1)?.text).toContain("task_create");
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "task_create" });
		const last = listings(fake.reminders).at(-1)?.text ?? "";
		expect(last).toContain("web_fetch");
		expect(last).not.toContain("task_create");
		expect(fake.activeTools()).not.toContain("task_create");
	});

	it("deactivates a tool the transcript had loaded", () => {
		fake.setActive([...fake.activeTools(), "task_create"]);
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "task_create" });
		expect(fake.activeTools()).not.toContain("task_create");
	});

	it("announces nothing for a re-defer of a tool the epoch already told", () => {
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "task_create" });
		fake.pi.events.emit(DEFER_CHANNEL, { name: "task_create" });
		expect(fake.render({ told: { tools: ["web_fetch", "task_create"] } })).toEqual([]);
		expect(fake.activeTools()).not.toContain("task_create");
	});

	it("ignores a name it never deferred", () => {
		const before = fake.reminders.length;
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "bash" });
		expect(fake.reminders.length).toBe(before);
	});

	it("announces a tool withheld at start once a model change brings it back", () => {
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "task_create" });
		expect(fake.render({ told: { tools: ["web_fetch"] } })).toEqual([]);
		fake.pi.events.emit(DEFER_CHANNEL, { name: "task_create" });
		expect(fake.render({ told: { tools: ["web_fetch"] } }).map((block) => block.text)).toEqual([deferredAddendumText(["task_create"])]);
	});

	it("tells a call to a withheld tool its owner's note, until the tool comes back", () => {
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "web_fetch", missText: "Use the web-fetch agent instead." });
		const miss = () => {
			fake.reminders.length = 0;
			fake.pi.fire("tool_execution_end", { isError: true, result: { content: [{ type: "text", text: "Tool web_fetch not found" }] } });
			return fake.reminders.find((r) => r.key === "deferred-miss-web_fetch")?.text;
		};
		expect(miss()).toBe("Use the web-fetch agent instead.");
		fake.pi.events.emit(DEFER_CHANNEL, { name: "web_fetch" });
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "web_fetch" });
		expect(miss()).toBe(toolSearchResultText.withheldMiss({ name: "web_fetch" }));
	});

	it("steers a miss on a withheld tool differently from an ordinary deferred miss", () => {
		// task_create was active (addDeferred started it active); the model
		// switches models mid-session and it's withdrawn out from under it.
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "task_create" });
		fake.reminders.length = 0;

		fake.pi.fire("tool_execution_end", {
			isError: true,
			result: { content: [{ type: "text", text: "Tool task_create not found" }] },
		});
		const withheldMiss = fake.reminders.find((r) => r.key === "deferred-miss-task_create");
		// Not the ordinary "load it with tool_search" advice: retrying through
		// tool_search would fail again, since the name is gone from the registry.
		expect(withheldMiss?.text).toBe(toolSearchResultText.withheldMiss({ name: "task_create" }));

		fake.pi.fire("tool_execution_end", {
			isError: true,
			result: { content: [{ type: "text", text: "Tool web_fetch not found" }] },
		});
		const ordinaryMiss = fake.reminders.find((r) => r.key === "deferred-miss-web_fetch");
		expect(ordinaryMiss?.text).toBe(toolSearchResultText.missReminder({ name: "web_fetch" }));
	});

	it("answers a select: of an already-callable tool as already loaded, not missing", async () => {
		fake.setActive([...fake.pi.getActiveTools(), "ask_user_question"]);
		const eager = await fake.runTool("tool_search", { query: "select:ask_user_question" });
		expect((eager as { isError?: boolean }).isError).toBeUndefined();
		expect(eager.content[0]?.text).toBe(toolSearchResultText.result({ added: [], already: ["ask_user_question"], refused: [], missing: [], withdrawn: [] }));
		const mixed = await fake.runTool("tool_search", { query: "select:ask_user_question,web_fetch,web_fecth" });
		expect(mixed.content[0]?.text).toBe(toolSearchResultText.result({ added: ["web_fetch"], already: ["ask_user_question"], refused: [], missing: ["web_fecth"], withdrawn: [] }));
	});

	it("reports a withheld name in a select: query as withdrawn, not misspelled", async () => {
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "task_create" });
		const result = await fake.runTool("tool_search", { query: "select:task_create,web_fetch,task_craete" });
		expect(result.content[0]?.text).toBe(toolSearchResultText.result({ added: ["web_fetch"], already: [], refused: [], missing: ["task_craete"], withdrawn: ["task_create"] }));
	});

	it("gives a withheld tool's own note in a select: of it", async () => {
		const note = 'web_fetch is not available directly in this context — use the Agent tool with subagent_type: "web-fetch" to read web pages instead.';
		fake.pi.events.emit(WITHHOLD_CHANNEL, { name: "web_fetch", missText: note });
		const alone = await fake.runTool("tool_search", { query: "select:web_fetch" });
		expect(alone.content[0]?.text).toBe(`No tools matched "select:web_fetch". Withdrawn for the current model (do not retry): web_fetch. ${note} Tools that can be loaded: task_create`);
		const mixed = await fake.runTool("tool_search", { query: "select:task_create,WebFetch,web_fetch" });
		expect(mixed.content[0]?.text).toBe(`Loaded task_create. These tools are now callable. Withdrawn for the current model (do not retry): WebFetch, web_fetch. ${note}`);
	});
});
