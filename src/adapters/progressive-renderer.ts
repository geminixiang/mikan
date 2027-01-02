import type { ConversationResponder, ReplaceResponseOptions } from "../runtime/types.js";
import * as log from "../log.js";
import { reportChatResponseError, splitText } from "./shared.js";
import type { ProgressiveRendererPlatform } from "./types.js";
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
  private readonly unconfirmed = new Map<number | string, unknown>();
  private readonly diagnosticOffsets = new Map<string, number | null>();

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

  private async write(key: number | string, send: () => Promise<void>) {
    if (this.unconfirmed.has(key)) throw this.unconfirmed.get(key);
    try {
      await send();
    } catch (error) {
      if (!this.platform.isRejectedWrite?.(error) && !this.platform.isTooLongError?.(error))
        this.unconfirmed.set(key, error);
      throw error;
    }
  }

  private async postSplit(text: string, suggestions?: readonly string[]): Promise<void> {
    const parts = this.split(text);
    const suggested = suggestions && this.platform.withSuggestions?.(suggestions);
    for (const [index, part] of parts.entries()) {
      const writer = index === parts.length - 1 && suggested ? suggested : this.platform;
      const existing = index === 0 ? this.state.responseId : this.state.continuationIds[index - 1];
      if (existing !== undefined && existing !== null) {
        const id = String(existing);
        const prefix = `edit:${JSON.stringify(id)}:`;
        const buttons = writer === suggested ? (suggested.visibleSuggestions ?? suggestions) : [];
        await this.write(prefix + JSON.stringify([part, buttons]), () => writer.update(id, part));
        for (const key of this.unconfirmed.keys()) {
          if (typeof key === "string" && key.startsWith(prefix)) this.unconfirmed.delete(key);
        }
        continue;
      }
      if (this.platform.typing?.stopOnSend) this.state.stopTyping();
      await this.write(index, async () => {
        if (index === 0) this.state.responseId = await writer.post(part);
        else {
          const id = await writer.postExtra(part, this.state.responseId);
          if (id !== undefined && id !== null) this.state.continuationIds[index - 1] = id;
        }
      });
    }
    await this.removeSurplus(parts.length - 1);
  }

  private async removeSurplus(tailLength: number) {
    const { continuationIds, responseId, extraIds, working } = this.state;
    const remove = this.platform.deleteExtra;
    if (working || !remove) return;
    while (continuationIds.length > tailLength) {
      const id = continuationIds.at(-1);
      if (
        id !== undefined &&
        id !== responseId &&
        !extraIds.includes(id) &&
        continuationIds.indexOf(id) === continuationIds.length - 1
      )
        await this.write(`delete:${id}`, () => remove(id));
      continuationIds.pop();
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
    this.state.shown = null;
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
      if (this.state.continuationIds.length) await this.removeSurplus(this.split(text).length - 1);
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
        this.setSuggestions();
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
        this.setSuggestions(options?.final ? options.suggestions : undefined);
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

  private setSuggestions(next?: readonly string[]) {
    if (this.showsSuggestions() && !next?.length) this.state.shown = null;
    this.state.suggestions = next?.length ? next : undefined;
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
    for (const [slot, error] of this.unconfirmed) {
      if (typeof slot === "number") throw error;
    }
    if (this.state.responseId === null && this.state.continuationIds.length)
      throw Error("Previous reply cleanup is incomplete");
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
    if (display === this.state.shown) {
      if (!this.state.working && this.state.continuationIds.length)
        await this.removeSurplus(this.split(display).length - 1);
      return;
    }
    this.state.shown = null;
    try {
      await this.writeView(prepared, display, options);
    } finally {
      this.state.lastWriteAt = this.now();
    }
    this.state.shown = this.state.streamedSource ?? display;
  }

  private async writeView(
    prepared: string,
    display: string,
    options: ReplaceResponseOptions | undefined,
  ): Promise<void> {
    const { stream } = this.platform;
    const { responseId, streamedSource, working, streamUnavailable } = this.state;
    const delta = this.streamDelta(prepared);
    const canStart =
      stream &&
      working &&
      responseId === null &&
      !streamUnavailable &&
      (stream.reserve?.(prepared) ?? true);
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
      () => this.postDiagnostic(text, options),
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
        await this.write(`file:${note}`, async () => {
          await this.platform.postExtra(note, state.responseId);
        });
      },
      () => ({ filePath }),
    );
  }

  private async deleteResponse(): Promise<void> {
    await this.run("deleteResponse", async (state) => {
      state.stopTyping();
      state.cancelFlush();
      if (state.streamedSource !== null) await this.stopNativeStream().catch(() => undefined);
      state.shown = null;
      for (const key of this.diagnosticOffsets.keys()) this.diagnosticOffsets.set(key, null);
      const { deleteExtra, delete: remove } = this.platform;
      if (deleteExtra) {
        const pending = new Set<string | number>();
        for (const id of new Set([...state.extraIds, ...state.continuationIds])) {
          if (id === state.responseId) continue;
          try {
            await this.write(`delete:${id}`, () => deleteExtra(id));
          } catch {
            pending.add(id);
          }
        }
        state.extraIds = state.extraIds.filter((id) => pending.has(id));
        state.continuationIds = state.continuationIds.filter((id) => pending.has(id));
      }
      const { responseId } = state;
      if (responseId !== null && remove) {
        await this.write(`delete:${responseId}`, () => remove(responseId));
        state.responseId = null;
      }
      if (deleteExtra && (state.extraIds.length || state.continuationIds.length)) return;
      this.diagnosticOffsets.clear();
      this.state = new ResponseState();
    });
  }

  private async postDiagnostic(
    text: string,
    options: { style?: "muted" | "error" },
  ): Promise<void> {
    const prefix = options.style === "error" ? this.platform.errorPrefix : "";
    const notice = this.sanitize(`${prefix}${text}`);
    const { diagnostic } = this.platform;
    const { responseId } = this.state;
    const key = diagnostic ? JSON.stringify([responseId, options.style, notice]) : notice;
    const offset = this.diagnosticOffsets.get(key);
    if (offset === null) throw Error("Previous diagnostic cleanup is incomplete");
    await this.write(`diagnostic:${key}`, async () => {
      const parts = diagnostic ? diagnostic.split(notice) : this.split(notice);
      for (let index = offset ?? 0; index < parts.length; index++) {
        const id = diagnostic
          ? await diagnostic.post(parts[index]!, options.style, responseId)
          : await this.platform.postExtra(parts[index]!, responseId);
        if (typeof id === "string" || typeof id === "number") this.state.extraIds.push(id);
        this.diagnosticOffsets.set(key, index + 1);
      }
      this.diagnosticOffsets.delete(key);
    });
  }
}

export function createProgressiveRenderer(platform: ProgressiveRendererPlatform) {
  return { responder: new ProgressiveRenderer(platform).responder };
}
