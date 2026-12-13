import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  activateRunPresentation,
  attachSessionEventHandlers,
  createRunState,
} from "../src/harness/presenter.js";
import type { MikanAgentSession } from "../src/harness/session.js";
import type { HarnessEventListener, TurnResponder } from "../src/harness/types.js";

export async function presentPrivateTool(
  responder: TurnResponder,
  conversation: string,
  atMessageEnd?: (completed: boolean) => void,
) {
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
      args: {
        label: "Inspect report oct_FIXTURE https://example.com/admin?token=mikan_link_a1b2",
        path: "fixture-private-argument",
      },
    });
    await queue.wait();
    await emit({ type: "text_delta", delta: "Inspecting report" });
    await queue.wait();
    await emit({ type: "text_delta", delta: " now" });
    await queue.wait();
    await emit({
      type: "tool_execution_end",
      toolCallId: "read-one",
      toolName: "read",
      isError: false,
      result: "fixture-private-result",
    });
    await queue.wait();
    await emit({ type: "tool_execution_start", toolCallId: "list-one", toolName: "ls", args: {} });
    await queue.wait();
    await emit({
      type: "tool_execution_start",
      toolCallId: "review",
      toolName: "read",
      args: { label: "Review totals" },
    });
    await queue.wait();
    const complete = fauxAssistantMessage("Inspecting report now");
    if (atMessageEnd) {
      atMessageEnd(false);
      complete.content.unshift(
        { type: "thinking", thinking: "Fixture display one" },
        { type: "thinking", thinking: "Fixture display two oct_SYNTHETIC_ONLY" },
      );
    }
    await emit({ type: "message_end", message: complete });
    await queue.wait();
    atMessageEnd?.(true);
  } finally {
    queue.dispose();
  }
}
