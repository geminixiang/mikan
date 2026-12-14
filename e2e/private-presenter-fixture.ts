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
  budgetStop = false,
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
      isError: budgetStop,
      durationMs: 6000,
      result: { content: [{ type: "text", text: "fixture-private-result" }] },
    });
    await queue.wait();
    await emit({ type: "tool_execution_start", toolCallId: "list-one", toolName: "ls", args: {} });
    await queue.wait();
    await emit({
      type: "tool_execution_start",
      toolCallId: "review",
      toolName: "read",
      args: { label: budgetStop ? "Review totals oct_RUNNING mikan_link_b2c3" : "Review totals" },
    });
    await queue.wait();
    if (budgetStop) {
      await emit({
        type: "budget_exceeded",
        reason: "call limit",
        tokens: 100,
        costUsd: 0,
        llmCalls: 2,
        durationMs: 7000,
      });
      await queue.wait();
      return;
    }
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
