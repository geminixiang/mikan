import type { PersonalEventWrite } from "../../events/types.js";
import type { BlockList } from "node:net";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { TSchema } from "typebox";
import type { TurnResponder } from "../types.js";
import type { ConversationMessage } from "../../runtime/types.js";

import type { SlackBlockKitScope } from "../../office/types.js";

export interface PlatformToolScope {
  readonly githubIssue?: object;
  readonly blockKit?: SlackBlockKitScope;
}

export interface PlatformInvocation extends PlatformToolScope {
  readonly platformName: string;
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
  readonly schedule?: (task: number) => PersonalEventWrite;
  message: Pick<
    ConversationMessage,
    "address" | "sessionKey" | "conversationKind" | "userId" | "threadTs"
  >;
  platformScope?: PlatformToolScope;
  responder: TurnResponder;
  platformName: string;
  runtimeWorkspaceRoot: string;
}

export interface WebFetchToolOptions {
  blocked?: BlockList;
}
