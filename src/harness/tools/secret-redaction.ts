import type { JsonValue } from "@earendil-works/chord/json";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { ENV_MANIFEST, readEnv } from "../../env-manifest.js";
import {
  BEARER_TOKEN_PATTERN,
  HOST_LINK_TOKEN_PATTERN,
  OPEN_CONNECTOR_TOKEN_PATTERN,
} from "../../secret-patterns.js";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";

const MIN_SECRET_LENGTH = 8;

interface SecretEntry {
  label: string;
  value: string;
}

function collectSecretEntries(): SecretEntry[] {
  const entries: SecretEntry[] = [];
  for (const group of ENV_MANIFEST) {
    for (const spec of group.vars) {
      if (!spec.secret) continue;
      const value = readEnv(spec.name);
      if (!value || value.length < MIN_SECRET_LENGTH) continue;
      entries.push({ label: spec.name, value });
    }
  }
  return entries.toSorted((a, b) => b.value.length - a.value.length);
}

export function redactSecrets(
  text: string,
  secrets: SecretEntry[] = collectSecretEntries(),
): string {
  if (!text || secrets.length === 0) return text;
  let result = text;
  for (const { label, value } of secrets) {
    if (!result.includes(value)) continue;
    result = result.replaceAll(value, `[SECRET:${label}]`);
  }
  return result;
}

export function disclosePrivateReply(text: string, preview: boolean) {
  const secrets = collectSecretEntries();
  const scrubbed = redactSecrets(text, secrets)
    .replace(OPEN_CONNECTOR_TOKEN_PATTERN, "[REDACTED]")
    .replace(HOST_LINK_TOKEN_PATTERN, "[link]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [REDACTED]");
  let visible = scrubbed;
  if (preview) {
    for (const value of [...secrets.map((s) => s.value), "mikan_link_", "oct_", "Bearer "]) {
      for (let n = Math.min(value.length - 1, scrubbed.length); n > 0; n--) {
        if (
          scrubbed.endsWith(value.slice(0, n)) ||
          (value === "oct_" && scrubbed.slice(-n).toLowerCase() === value.slice(0, n))
        ) {
          visible = visible.slice(0, Math.min(visible.length, scrubbed.length - n));
          break;
        }
      }
    }
  }
  return visible;
}
export type { SecretEntry };

function redactingApi(
  api: ToolExecutionApi,
  secrets: SecretEntry[],
): { api: ToolExecutionApi; flush: () => void } {
  const keep = Math.max(...secrets.map((secret) => secret.value.length)) - 1;
  const decoder = new TextDecoder();
  let pending = "";
  const flush = () => {
    const rest = redactSecrets(pending + decoder.decode(), secrets);
    pending = "";
    if (rest) api.output(rest);
  };
  return {
    api: {
      ...api,
      outputWindow: undefined,
      retainedOutput: () => {
        flush();
        return api.retainedOutput();
      },
      output: (chunk) => {
        pending = redactSecrets(
          pending + (typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })),
          secrets,
        );
        const cut = pending.length - keep;
        if (cut <= 0) return;
        api.output(pending.slice(0, cut));
        pending = pending.slice(cut);
      },
      diagnostic: (diagnostic) => {
        api.diagnostic({ ...diagnostic, message: redactSecrets(diagnostic.message, secrets) });
      },
    },
    flush,
  };
}

export function withSecretRedaction(tool: ToolRegistration): ToolRegistration {
  const subject = tool.subject?.bind(tool);
  if (subject) {
    tool.subject = (...args) => {
      const data = subject(...args);
      const secrets = collectSecretEntries();
      if (!secrets.length) return data;
      return Object.fromEntries(
        Object.entries(data).map(([key, value]) => [
          redactSecrets(key, secrets),
          redactValue(value, secrets),
        ]),
      );
    };
  }
  const original = tool.execute.bind(tool);
  tool.execute = async (args, api, context) => {
    const secrets = collectSecretEntries();
    if (secrets.length === 0) return original(args, api, context);
    const redacting = redactingApi(api, secrets);
    let result: Awaited<ReturnType<typeof original>>;
    try {
      result = await original(args, redacting.api, context);
    } catch (error) {
      if (error instanceof Error) {
        error.message = redactSecrets(error.message, secrets);
        if (error.stack) error.stack = redactSecrets(error.stack, secrets);
      }
      throw error;
    } finally {
      redacting.flush();
    }
    if ("kind" in result) return result;
    return {
      ...result,
      output: result.output?.map((part): TextContent | ImageContent =>
        part.type === "text"
          ? Object.assign({}, part, { text: redactSecrets(part.text, secrets) })
          : part,
      ),
      structuredOutput:
        result.structuredOutput === undefined
          ? undefined
          : redactValue(result.structuredOutput, secrets),
    };
  };
  return tool;
}

function redactValue(value: JsonValue, secrets: SecretEntry[]): JsonValue {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      redactSecrets(key, secrets),
      redactValue(item, secrets),
    ]),
  );
}
