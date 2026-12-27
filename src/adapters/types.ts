import type {
  PublishedAttachment,
  IncomingAttachment,
  SavedAttachments,
  ConversationKind,
  OfficeAddress,
  PlatformName,
} from "../office/types.js";
import type { MessagingBot, MessagingEventHandler } from "../runtime/types.js";

import type { EdgeFacts, VerifiedInteraction } from "../identity/types.js";
import type { PrivateReplyPresentation, PublicInput } from "../runtime/types.js";
declare const occurrence: unique symbol;
export interface NativeChatMessage {
  attachments?: {
    items: readonly IncomingAttachment[];
    bind(read: () => Promise<SavedAttachments>): void;
  };
  sessionKey?: string;
  nativeId: string;
  channel: string;
  direct: boolean;
  peer?: string;
  ts: string;
  text: string;
  user: string;
  userName?: string;
  date: string;
  thread?: string;
  files: readonly string[];
}
export type ConfirmChatReply = (id: string) => Readonly<{ id: string; append(text: string): void }>;
export type InstallNativeChat = (
  lookup: (actual: object) =>
    | (NativeChatMessage & {
        installation: string;
        replyId(proof: object): string | undefined;
        active(): boolean;
      })
    | undefined,
) => (actual: object) => false | ((proof: object) => ReturnType<ConfirmChatReply>);

export interface PublicOccurrence {
  readonly [occurrence]: true;
}
type PublicFacts = Readonly<PublicInput & { platform: PlatformName; installation: string }>;
type PublicLookup = (actual: PublicOccurrence) => PublicFacts | undefined;
export type PublicConnection = (source: {
  lookup: PublicLookup;
}) => (actual: PublicOccurrence) => () => Promise<void>;
export interface NativeDelivery {
  offerInstall?(
    intent: Readonly<{ manager: "npm" | "uv"; directory: string; source: string }>,
    active: () => boolean,
    originOpen: () => boolean,
  ): Promise<void>;
  offerGitHubLogin?(url: string): Promise<void>;
  ephemeral?(text: string): Promise<void>;
  replyWithButton?(
    text: string,
    button: Readonly<{ actionId: string; value: string }>,
  ): Promise<Readonly<{ channel: string; message: string }>>;
  text: string;
  thread: string | null;
  hasAttachments?: boolean;
  materialize(): Promise<readonly { name: string; workspaceFile: string }[] | undefined>;
  reply(
    text: string,
    confirm?: (ref: { channel: string; message: string }) => void,
    refused?: () => void,
  ): Promise<void>;
}
export type WorkSignal = "typing" | "idle" | "acknowledge" | "queued";
export interface PrivateStream {
  reserve(): boolean;
  start(
    text: string,
    active: () => boolean,
  ): Promise<{ message: string; append(text: string): Promise<void> }>;
  stop(confirmed: string): Promise<void>;
}
export type NativeDisplay = Pick<
  ReturnType<MessagingBot["getMessagingInfo"]>,
  "name" | "formattingGuide" | "channels" | "users" | "showsSuggestedReplies"
>;
export interface NativeRecovery {
  retired?(): boolean;
  typingRefreshMs?: number;
  maxPreviewLength?: number;
  planFinalParts?: (disclosedText: string) => string[];
  messagingInfo?: () => NativeDisplay;
  locateFile?(target: {
    office: string;
    thread: string | null;
    occurrence: string | null;
    peer: string;
    kind: "direct" | "shared";
  }): Promise<
    ((content: Uint8Array, filename: string, title?: string) => Promise<void>) | undefined
  >;
  deliverSharedFailure?(
    office: string,
    thread: string | null,
    occurrence: string,
    text: string,
    topic?: "telegram-topic",
  ): Promise<void>;

  platform: string;
  installation: string;
  locate(
    office: string,
    thread: string | null,
    occurrence: string,
  ): Promise<
    | (PrivateReplyPresentation & {
        peer: string;
        reply: NativeDelivery["reply"];
        confirmGitHub?(account: string, version: string, fallback: string): Promise<string>;
      })
    | undefined
  >;
}
export interface NativeSource {
  recovery?: NativeRecovery;
  evidence(actual: VerifiedInteraction): EdgeFacts | undefined;
  delivery(actual: VerifiedInteraction): NativeDelivery | undefined;
  install(receive: (actual: VerifiedInteraction) => Promise<void>): void;
}
export type ConnectNativeSource = (source: NativeSource) => void | Promise<void>;

export type ChatResponseErrorOperation =
  | "respond"
  | "replace_response"
  | "respond_diagnostic"
  | "set_working";

export interface ChatResponseErrorContext {
  platform: string;
  conversationId: string;
  messageId: string;
  sessionKey: string;
  conversationKind: string;
  operation: ChatResponseErrorOperation;
  channelId?: string;
  chatId?: number;
  responseMessageId?: string | number | null;
  threadTs?: string;
  replyTargetId?: string;
  replyToId?: number | null;
  isThreaded?: boolean;
  extra?: Record<string, unknown>;
}

export type ChatResponseErrorReporter = (
  err: unknown,
  operation: ChatResponseErrorOperation,
  extra?: Record<string, unknown>,
) => void;

export interface RetryOptions {
  isRateLimited: (err: Error) => boolean;
  maxAttempts?: number;
  baseDelayMs?: number;
}

export interface ResolveStopTargetInput {
  handler: MessagingEventHandler;
  address: OfficeAddress;
  sessionKey?: string;
}

export interface HandleTooLongInput {
  text: string;
  operation: "render" | "replace";
  options: { createOverflowLink?: () => string } | undefined;
  responseId: string | null;
  write: (text: string) => Promise<void>;
  getResponseId: () => string | null;
}

interface ProgressiveStreamTransport {
  start(text: string): Promise<string>;
  append(messageId: string, delta: string): Promise<void>;
  stop(messageId: string): Promise<void>;
}

export type ProgressiveMessageWriter = Pick<
  ProgressiveRendererPlatform,
  "post" | "update" | "postExtra"
>;

export interface ProgressiveRendererPlatform {
  label: string;
  maxLength: number;
  flushIntervalMs?: number;
  initialResponseId?: string | null;
  formatContinuation: (partNum: number) => string;
  errorPrefix: string;
  sanitize?: (text: string) => string;
  workingIndicator?: string;
  formatProvisional?: (text: string, working: boolean) => string;
  prepareSource?: (text: string, working: boolean) => string;
  onWorkingChanged?: (working: boolean, responseId: string | null) => Promise<void>;
  setTyping?: (isTyping: boolean, responseId: string | null) => Promise<void>;
  onFinish?: (text: string, responseId: string | null) => void | Promise<void>;
  logIntermediateResponses?: boolean;
  showsPartialAnswer?: boolean;
  stream?: ProgressiveStreamTransport;
  needsCanonicalRender?: (text: string) => boolean;
  typing?: {
    send: () => Promise<unknown>;
    intervalMs: number;
    stopOnSend?: boolean;
  };
  responseErrorContext?: (
    responseId: string | null,
  ) => Omit<ChatResponseErrorContext, "operation" | "extra">;
  post: (text: string) => Promise<string>;
  update: (id: string, text: string) => Promise<void>;
  postExtra: (text: string, responseId: string | null) => Promise<string | number | void>;
  withSuggestions?: (suggestions: readonly string[]) => ProgressiveMessageWriter;
  postDiagnostic?: (
    text: string,
    options: { style?: "muted" | "error" },
    responseId: string | null,
  ) => Promise<Array<string | number>>;
  delete?: (id: string) => Promise<void>;
  deleteExtra?: (id: string | number) => Promise<void>;
  logBotResponse?: (text: string, id: string) => void;
  uploadFile?: (filePath: string, title?: string) => Promise<void>;
  uploadFallbackNote?: (name: string) => string;
  react?: (emoji: string) => Promise<void>;
  isTooLongError?: (err: unknown) => boolean;
  handleTooLong?: (input: HandleTooLongInput) => Promise<{ text: string; prefixLength?: number }>;
}

export type MessageIntakeOutcome = "magic-word" | "not-triggered" | "rejected-busy" | "enqueued";

export type QueueAdmission = "started" | "waiting" | "closed";

export interface MagicWordIntakeOptions {
  text?: string;
  addressed: boolean;
  scopeFallback: "top-level" | "always" | "never";
}

export interface MessageIntakeOptions<TEvent extends NativeEvent> {
  eventBase: TEvent;
  addressed: boolean;
  magicWord: MagicWordIntakeOptions;
  replyToParentMessage?(text: string): Promise<string>;
  busyPolicy: "queue" | "reject";
  processAttachments: () => Promise<PublishedAttachment[]>;
  queueKey: string;
  enqueue: (queueKey: string, work: () => Promise<void>) => QueueAdmission;
  react?: (emoji: string) => Promise<void>;
  handler: MessagingEventHandler;
  bot: MessagingBot;
  commitPublic?: () => Promise<void>;
  deferAttachmentsUntilRun?: boolean;
}

export interface MarkdownTable<Cell = string> {
  headers: Cell[];
  rows: Cell[][];
  startLine: number;
  endLine: number;
}

export interface NativeEvent {
  type: string;
  address: OfficeAddress;
  conversationKind: ConversationKind;
  ts: string;
  thread_ts?: string;
  sessionKey?: string;
  user: string;
  userName?: string;
  text: string;
  attachments?: PublishedAttachment[];
}
