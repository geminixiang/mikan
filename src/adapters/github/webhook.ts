import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as log from "../../log.js";
import type { GithubWebhookOptions } from "./types.js";

export const GITHUB_WEBHOOK_PATH = "/github/webhook";

const ACTIVITY_EVENTS = new Set([
  "issues",
  "issue_comment",
  "pull_request",
  "pull_request_review_comment",
]);

const MAX_REMEMBERED_DELIVERIES = 1000;

const MAX_BODY_BYTES = 1024 * 1024;

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function verifyWebhookSignature(
  secret: string,
  body: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  const received = signatureHeader.slice("sha256=".length);
  if (received.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(received, "utf-8"), Buffer.from(expected, "utf-8"));
}

export type GithubWebhookHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
) => Promise<boolean>;

export function createGithubWebhookHandler(options: GithubWebhookOptions): GithubWebhookHandler {
  const seen = new Set<string>();
  return async (req, res, url) => {
    if (url.pathname !== GITHUB_WEBHOOK_PATH) return false;
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return true;
    }
    const body = await readBody(req);
    if (body === null) {
      res.writeHead(413).end();
      return true;
    }
    const header = req.headers["x-hub-signature-256"];
    const signature = typeof header === "string" ? header : undefined;
    if (!verifyWebhookSignature(options.secret, body, signature)) {
      log.logWarning("GitHub webhook: rejected delivery with bad or missing signature");
      res.writeHead(401).end();
      return true;
    }

    const event = req.headers["x-github-event"];
    if (event === "ping") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return true;
    }
    res.writeHead(202).end();
    if (typeof event !== "string" || !ACTIVITY_EVENTS.has(event)) return true;
    const guid = req.headers["x-github-delivery"];
    if (typeof guid !== "string" || !guid.trim() || seen.has(guid)) return true;
    seen.add(guid);
    if (seen.size > MAX_REMEMBERED_DELIVERIES) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body.toString("utf-8"));
    } catch {
      log.logWarning(`GitHub webhook: ignoring ${event} delivery with a malformed body`);
      return true;
    }
    options.onDelivery({ guid, event, payload });
    return true;
  };
}
