import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, InMemoryCredentialStore, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, type ExtensionAPI, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it, onTestFinished } from "vitest";
import { deferTool } from "../../extensions/lib/request/deferred.ts";
import toolSearch from "../../extensions/request/tool-search/index.ts";
import { tempHome } from "./helpers/temp-home.ts";

const lookup = "fixture_lookup";

function lookupExtension(pi: ExtensionAPI) {
	const register = (description: string) => pi.registerTool({
		name: lookup, label: "Lookup", description, parameters: Type.Object({}),
		async execute() { return { content: [{ type: "text", text: "Lookup ran." }], details: {} }; },
	});
	register("Look up a fixture.");
	deferTool(pi.events, { name: lookup });
	// A tier-specific tool re-registers its description after tool-search's session_start handler.
	pi.on("session_start", () => register("Look up a fixture by name."));
}

it.each([
	{ selection: "an explicit list with tool_search", tools: ["tool_search", lookup], loadFirst: true },
	{ selection: "no explicit allowlist", tools: undefined, loadFirst: true },
	{ selection: "an explicit list without tool_search", tools: [lookup], loadFirst: false },
])("declares callable tools on the first request with $selection", async ({ tools, loadFirst }) => {
	const { cwd, home: agentDir } = tempHome("tool-search-first-request-");
	const settingsManager = SettingsManager.inMemory({ defaultTools: [], cacheWarming: "off", retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager, extensionFactories: [toolSearch, lookupExtension],
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	});
	await resourceLoader.reload();
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider();
	modelRuntime.registerNativeProvider(faux.provider);
	const { session } = await createAgentSession({
		cwd, agentDir, settingsManager, resourceLoader, modelRuntime, model: faux.getModel(),
		sessionManager: SessionManager.inMemory(cwd), tools,
	});
	onTestFinished(() => session.dispose());

	const requests: string[][] = [];
	const activeAtRequest: string[][] = [];
	const respond = ({ messages }: TranscriptContext) => {
		const names = getCurrentTools(messages).map((tool) => tool.name);
		requests.push(names);
		activeAtRequest.push(session.getActiveToolNames());
		if (messages.some((message) => message.role === "toolResult" && message.toolName === lookup)) return fauxAssistantMessage("Done.");
		const call = names.includes(lookup) ? fauxToolCall(lookup, {}) : fauxToolCall("tool_search", { query: `select:${lookup}` });
		return fauxAssistantMessage(call, { stopReason: "toolUse" });
	};
	faux.setResponses([respond, respond, respond]);
	await session.bindExtensions({});
	await session.prompt("Look up the fixture.");

	const loaded = ["tool_search", lookup];
	expect.soft(requests).toEqual(loadFirst ? [["tool_search"], loaded, loaded] : [[lookup], [lookup]]);
	expect.soft(activeAtRequest).toEqual(requests);
	const results = session.messages.filter((message) => message.role === "toolResult");
	const success = { toolName: lookup, isError: false, content: [{ type: "text", text: "Lookup ran." }] };
	expect(results).toMatchObject(loadFirst ? [{ toolName: "tool_search", isError: false, details: { added: [lookup] } }, success] : [success]);
});
