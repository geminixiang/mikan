import { AsyncLocalStorage } from "node:async_hooks";
import { JEV_TOOL } from "./tools/jev.js";
import type { OfficeAddress } from "../office/types.js";
import * as log from "../log.js";
import { errorMessage, isRecord } from "../unknown-values.js";
import type { HarnessEvent, RunEvent, RunEventListener } from "./types.js";

export function toolLabel(args: unknown, toolName: string): string {
  const label = isRecord(args) && typeof args.label === "string" ? args.label.trim() : "";
  return label || toolName;
}

function toolDisplayLabel(toolName: string, args: unknown): string {
  const text = toolLabel(args, toolName);
  if (toolName === JEV_TOOL && text !== toolName) {
    return `${toolName} · ${text}`;
  }
  return text;
}

function toolResultContentText(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || !("content" in result)) return undefined;
  const content = (result as { content: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  const textParts = (content as Array<{ type?: string; text?: string }>)
    .filter((part) => part.type === "text" && part.text)
    .map((part) => part.text);
  return textParts.length > 0 ? textParts.join("\n") : undefined;
}

export function toolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  return toolResultContentText(result) ?? JSON.stringify(result);
}

type AssistantMessageEvent = Extract<HarnessEvent, { type: "message_end" }>["message"];

function assistantMessageParts(message: Extract<AssistantMessageEvent, { role: "assistant" }>): {
  thinking: string[];
  text: string;
  callsTools: boolean;
} {
  const thinking: string[] = [];
  const text: string[] = [];
  let callsTools = false;
  for (const part of message.content) {
    if (part.type === "thinking") thinking.push(part.thinking);
    else if (part.type === "text") text.push(part.text);
    else if (part.type === "toolCall") callsTools = true;
  }
  return { thinking, text: text.join("\n"), callsTools };
}

export function toRunEvent(event: HarnessEvent): RunEvent | undefined {
  switch (event.type) {
    case "tool_execution_start":
      return {
        type: "tool_started",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        label: toolDisplayLabel(event.toolName, event.args),
      };
    case "tool_execution_end":
      return {
        type: "tool_ended",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        resultText: toolResultText(event.result),
      };
    case "text_delta":
      return event.delta ? { type: "assistant_delta", delta: event.delta } : undefined;
    case "message_end":
      return event.message.role === "assistant"
        ? { type: "assistant_message", ...assistantMessageParts(event.message) }
        : undefined;
    case "compaction_start":
      return { type: "compaction_started" };
    case "auto_retry_start":
      return { type: "retry_started", attempt: event.attempt, maxAttempts: event.maxAttempts };
    case "budget_exceeded":
      return {
        type: "budget_exceeded",
        reason: event.reason,
        llmCalls: event.llmCalls,
        durationMs: event.durationMs,
      };
    default:
      return undefined;
  }
}

function runScopeKey(address: OfficeAddress, sessionKey: string): string {
  return JSON.stringify([address.platform, address.conversationId, sessionKey]);
}

export class RunEventHub {
  private readonly listeners = new Map<string, Set<RunEventListener>>();

  subscribe(address: OfficeAddress, sessionKey: string, listener: RunEventListener): () => void {
    const key = runScopeKey(address, sessionKey);
    const scoped = this.listeners.get(key) ?? new Set<RunEventListener>();
    scoped.add(listener);
    this.listeners.set(key, scoped);
    return () => {
      scoped.delete(listener);
      if (scoped.size === 0 && this.listeners.get(key) === scoped) this.listeners.delete(key);
    };
  }

  private readonly execution = new AsyncLocalStorage<object>();
  async withPublisher<T>(
    address: OfficeAddress,
    sessionKey: string,
    run: (emit: RunEventListener) => Promise<T>,
  ): Promise<T> {
    const key = runScopeKey(address, sessionKey),
      owner = {},
      execution = this.execution;
    let active = true;
    const publish = this.dispatch.bind(this, key);
    try {
      return await execution.run(owner, () =>
        run(function (event) {
          if (arguments.length === 1 && active && execution.getStore() === owner) publish(event);
        }),
      );
    } finally {
      active = false;
    }
  }
  publish(address: OfficeAddress, sessionKey: string, event: RunEvent): void {
    this.dispatch(runScopeKey(address, sessionKey), event);
  }
  private dispatch(key: string, event: RunEvent) {
    const scoped = this.listeners.get(key);
    if (!scoped) return;
    for (const listener of scoped) {
      try {
        listener(event);
      } catch (error) {
        log.logWarning("Run event listener failed", errorMessage(error));
      }
    }
  }
}
