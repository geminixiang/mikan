import { cloudMcpWarning } from "../cloud-mcp-consent.js";
import { isHttpsOrLoopbackUrl } from "./private-database.js";

interface Page {
  cloudMcp?: boolean;
  expiresAt: number;
  isCurrent(): boolean;
  redeem(): Promise<Response>;
}
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; form-action 'self' https:; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
};
export function enrollmentResponse(status: number, location?: string) {
  if (location) return new Response(null, { status, headers: { ...headers, location } });
  const next =
    status === 200
      ? "Return to your original private DM. Follow the account verification instructions there; this page does not activate an account."
      : status === 503
        ? "Setup is temporarily unavailable. Ask the installation operator to check it before requesting a fresh link in your private DM."
        : status === 403 || status === 400
          ? "Setup could not be accepted. Do not send credentials in chat. Request a fresh login link in your private DM."
          : "This setup link is unavailable, expired or already used. Return to your private DM and use /login with the service name to request a fresh link.";
  return new Response(
    '<!doctype html><meta charset="utf-8"><title>Account setup</title><p>' + next + "</p>",
    { status, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
  );
}
async function form(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) return new URLSearchParams();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > 16384) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(part.value);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}
export function enrollmentPages(origin: string, clock: () => number, issueLinkToken: () => string) {
  const base = new URL(origin);
  if (base.origin !== origin || !isHttpsOrLoopbackUrl(base))
    throw new Error("Invalid enrollment origin");
  interface Offer {
    scope: string;
    state: "sending" | "ready" | "redeeming";
  }
  const pages = new Map<string, Page & { offer?: Offer }>();
  function prune() {
    for (const [id, item] of pages)
      if (item.expiresAt <= clock() || !item.isCurrent()) pages.delete(id);
  }
  return {
    issue(page: Page) {
      prune();
      const path = `/enroll/${issueLinkToken()}`;
      pages.set(path, page);
      return origin + path;
    },
    offerState(scope: string) {
      for (const item of pages.values()) {
        if (item.offer?.scope === scope && item.expiresAt > clock() && item.isCurrent())
          return item.offer.state;
      }
      return undefined;
    },
    async offer(scope: string, page: Page, send: (url: string) => Promise<void>) {
      prune();
      for (const active of pages.values()) if (active.offer?.scope === scope) return false;
      const path = `/enroll/${issueLinkToken()}`;
      const offer: Offer = { scope, state: "sending" };
      pages.set(path, { ...page, offer });
      try {
        await send(origin + path);
        if (!pages.has(path) || page.expiresAt <= clock() || !page.isCurrent())
          throw Error("Offer retired");
        offer.state = "ready";
        return true;
      } catch {
        pages.delete(path);
        throw Error("Login prompt delivery not confirmed");
      }
    },
    clear: () => pages.clear(),
    async handle(req: Request) {
      const url = new URL(req.url);
      const p = pages.get(url.pathname);
      if (!p || url.origin !== origin || url.search || url.hash || url.username || url.password)
        return enrollmentResponse(404);
      if (p.expiresAt <= clock() || !p.isCurrent()) {
        pages.delete(url.pathname);
        return enrollmentResponse(410);
      }
      if (p.offer?.state === "sending") return enrollmentResponse(503);
      if (p.offer?.state === "redeeming") return enrollmentResponse(410);
      if (req.method === "GET")
        return new Response(
          `<!doctype html><meta charset=utf-8><title>Connect your account</title><p>Only open your own link.</p>${p.cloudMcp ? `<p>${cloudMcpWarning}</p>` : ""}<form method="post"><button>Connect my account</button></form>`,
          {
            headers: {
              ...headers,
              "Referrer-Policy": "strict-origin",
              "Content-Type": "text/html; charset=utf-8",
            },
          },
        );
      if (
        req.method !== "POST" ||
        req.headers.get("origin") !== origin ||
        req.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded"
      )
        return enrollmentResponse(403);
      if (p.offer) p.offer.state = "redeeming";
      else pages.delete(url.pathname);
      try {
        const data = await form(req);
        if (p.expiresAt <= clock() || !p.isCurrent()) return enrollmentResponse(410);
        if (!data && !p.offer) return enrollmentResponse(410);
        if (!data || data.size) {
          if (p.offer) p.offer.state = "ready";
          return enrollmentResponse(400);
        }
        return await p.redeem();
      } catch {
        return enrollmentResponse(503);
      } finally {
        if (p.offer?.state === "redeeming") pages.delete(url.pathname);
      }
    },
  };
}
