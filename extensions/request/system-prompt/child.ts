/**
 * The system prompt of an in-process child session
 * (lib/agents/child-extensions.ts). A named agent's prompt is its own, and
 * pi's builder renders it: the main session's extension (index.ts) is not
 * loaded there. The one thing kept from it is the request-time strip of the
 * `model` section pi adds to a prompt it builds (idle-turn.ts
 * `withoutModelSection`), so a child's prompt is what it was before pi 1.9.1.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { feature } from "../../lib/profile/feature.ts";
import { withoutModelSection } from "./idle-turn.ts";

function childSystemPromptExtension(pi: ExtensionAPI) {
	pi.on("context_with_system", (event) => {
		const messages = withoutModelSection(event.messages);
		return messages === event.messages ? undefined : { messages };
	});
}

export default feature("system-prompt", childSystemPromptExtension);
