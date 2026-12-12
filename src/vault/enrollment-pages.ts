interface Page {
  expiresAt: number;
  isCurrent(): boolean;
  apiKey: boolean;
  redeem(key?: string): Promise<Response>;
}
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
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
  if (
    base.origin !== origin ||
    (base.protocol !== "https:" &&
      !(base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)))
  )
    throw new Error("Invalid enrollment origin");
  const pages = new Map<string, Page>();
  return {
    issue(page: Page) {
      for (const [id, item] of pages)
        if (item.expiresAt <= clock() || !item.isCurrent()) pages.delete(id);
      const path = `/enroll/${issueLinkToken()}`;
      pages.set(path, page);
      return origin + path;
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
      if (req.method === "GET")
        return new Response(
          `<!doctype html><meta charset=utf-8><title>Connect your account</title><p>Only open your own link.</p><form method="post">${p.apiKey ? '<label>Provider API key <input required type="password" name="apiKey" autocomplete="off"></label>' : ""}<button>Connect my account</button></form>`,
          { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
        );
      if (
        req.method !== "POST" ||
        req.headers.get("origin") !== origin ||
        req.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded"
      )
        return enrollmentResponse(403);
      pages.delete(url.pathname);
      try {
        const data = await form(req);
        if (!data || p.expiresAt <= clock() || !p.isCurrent()) return enrollmentResponse(410);
        if (p.apiKey) {
          const key = data.get("apiKey");
          if (!key?.trim() || data.size !== 1) return enrollmentResponse(400);
          return await p.redeem(key);
        }
        return data.size ? enrollmentResponse(400) : await p.redeem();
      } catch {
        return enrollmentResponse(503);
      }
    },
  };
}
