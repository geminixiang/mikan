import type { BlockList } from "node:net";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { TSchema } from "typebox";
import type { TurnResponder } from "../types.js";
import type { ConversationMessage } from "../../runtime/types.js";

export interface PlatformInvocation {
  readonly githubIssue?: object;
  readonly platformName: string;
  readonly blockKit?: ConversationMessage["blockKit"];
}

export interface PlatformToolPack {
  tools: ToolRegistration<TSchema>[];
  finalResponseTools?: readonly string[];
  bindRun(): void;
}

export type PlatformToolPackFactory = (
  invocation: () => PlatformInvocation | undefined,
) => PlatformToolPack;

export interface MikanToolRunContext {
  message: Pick<
    ConversationMessage,
    | "address"
    | "sessionKey"
    | "conversationKind"
    | "userId"
    | "threadTs"
    | "blockKit"
    | "githubIssue"
  >;
  responder: TurnResponder;
  platformName: string;
  runtimeWorkspaceRoot: string;
  personalWorkspace?: string;
}

export interface WebFetchToolOptions {
  blocked?: BlockList;
}
