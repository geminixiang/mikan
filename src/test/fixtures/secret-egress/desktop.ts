import { issueTestLink } from "../host-links.js";
import { once, EventEmitter } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { InMemoryDesktopTokenStore } from "../../../adapters/web/desktop/index.js";
import { startWebServer } from "../../../adapters/web/server.js";
import { DesktopCommandHandler } from "../../../adapters/commands/desktop.js";
import type { CommandContext } from "../../../adapters/commands/types.js";
import { runtimeServices } from "../../runtime-services.js";
import { createWorkspace } from "../../workspace-fixture.js";
import { join } from "node:path";
import { requireWitness, seed, type Seed } from "./oracle.js";

export async function desktopFlow(root: string, seeds: Seed[]) {
  const workspace = createWorkspace({
    root: join(root, "workspace"),
    stateDir: join(root, "state"),
  });
  const address = { platform: "slack" as const, conversationId: "D1" },
    office = workspace.office(address);
  office.ensure();
  const tokenStore = new InMemoryDesktopTokenStore(issueTestLink);
  let echo = "",
    reply = "",
    forwarded = "";
  const desktop = {
    start: async () => {
      if (echo) throw Error(echo);
      return "ready" as const;
    },
    connect: () => {
      const input = new PassThrough(),
        output = new PassThrough();
      input.on("data", (b) => {
        forwarded += b.toString();
        output.end();
      });
      return {
        input,
        output,
        process: Object.assign(new EventEmitter(), { kill: () => {} }),
        close: () => {
          output.end();
        },
      };
    },
  };
  const server = startWebServer({ host: "127.0.0.1", port: 0, desktop: { tokenStore, desktop } });
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  try {
    const command = new DesktopCommandHandler();
    const info = { name: "slack", formattingGuide: "", users: [], channels: [] };
    const ctx: CommandContext = {
      platform: "slack",
      address,
      conversationId: "D1",
      platformUserId: "one",
      sessionKey: "D1",
      commandText: "/desktop",
      privateConversation: true,
      directConversation: true,
      verifiedMessage: true,
      messagingInfo: info,
      bot: {
        start: async () => {},
        stop: async () => {},
        postMessage: async () => "",
        updateMessage: async () => {},
        conversationKindOf: () => "direct",
        getMessagingInfo: () => info,
      },
      responder: {
        respondDiagnostic: async (text) => {
          reply = text;
        },
        setTyping: async () => {},
        setWorking: async () => {},
      },
      services: {
        ...runtimeServices(workspace.stateDir),
        portalBaseUrl: base,
        openDesktop: () => tokenStore.bindLaunch(async () => office.key, desktop)(undefined),
      },
    };
    await command.tryHandle(ctx);
    const url = reply.match(/http:\/\/[^\s]+/)?.[0];
    requireWitness(url, "desktop-private-reply");
    const token = new URL(url).searchParams.get("token");
    requireWitness(token, "desktop-token");
    seeds.push(seed("desktop", token));
    requireWitness((await (await fetch(url)).text()).includes("novnc/core/rfb.js"), "desktop-page");
    requireWitness((await fetch(base + "/desktop?token=invalid")).status === 404, "desktop-denied");
    async function upgrade() {
      const socket = connect(port, "127.0.0.1");
      const chunks: Buffer[] = [];
      socket.on("data", (b) => chunks.push(Buffer.from(b)));
      await once(socket, "connect");
      socket.write(
        `GET /desktop/ws?token=${token} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
      );
      await once(socket, "close");
      return Buffer.concat(chunks).toString();
    }
    await upgrade();
    requireWitness(forwarded.startsWith("GET / HTTP/1.1"), "desktop-ws-forward");
    echo = `upstream refused ${url}`;
    requireWitness((await upgrade()).startsWith("HTTP/1.1 503"), "desktop-ws-failure");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
