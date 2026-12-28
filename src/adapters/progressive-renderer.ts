import type { ConversationResponder, ReplaceResponseOptions } from "../runtime/types.js";
import * as log from "../log.js";
import { reportChatResponseError, splitText } from "./shared.js";
import type { ProgressiveMessageWriter, ProgressiveRendererPlatform } from "./types.js";
import { errorMessage } from "../unknown-values.js";

class ResponseState {
  source = "";
  working = true;
  streamedSource: string | null = null;
  streamUnavailable = false;
  typingInterval: ReturnType<typeof setInterval> | null = null;
  extraIds: Array<string | number> = [];
  continuationIds: Array<string | number> = [];
  shown: string | null = null;
  suggestions: readonly string[] | undefined;
  lastWriteAt = 0;
  flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(public responseId: string | null = null) {}

  stopTyping() {
    if (this.typingInterval !== null) clearInterval(this.typingInterval);
    this.typingInterval = null;
  }

  cancelFlush() {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  setWorking(working: boolean) {
    this.working = working;
    if (!working) {
      this.stopTyping();
      this.cancelFlush();
    }
  }
}

const DEFAULT_FLUSH_INTERVAL_MS = 1000;

const errorOperation = {
  respond: "respond",
  replaceResponse: "replace_response",
  finalResponse: "replace_response",
  flushResponse: "replace_response",
  respondDiagnostic: "respond_diagnostic",
  setTyping: "set_working",
  setWorking: "set_working",
  uploadFile: "respond_diagnostic",
  deleteResponse: "respond",
} as const;

class ProgressiveRenderer {
  readonly responder: ConversationResponder;
  private state: ResponseState;
  private typingFailureWarned = false;
  private readonly sanitize: (text: string) => string;
  private readonly now = Date.now;
  private readonly flushIntervalMs: number;
  private queueTail = Promise.resolve();

  constructor(private readonly platform: ProgressiveRendererPlatform) {
    this.state = new ResponseState(platform.initialResponseId ?? null);
    this.sanitize = platform.sanitize ?? ((text: string) => text);
    this.flushIntervalMs = platform.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.responder = {
      postNotice: async (text) => {
        await this.platform.post(text);
      },
      respond: (text) => this.respond(text),
      showsPartialAnswer: Boolean(platform.showsPartialAnswer || platform.stream),
      replaceResponse: (text, options) => this.replaceResponse(text, options),
      respondDiagnostic: (text, options) => this.respondDiagnostic(text, options),
      setTyping: (isTyping) => this.setTyping(isTyping),
      setWorking: (working) => this.setWorking(working),
      uploadFile: (filePath, title) => this.uploadFile(filePath, title),
      react: platform.react,
      deleteResponse: () => this.deleteResponse(),
    };
  }

  private split(text: string): string[] {
    return splitText(text, this.platform.maxLength, this.platform.formatContinuation);
  }

  private async postOrUpdate(text: string, writer: ProgressiveMessageWriter): Promise<void> {
    if (this.state.responseId !== null) return await writer.update(this.state.responseId, text);
    if (this.platform.typing?.stopOnSend) this.state.stopTyping();
    this.state.responseId = await writer.post(text);
  }

  private async postSplit(text: string, suggestions?: readonly string[]): Promise<void> {
    const [head = text, ...tail] = this.split(text);
    const lastPartWriter =
      (suggestions && this.platform.withSuggestions?.(suggestions)) || this.platform;
    await this.postOrUpdate(head, tail.length === 0 ? lastPartWriter : this.platform);
    for (const [index, part] of tail.entries()) {
      const writer = index === tail.length - 1 ? lastPartWriter : this.platform;
      const existing = this.state.continuationIds[index];
      if (existing !== undefined) {
        await writer.update(String(existing), part);
        continue;
      }
      if (this.platform.typing?.stopOnSend) this.state.stopTyping();
      const id = await writer.postExtra(part, this.state.responseId);
      if (id !== undefined && id !== null) this.state.continuationIds[index] = id;
    }
    const { continuationIds, responseId, extraIds, working } = this.state;
    if (working || !this.platform.deleteExtra || continuationIds.length <= tail.length) return;
    const surplus = new Set(continuationIds.splice(tail.length));
    const retained = new Set([responseId, ...extraIds, ...continuationIds]);
    for (const id of surplus) {
      if (id === undefined || retained.has(id)) continue;
      try {
        await this.platform.deleteExtra(id);
      } catch {
        log.logWarning(`${this.platform.label} could not remove a surplus continuation`);
      }
    }
  }

  private async stopNativeStream(): Promise<void> {
    const { streamedSource, responseId } = this.state;
    if (streamedSource === null || responseId === null || !this.platform.stream) return;
    await this.platform.stream.stop(responseId);
    this.state.streamedSource = null;
  }

  private streamFailed(error: unknown) {
    this.state.streamUnavailable = true;
    log.logWarning(
      "Native response streaming unavailable; falling back to message updates",
      errorMessage(error),
    );
  }

  private async renderRaw(
    text: string,
    operation: "render" | "replace",
    options?: { createOverflowLink?: () => string },
    canonicalText = text,
  ): Promise<string> {
    try {
      await this.postSplit(text, this.state.suggestions);
      return canonicalText;
    } catch (err) {
      if (!this.platform.handleTooLong) throw err;
      if (this.platform.isTooLongError && !this.platform.isTooLongError(err)) throw err;
      const fallback = await this.platform.handleTooLong({
        text: canonicalText,
        operation,
        options,
        responseId: this.state.responseId,
        write: (fallbackText) => this.postSplit(fallbackText),
        getResponseId: () => this.state.responseId,
      });
      return fallback.text;
    }
  }

  private streamDelta(text: string) {
    const { streamedSource, streamUnavailable } = this.state;
    if (streamUnavailable || streamedSource === null || !text.startsWith(streamedSource))
      return undefined;
    return text.slice(streamedSource.length);
  }

  private async renderFinal(text: string, options?: ReplaceResponseOptions): Promise<string> {
    const { stream } = this.platform;
    const { streamedSource, responseId, shown } = this.state;
    if (stream && streamedSource !== null && responseId !== null) {
      const delta = this.streamDelta(text);
      try {
        if (delta) await stream.append(responseId, delta);
        await this.stopNativeStream();
      } catch (err) {
        this.streamFailed(err);
        await this.stopNativeStream().catch(() => undefined);
        return this.renderRaw(text, "replace", options);
      }
      if (
        delta !== undefined &&
        !this.showsSuggestions() &&
        !this.platform.needsCanonicalRender?.(text)
      )
        return text;
    } else if ((text === shown && !this.showsSuggestions()) || (responseId === null && !text)) {
      return text;
    }
    return this.renderRaw(text, "replace", options);
  }

  private async run(
    label: keyof typeof errorOperation,
    work: (state: ResponseState) => Promise<void>,
    extra: (state: ResponseState) => Record<string, unknown> = () => ({}),
  ): Promise<void> {
    const operation = this.queueTail.then(() => work(this.state));
    const handled = operation.catch((err) => {
      log.logWarning(`${this.platform.label} ${label} error`);
      if (this.platform.responseErrorContext) {
        const details = extra(this.state);
        reportChatResponseError({
          ...this.platform.responseErrorContext(this.state.responseId),
          operation: errorOperation[label],
          extra: details,
        });
      }
      if (label === "finalResponse") throw err;
    });
    this.queueTail = handled.catch(() => undefined);
    return handled;
  }

  private async respond(text: string): Promise<void> {
    await this.run(
      "respond",
      async (state) => {
        const sanitized = this.sanitize(text);
        state.source = state.source ? `${state.source}\n${sanitized}` : sanitized;
        state.suggestions = undefined;
        state.cancelFlush();
        await this.renderView();
        if (state.responseId !== null && this.platform.logIntermediateResponses) {
          this.platform.logBotResponse?.(text, state.responseId);
        }
      },
      (state) => ({
        phase: state.responseId ? "update" : "initial_post",
        textLength: text.length,
        accumulatedLength: state.source.length,
      }),
    );
  }

  private async replaceResponse(text: string, options?: ReplaceResponseOptions): Promise<void> {
    await this.run(
      options?.final ? "finalResponse" : "replaceResponse",
      async (state) => {
        state.source = this.sanitize(text);
        state.suggestions =
          options?.final && options.suggestions?.length ? options.suggestions : undefined;
        if (options?.final) await this.finish(options);
        else await this.show(options);
      },
      (state) => ({
        textLength: text.length,
        hadExistingResponse: Boolean(state.responseId),
        final: options?.final === true,
      }),
    );
  }

  private async show(options?: ReplaceResponseOptions): Promise<void> {
    if (this.state.working && !this.state.source.trim()) return;
    const wait = this.state.lastWriteAt + this.flushIntervalMs - this.now();
    const throttled = this.state.working && wait > 0;
    if (!throttled) return await this.renderView(options);
    if (this.state.flushTimer !== null) return;
    this.state.flushTimer = setTimeout(() => {
      this.state.flushTimer = null;
      void this.run(
        "flushResponse",
        () => this.renderView(),
        () => ({ deferred: true }),
      );
    }, wait);
    this.state.flushTimer.unref?.();
  }

  private showsSuggestions(): boolean {
    return this.state.suggestions !== undefined && this.platform.withSuggestions !== undefined;
  }

  private async finish(options: ReplaceResponseOptions): Promise<void> {
    this.state.setWorking(false);
    const { display } = this.view();
    const written = await this.renderFinal(display, options);
    if (written !== display) this.state.source = written;
    this.state.shown = written;
    this.state.lastWriteAt = this.now();
    const { source, responseId } = this.state;
    if (responseId !== null) this.platform.logBotResponse?.(source, responseId);
    await this.platform.onFinish?.(source, responseId);
  }

  private view(): { prepared: string; display: string } {
    const { source, working } = this.state;
    const prepared = this.platform.prepareSource?.(source, working) ?? source;
    const display = this.platform.formatProvisional
      ? this.platform.formatProvisional(prepared, working)
      : prepared + (working ? (this.platform.workingIndicator ?? "") : "");
    return { prepared, display };
  }

  private async renderView(options?: ReplaceResponseOptions): Promise<void> {
    if (this.state.working && !this.state.source.trim()) return;
    const { prepared, display } = this.view();
    if (display === this.state.shown) return;
    try {
      await this.writeView(prepared, display, options);
    } finally {
      this.state.lastWriteAt = this.now();
    }
    this.state.shown = display;
  }

  private async writeView(
    prepared: string,
    display: string,
    options: ReplaceResponseOptions | undefined,
  ): Promise<void> {
    const { stream } = this.platform;
    const { responseId, streamedSource, working, streamUnavailable } = this.state;
    const delta = this.streamDelta(prepared);
    const canStart = responseId === null && !streamUnavailable;
    if (stream && working && (canStart || delta !== undefined)) {
      try {
        if (responseId === null) this.state.responseId = await stream.start(prepared);
        else if (delta) await stream.append(responseId, delta);
        this.state.streamedSource = prepared;
        return;
      } catch (err) {
        this.streamFailed(err);
        if (streamedSource !== null) await this.stopNativeStream().catch(() => undefined);
      }
    } else if (streamedSource !== null) await this.stopNativeStream();
    await this.renderRaw(display, "render", options, prepared);
  }

  private async respondDiagnostic(
    text: string,
    options: { style?: "muted" | "error" } = {},
  ): Promise<void> {
    await this.run(
      "respondDiagnostic",
      async (state) => {
        const ids = this.platform.postDiagnostic
          ? await this.platform.postDiagnostic(text, options, state.responseId)
          : await this.postDefaultDiagnostic(text, options);
        state.extraIds.push(...ids);
      },
      () => ({ textLength: text.length, style: options.style }),
    );
  }

  private async setTyping(isTyping: boolean): Promise<void> {
    await this.run(
      "setTyping",
      async (state) => {
        if (this.platform.setTyping)
          return await this.platform.setTyping(isTyping, state.responseId);
        const typing = this.platform.typing;
        if (!typing) return;
        if (!isTyping) return state.stopTyping();
        if (state.typingInterval !== null) return;
        const onTypingError = (err: unknown): void => {
          if (this.typingFailureWarned) return;
          this.typingFailureWarned = true;
          log.logWarning(
            `${this.platform.label} sendTyping failed (further occurrences suppressed for this session)`,
            errorMessage(err),
          );
        };
        const send = () => typing.send().catch(onTypingError);
        send();
        state.typingInterval = setInterval(send, typing.intervalMs);
      },
      () => ({ working: isTyping }),
    );
  }

  private async setWorking(working: boolean): Promise<void> {
    await this.run(
      "setWorking",
      async (state) => {
        state.setWorking(working);
        await this.platform.onWorkingChanged?.(working, state.responseId);
        if (state.responseId === null) return;
        if (!working && state.streamedSource !== null) await this.stopNativeStream();
        if (this.showsSuggestions() && state.shown === state.source) return;
        await this.renderView();
      },
      () => ({ working }),
    );
  }

  private async uploadFile(filePath: string, title?: string): Promise<void> {
    if (this.platform.uploadFile) return await this.platform.uploadFile(filePath, title);
    const note = this.platform.uploadFallbackNote?.(title ?? filePath);
    if (note === undefined) return;
    await this.run(
      "uploadFile",
      async (state) => {
        if (this.platform.typing?.stopOnSend) state.stopTyping();
        await this.platform.postExtra(note, state.responseId);
      },
      () => ({ filePath }),
    );
  }

  private async deleteResponse(): Promise<void> {
    await this.run("deleteResponse", async (state) => {
      state.stopTyping();
      state.cancelFlush();
      if (state.streamedSource !== null) await this.stopNativeStream().catch(() => undefined);
      for (const id of [...state.extraIds, ...state.continuationIds]) {
        try {
          await this.platform.deleteExtra?.(id);
        } catch {}
      }
      if (state.responseId !== null) {
        try {
          await this.platform.delete?.(state.responseId);
        } catch {}
      }
      this.state = new ResponseState();
    });
  }

  private async postDefaultDiagnostic(
    text: string,
    options: { style?: "muted" | "error" },
  ): Promise<Array<string | number>> {
    const prefix = options.style === "error" ? this.platform.errorPrefix : "";
    const ids: Array<string | number> = [];
    for (const part of this.split(this.sanitize(`${prefix}${text}`))) {
      const id = await this.platform.postExtra(part, this.state.responseId);
      if (typeof id === "string" || typeof id === "number") ids.push(id);
    }
    return ids;
  }
}

export function createProgressiveRenderer(platform: ProgressiveRendererPlatform) {
  return { responder: new ProgressiveRenderer(platform).responder };
}
