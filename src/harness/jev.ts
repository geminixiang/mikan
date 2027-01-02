import type {
  AuthContext,
  ClassifierAnswer,
  ClassifierApi,
  ClassifierModel,
  ClassifierQuestion,
  JsonObject,
  Models,
  Usage,
} from "@earendil-works/pi-ai";
import type { JsonValue } from "@earendil-works/chord/json";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { readEnv } from "../env-manifest.js";
import { isRecord } from "../unknown-values.js";
import { recordJevOutcome } from "../observability/index.js";
import type { JevCaller } from "../observability/types.js";
import type { MikanModels } from "./models.js";

const preferredProviders = [
  "openrouter",
  "typesafe",
  "vercel-ai-gateway",
  "cloudflare-workers-ai",
  "opencode",
];
const JEV_TIMEOUT_MS = 30_000;
const JEV_MAX_RETRIES = 2;

export type JevEntry = JsonValue;

export type JevQuestion =
  | {
      type: "boolean";
      instructions: JevEntry;
      criteria?: { true?: JevEntry; false?: JevEntry };
    }
  | { type: "choice"; instructions: JevEntry; criteria: Record<string, JevEntry> }
  | { type: "score"; instructions: JevEntry; criteria: readonly JevEntry[] };

export type JevQuestions = Record<string, JevQuestion>;

type JevAnswer<QUESTION extends JevQuestion> = QUESTION extends { type: "boolean" }
  ? { type: "boolean"; probability: number }
  : Extract<ClassifierAnswer, { type: QUESTION["type"] }>;

export interface JevResult<QUESTIONS extends JevQuestions> {
  readonly answers: { [ID in keyof QUESTIONS]: JevAnswer<QUESTIONS[ID]> };
  readonly usage: {
    inputTokens: number | undefined;
    outputTokens: number | undefined;
    cost: number | undefined;
  };
  readonly spend: Usage | undefined;
  readonly model: string;
}

export class JevNotConfiguredError extends Error {
  constructor(candidates: readonly string[]) {
    super(
      `Jev has no provider with a key. Configure a key for one of ${candidates.join(", ")}, for example OPENROUTER_API_KEY.`,
    );
    this.name = "JevNotConfiguredError";
  }
}

export class JevRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JevRequestError";
  }
}

export interface EvaluateWithJevOptions {
  abortSignal?: AbortSignal;
  caller: JevCaller;
}

const mikanAuthContext: AuthContext = {
  async env(name) {
    return readEnv(name);
  },
  async fileExists() {
    return false;
  },
};

let cachedModels: Models | undefined;
let daemonModels: MikanModels | undefined;

export function useJevModels(registry: MikanModels | undefined): void {
  daemonModels = registry;
}

function models(): Models {
  if (daemonModels) return daemonModels.models;
  cachedModels ??= builtinModels({ authContext: mikanAuthContext });
  return cachedModels;
}

function jevCatalog(): ClassifierModel<ClassifierApi>[] {
  return models()
    .getModelsOfType("classifier")
    .filter((model) => /\bjev\b/i.test(model.name));
}

async function availableJev(): Promise<ClassifierModel<ClassifierApi> | undefined> {
  const registry = models();
  const catalog = jevCatalog();
  const providers = new Set([...preferredProviders, ...catalog.map((model) => model.provider)]);
  for (const provider of providers) {
    for (const model of catalog) {
      if (model.provider === provider && (await registry.getAuth(model))) return model;
    }
  }
  return undefined;
}

function text(entry: JevEntry | undefined, fallback: string): string {
  if (entry === undefined || entry === null) return fallback;
  return typeof entry === "string" ? entry : JSON.stringify(entry);
}

function toState(state: JevEntry): JsonObject {
  if (typeof state === "string") return { text: state };
  if (isRecord(state)) return state;
  return { value: state };
}

function toClassifierQuestion(question: JevQuestion): ClassifierQuestion {
  const instructions = text(question.instructions, "");
  if (question.type === "boolean") {
    return {
      type: "bool",
      instructions,
      criteria: {
        true: text(question.criteria?.true, "Yes"),
        false: text(question.criteria?.false, "No"),
      },
    };
  }
  if (question.type === "choice") {
    return {
      type: "choice",
      instructions,
      criteria: Object.fromEntries(
        Object.entries(question.criteria).map(([id, value]) => [id, text(value, id)]),
      ),
    };
  }
  if (question.criteria.length < 2) throw new Error("score questions need at least two levels");
  return {
    type: "score",
    instructions,
    criteria: question.criteria.map((level) => text(level, "")),
  };
}

function fromClassifierAnswer(answer: ClassifierAnswer): JevAnswer<JevQuestion> {
  if (answer.type === "bool") return { type: "boolean", probability: answer.probability };
  return answer;
}

export async function evaluateWithJev<const QUESTIONS extends JevQuestions>(
  state: JevEntry,
  questions: QUESTIONS,
  options: EvaluateWithJevOptions,
): Promise<JevResult<QUESTIONS>> {
  const startedAt = Date.now();
  let result: JevResult<QUESTIONS>;
  try {
    result = await requestJev(state, questions, options);
  } catch (error) {
    recordJevOutcome({
      caller: options.caller,
      status: "error",
      errorType: error instanceof Error ? error.name : "Error",
      durationMs: Date.now() - startedAt,
    });
    throw error;
  }
  recordJevOutcome({
    caller: options.caller,
    status: "ok",
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    costUsd: result.usage.cost,
    durationMs: Date.now() - startedAt,
  });

  return result;
}

async function requestJev<QUESTIONS extends JevQuestions>(
  state: JevEntry,
  questions: QUESTIONS,
  options: EvaluateWithJevOptions,
): Promise<JevResult<QUESTIONS>> {
  const model = await availableJev();
  if (!model)
    throw new JevNotConfiguredError(jevCatalog().map(({ provider, id }) => `${provider}/${id}`));

  const result = await models().classify(
    model,
    {
      state: toState(state),
      questions: Object.fromEntries(
        Object.entries(questions).map(([id, question]) => [id, toClassifierQuestion(question)]),
      ),
    },
    { signal: options.abortSignal, timeoutMs: JEV_TIMEOUT_MS, maxRetries: JEV_MAX_RETRIES },
  );
  if (result.stopReason !== "stop") {
    throw new JevRequestError(result.errorMessage ?? `Jev request ${result.stopReason}`);
  }

  const usage = {
    inputTokens: result.usage?.input,
    outputTokens: result.usage?.output,
    cost: result.usage?.cost.total,
  };
  const answers = {} as { [ID in keyof QUESTIONS]: JevAnswer<QUESTIONS[ID]> };
  for (const id of Object.keys(questions)) {
    const answer = result.answers[id];
    if (!answer) throw new JevRequestError(`Jev response missing answer for "${id}"`);
    (answers as Record<string, JevAnswer<JevQuestion>>)[id] = fromClassifierAnswer(answer);
  }

  return {
    answers,
    usage,
    spend: result.usage,
    model: result.model,
  };
}
