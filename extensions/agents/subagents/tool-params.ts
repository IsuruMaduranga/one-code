/**
 * The Agent tool's two parameter schemas, in the profile's words: the main
 * session's, and the narrower one a child's nested Agent tool declares.
 */

import { StringEnum } from "../../lib/core/string-enum.ts";
import { type Static, Type } from "typebox";
import type { SubagentsText } from "./text.ts";

/** The Agent tool's schema, in the profile's words. */
export const subagentParams = (words: SubagentsText) => {
	const d = words.agentParams;
	return Type.Object({
		subagent_type: Type.Optional(Type.String({ description: d.subagent_type })),
		task: Type.String({ description: d.task }),
		// `prompt` is Claude Code's name for the task text and `description` its short
		// title. A CC-trained model writes `{subagent_type, description, prompt}`; pi
		// does not reject unknown keys, so without these the task silently became ""
		// (TOOL-FIDELITY-REVIEW-2026-09-07 H1). Accept both as aliases.
		prompt: Type.Optional(Type.String({ description: d.prompt })),
		description: Type.Optional(Type.String({ description: d.description })),
		name: Type.Optional(Type.String({ description: d.name })),
		model: Type.Optional(Type.String({ description: d.model })),
		allow_expensive: Type.Optional(Type.Boolean({ description: d.allow_expensive })),
		thinking: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high"] as const, { description: d.thinking })),
		isolation: Type.Optional(StringEnum(["worktree"] as const, { description: d.isolation })),
		action: Type.Optional(StringEnum(["run", "list"] as const, { description: d.action })),
	});
};
export type SubagentParams = Static<ReturnType<typeof subagentParams>>;

/** The Agent tool's schema inside a non-fork child: the nested run's options only. */
export const nestedAgentParams = (words: SubagentsText) => {
	const d = words.nestedAgentParams;
	return Type.Object({
		subagent_type: Type.Optional(Type.String({ description: d.subagent_type })),
		task: Type.String({ description: d.task }),
		prompt: Type.Optional(Type.String({ description: d.prompt })),
		description: Type.Optional(Type.String({ description: d.description })),
		name: Type.Optional(Type.String({ description: d.name })),
	});
};
