import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  activateRunPresentation,
  attachSessionEventHandlers,
  createRunState,
} from "../src/harness/presenter.js";
import type { MikanAgentSession } from "../src/harness/session.js";
import type { HarnessEventListener, TurnResponder } from "../src/harness/types.js";

export async function presentPrivateTool(responder: TurnResponder, conversation: string) {
  let emit: HarnessEventListener | undefined;
  const session = {
    subscribe(next: HarnessEventListener) {
      emit = next;
      return () => {};
    },
  } as MikanAgentSession;
  const runState = createRunState();
  const queue = activateRunPresentation(runState, {
    responder,
    sessionConversation: conversation,
    userName: undefined,
    sessionUuid: "fixture",
    triggerAttribution: undefined,
  });
  try {
    const model = fauxProvider().getModel();
    attachSessionEventHandlers({
      session,
      runState,
      model,
      agentConfig: { provider: "faux", model: model.id, thinkingLevel: "off" },
      platformToolRoles: { platformTools: new Set(), finalResponseTools: new Set() },
    });
    if (!emit) throw Error("Missing presenter subscription");
    await emit({
      type: "tool_execution_start",
      toolCallId: "read-one",
      toolName: "read",
      args: { label: "unvetted-fixture-label" },
    });
    await queue.wait();
    await emit({ type: "text_delta", delta: "Inspecting report" });
    await queue.wait();
    await emit({ type: "text_delta", delta: " now" });
    const complete = fauxAssistantMessage("Inspecting report now");
    complete.content.unshift({ type: "thinking", thinking: "private-reasoning-canary" });
    await emit({ type: "message_end", message: complete });
    await queue.wait();
  } finally {
    queue.dispose();
  }
}
