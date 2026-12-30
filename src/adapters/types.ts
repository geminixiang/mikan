import type {
  PublishedAttachment,
  NativeChatReceipt,
  ConversationKind,
  OfficeAddress,
} from "../office/types.js";
import type { EdgeFacts, VerifiedInteraction } from "../identity/types.js";
import type {
  BindNoticeTarget,
  MessagingBot,
  MessagingEventHandler,
  FileTransport,
  FileRoute,
  PrivateDestination,
  ReplyLookup,
  PublicLookup,
} from "../runtime/types.js";
declare const occurrence: unique symbol;
export type ConfirmChatReply = (id: string) => Readonly<{ id: string; append(text: string): void }>;
export type InstallNativeChat = (
  lookup: (actual: object) => NativeChatReceipt | undefined,
) => (actual: object) => false | ((proof: object) => ReturnType<ConfirmChatReply>);

export interface NativeChatOptions<Client> {
  installIntake?: InstallNativeChat;
  installNoticeTarget?: (bind: BindNoticeTarget) => void;
  connectPublic?: PublicConnection;
  token: string;
  client?: Client;
  connectLive?: ConnectNativeSource;
}

export interface PublicOccurrence {
  readonly [occurrence]: true;
}
export type PublicConnection = (source: {
  lookup: PublicLookup<PublicOccurrence>;
}) => (actual: PublicOccurrence) => () => Promise<void>;
export interface NativeDelivery {
  prepareInstallOffer?(
    intent: Readonly<{ manager: "npm" | "uv"; directory: string; source: string }>,
    active: () => boolean,
    originOpen: () => boolean,
  ): () => Promise<void>;
  offerLogin?(url: string, service: string): Promise<void>;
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
export type NativeDisplay = Pick<
  ReturnType<MessagingBot["getMessagingInfo"]>,
  "name" | "formattingGuide" | "channels" | "users" | "showsSuggestedReplies"
>;
export interface NativeDestination extends PrivateDestination {
  confirmLogin?(
    account: string | undefined,
    version: string,
    fallback: string,
    service: string,
  ): Promise<string>;
}
export interface NativeRecovery extends FileTransport<FileRoute>, ReplyLookup<NativeDestination> {
  retired?(): boolean;
  typingRefreshMs?: number;
  maxPreviewLength?: number;
  planFinalParts?: (disclosedText: string) => string[];
  messagingInfo?: () => NativeDisplay;
  deliverSharedFailure?(
    office: string,
    thread: string | null,
    occurrence: string,
    text: string,
    topic?: "telegram-topic",
  ): Promise<void>;
}
export interface NativeSource {
  recovery?: NativeRecovery;
  evidence(actual: VerifiedInteraction): EdgeFacts | undefined;
  delivery(actual: VerifiedInteraction): NativeDelivery | undefined;
  install(receive: (actual: VerifiedInteraction) => Promise<void>): void;
}
export type ConnectNativeSource = (source: NativeSource) => void | Promise<void>;

type ChatResponseErrorOperation =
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
> & { visibleSuggestions?: readonly string[] };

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
  diagnostic?: {
    split(text: string): string[];
    post(
      part: string,
      style: "muted" | "error" | undefined,
      responseId: string | null,
    ): Promise<string | number | void>;
  };
  delete?: (id: string) => Promise<void>;
  deleteExtra?: (id: string | number) => Promise<void>;
  logBotResponse?: (text: string, id: string) => void;
  uploadFile?: (filePath: string, title?: string) => Promise<void>;
  uploadFallbackNote?: (name: string) => string;
  react?: (emoji: string) => Promise<void>;
  isRejectedWrite?: (error: unknown) => boolean;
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
