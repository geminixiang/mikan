import { registerHooks } from "node:module";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { SlackMessagingBot as ActualBot } from "../dist/adapters/slack/bot.js?fixture-original";
import {
  MikanModels as ActualModels,
  defaultModelsJsonPath,
} from "../dist/harness/models.js?fixture-original";
import "../dist/harness/http.js";

export { defaultModelsJsonPath };

const peers = new Map([
  ["D1", "U1"],
  ["D2", "U2"],
]);
const members = [
  { id: "U1", name: "alice", team_id: "T1" },
  { id: "U2", name: "bob", team_id: "T1" },
];
let sequence = 0;
function timestamp() {
  return `${Math.floor(Date.now() / 1000)}.${String(++sequence).padStart(6, "0")}`;
}
const ok = async () => ({ ok: true });
const auth = async () => ({ ok: true, user_id: "UBOT", team_id: "T1" });
const webApi = {
  auth: { test: auth },
  chat: {
    async postMessage(message) {
      process.send({ type: "reply", channel: message.channel, text: message.text });
      return { ok: true, channel: message.channel, ts: timestamp() };
    },
    postEphemeral: ok,
    update: ok,
    delete: ok,
  },
  conversations: {
    open: ok,
    list: async () => ({ ok: true, channels: [] }),
    history: async () => ({ ok: true, messages: [] }),
    replies: async () => ({ ok: true, messages: [] }),
    info: async ({ channel }) => ({
      ok: true,
      channel: { id: channel, is_im: true, user: peers.get(channel) },
    }),
  },
  users: {
    list: async () => ({ ok: true, members }),
    info: async ({ user }) => ({
      ok: true,
      user: { ...members.find((member) => member.id === user), is_bot: false, is_app_user: false },
    }),
  },
  reactions: { add: ok },
  files: { uploadV2: async () => ({ ok: true, files: [] }) },
  apiCall: ok,
};
const handlers = new Map();
const socket = {
  on(name, callback) {
    handlers.set(name, [...(handlers.get(name) ?? []), callback]);
    return socket;
  },
  async start() {},
  async disconnect() {},
};

if (!process.send) throw Error("The local Slack fixture requires a private IPC channel");
process.on("message", async ({ id, user, channel, text }) => {
  try {
    await Promise.all(
      (handlers.get("message") ?? []).map((callback) =>
        callback({
          ack: async () => {},
          body: { team_id: "T1" },
          event: { type: "message", user, channel, text, ts: timestamp(), channel_type: "im" },
        }),
      ),
    );
    process.send({ type: "delivered", id });
  } catch (error) {
    process.send({ type: "delivery-error", id, message: String(error) });
  }
});
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === "https://slack.com" && url.pathname === "/api/auth.test")
    return Response.json(await auth());
  if (url.origin === "https://slack.com" && url.pathname === "/api/assistant.threads.setStatus")
    return Response.json(await ok());
  throw Error("Local Slack fixture blocked an unexpected outbound fetch");
};

export class SlackMessagingBot extends ActualBot {
  constructor(handler, options) {
    super(handler, { ...options, socket, webApi, fetch: globalThis.fetch });
  }
}

export class MikanModels extends ActualModels {
  static create(options) {
    const models = ActualModels.create(options);
    const faux = fauxProvider();
    models.models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 4 }, () => (context) => {
        const inputs = context.messages
          .filter((entry) => entry.role === "user")
          .map((entry) =>
            typeof entry.content === "string"
              ? entry.content
              : entry.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
          );
        process.send({ type: "model-context", inputs });
        return fauxAssistantMessage(`Fixture reply: ${inputs.at(-1)}`);
      }),
    );
    return models;
  }
}

const fixture = import.meta.url;
const replaced = new Set([
  new URL("../dist/adapters/slack/bot.js", fixture).href,
  new URL("../dist/harness/models.js", fixture).href,
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return replaced.has(resolved.url) ? { ...resolved, url: fixture } : resolved;
  },
});
