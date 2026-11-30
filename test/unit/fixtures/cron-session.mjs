import { fileURLToPath } from "node:url";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

// The parent runs this twice: first to schedule work, then to reopen its transcript in a new process.
const [dir, file] = process.argv.slice(2);
const manager = file ? SessionManager.open(file, dir) : SessionManager.create(dir, dir);
const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false, credentials: {
	read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {},
} });
const runtime = await createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
	const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime, settingsManager: SettingsManager.inMemory(), resourceLoaderOptions: {
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		additionalExtensionPaths: [fileURLToPath(new URL("../../../extensions/tools/background/index.ts", import.meta.url))],
	} });
	const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, tools: ["cron_create", "cron_list", "schedule_wakeup"] });
	return { ...result, services, diagnostics: services.diagnostics };
}, { cwd: dir, agentDir: dir, sessionManager: manager });
const errors = [];
const bind = (session) => session.bindExtensions({ mode: "rpc", onError: (error) => errors.push(error.error) });
runtime.setRebindSession(bind);
await bind(runtime.session);
const call = (id, name, args) => runtime.session.getToolDefinition(name).execute(id, args, undefined, undefined, runtime.session.extensionRunner.createContext());
const count = async () => (await call("list", "cron_list", {})).details.count;
const result = { file: manager.getSessionFile(), startup: await count() };

async function schedule(name, args) {
	const id = name;
	const timestamp = Date.now();
	const transcript = runtime.session.sessionManager;
	transcript.appendMessage({ role: "assistant", content: [{ type: "toolCall", name, id, arguments: args }], timestamp, stopReason: "toolUse" });
	const reply = await call(id, name, args);
	if (reply.isError) throw new Error(JSON.stringify(reply.content));
	transcript.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, isError: false, ...reply, timestamp });
}

try {
	if (!file) {
		manager.appendCustomEntry("before-schedule", {});
		await schedule("cron_create", { cron: `0 ${(new Date().getHours() + 6) % 24} * * *`, prompt: "Review the calendar." });
		await schedule("schedule_wakeup", { delaySeconds: 3600, prompt: "Check progress.", reason: "Check later.", noop: false });
	}
	const tip = manager.getLeafId();
	const before = manager.getEntries().find((entry) => entry.customType === "before-schedule");
	await runtime.session.navigateTree(before.id);
	result.beforeScheduling = await count();
	await runtime.session.navigateTree(tip);
	result.afterTree = await count();
	await runtime.session.reload();
	result.afterReload = await count();
	if (!file) {
		if ((await runtime.fork(tip, { position: "at" })).cancelled) throw new Error("Fork cancelled");
		await runtime.session.reload();
		result.afterFork = await count();
		if ((await runtime.newSession()).cancelled) throw new Error("New session cancelled");
		result.afterNew = await count();
		if ((await runtime.switchSession(result.file)).cancelled) throw new Error("Resume cancelled");
		await runtime.session.reload();
		result.afterResume = await count();
	} else {
		await schedule("cron_create", { cron: `0 ${(new Date().getHours() + 6) % 24} * * *`, prompt: "A new reminder." });
		await runtime.session.reload();
		result.withNewJob = await count();
	}
	if (errors.length) throw new Error(errors.join("\n"));
	console.log(JSON.stringify(result));
} finally {
	await runtime.dispose();
}
