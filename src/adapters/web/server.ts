import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import {
  handleDesktopRequest,
  handleDesktopUpgrade,
  type DesktopWebOptions,
} from "./desktop/index.js";
import type { MessagingBot } from "../../runtime/types.js";
import type { PlatformName } from "../../office/types.js";
import { resolveLinkBaseUrl } from "../../env-manifest.js";
import * as log from "../../log.js";
import { OfficeEventStore } from "../../events/index.js";
import type { EventScheduleSink } from "../../events/types.js";
import { handleAdminRequest } from "./admin/portal.js";
import type { AdminServices } from "./admin/types.js";
import type { InMemoryAdminTokenStore } from "./admin/portal.js";
import { readRawBody, requestBaseUrl } from "./portal-shell.js";
import { handleSessionViewRequest } from "./session-view/portal.js";
import type { SessionViewInteractiveOptions } from "./session-view/types.js";
import type { InMemorySessionViewTokenStore } from "./session-view/portal.js";
import type { Office, Workspace } from "../../office/types.js";
import { createGithubWebhookHandler } from "../github/webhook.js";
import type { GithubWebhookOptions } from "../github/types.js";
import { errorMessage } from "../../unknown-values.js";

interface StartWebServerOptions {
  port: number;
  host: string;
  enrollmentPage?: (req: Request) => Promise<Response>;
  sessionViewTokenStore?: InMemorySessionViewTokenStore;
  sessionViewInteractive?: SessionViewInteractiveOptions;
  adminOptions?: {
    readOffice: AdminServices["readOffice"];
    withAdminOffice: AdminServices["withAdminOffice"];
    mutateSkill: AdminServices["mutateSkill"];
    adminTokenStore: InMemoryAdminTokenStore;
    workspace: Workspace;
    officeSettings: AdminServices["officeSettings"];
    botsByPlatform?: Partial<Record<PlatformName, MessagingBot>>;
    eventScheduler?: () => EventScheduleSink | undefined;
  };
  githubWebhook?: GithubWebhookOptions;
  desktop?: DesktopWebOptions;
}

const ENROLLMENT_PATH = "/enroll/";
const ENROLLMENT_BODY_LIMIT = 16 * 1024;

async function serveEnrollmentPage(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  handlePage: (req: Request) => Promise<Response>,
): Promise<void> {
  const body =
    req.method === "POST" ? await readRawBody(req, res, ENROLLMENT_BODY_LIMIT) : undefined;
  if (body === null) return;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const response = await handlePage(
    new Request(url.href, { method: req.method, headers, body: body ?? undefined }),
  );
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}

export function startWebServer(options: StartWebServerOptions): Server {
  const adminEventStore = (office: Office) =>
    new OfficeEventStore(office, options.adminOptions?.eventScheduler?.());

  const githubWebhook = options.githubWebhook
    ? createGithubWebhookHandler(options.githubWebhook)
    : undefined;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", requestBaseUrl(req));

      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (githubWebhook && (await githubWebhook(req, res, url))) {
        return;
      }

      const adminOptions = options.adminOptions;
      if (
        adminOptions?.adminTokenStore &&
        (await handleAdminRequest(req, res, url, {
          sessionViewTokenStore: options.sessionViewTokenStore,
          adminTokenStore: adminOptions.adminTokenStore,
          portalBaseUrl: resolveLinkBaseUrl() ?? undefined,
          workspace: adminOptions.workspace,
          readOffice: adminOptions.readOffice,
          mutateSkill: adminOptions.mutateSkill,
          withAdminOffice: adminOptions.withAdminOffice,
          eventStore: adminEventStore,
          officeSettings: adminOptions.officeSettings,
          botsByPlatform: adminOptions.botsByPlatform,
        }))
      ) {
        return;
      }

      if (
        await handleSessionViewRequest(
          req,
          res,
          url,
          options.sessionViewTokenStore,
          options.sessionViewInteractive,
        )
      ) {
        return;
      }

      if (await handleDesktopRequest(req, res, url, options.desktop)) return;

      if (options.enrollmentPage && url.pathname.startsWith(ENROLLMENT_PATH)) {
        await serveEnrollmentPage(req, res, url, options.enrollmentPage);
        return;
      }

      res.writeHead(404);
      res.end();
    } catch (err) {
      log.logWarning("Web server request error", errorMessage(err));
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  });

  server.listen(options.port, options.host, () => {
    log.logInfo(`Web server listening on ${options.host}:${options.port}`);
    if (!resolveLinkBaseUrl()) {
      log.logWarning(
        "MIKAN_LINK_URL is not set — OAuth redirect_uri will be " +
          "derived from request headers (Host / X-Forwarded-*). Set " +
          "MIKAN_LINK_URL=https://your-host.example.com for production.",
      );
    }
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    Promise.resolve()
      .then(() => {
        const url = new URL(req.url ?? "/", requestBaseUrl(req));
        return handleDesktopUpgrade(req, socket, head, url, options.desktop);
      })
      .then((handled) => {
        if (!handled) socket.destroy();
      })
      .catch((err: unknown) => {
        log.logWarning("Web server upgrade error", errorMessage(err));
        socket.destroy();
      });
  });

  server.on("error", (err) => {
    log.logWarning("Web server error", err.message);
  });

  return server;
}

export function closeWebServer(server: Server, graceMs: number): Promise<void> {
  const closed = new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  server.closeIdleConnections();
  const forceClose = setTimeout(() => server.closeAllConnections(), graceMs);
  return closed.finally(() => clearTimeout(forceClose));
}
