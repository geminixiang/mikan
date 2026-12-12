import type { BlockList } from "node:net";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { TSchema } from "typebox";
import type { TurnResponder } from "../types.js";
import type { ConversationMessage } from "../../runtime/types.js";

interface PlatformToolRunContext {
  conversationId: string;
  platformName: string;
  blockKit?: ConversationMessage["blockKit"];
}

export interface PlatformToolPack {
  tools: ToolRegistration<TSchema>[];
  finalResponseTools?: readonly string[];
  bindRun(ctx: PlatformToolRunContext): void;
}

export type PlatformToolPackFactory = () => PlatformToolPack;

export interface MikanToolRunContext {
  message: Pick<
    ConversationMessage,
    "address" | "sessionKey" | "conversationKind" | "userId" | "threadTs" | "blockKit"
  >;
  responder: TurnResponder;
  platformName: string;
  runtimeWorkspaceRoot: string;
}

export interface WebFetchToolOptions {
  blocked?: BlockList;
}
