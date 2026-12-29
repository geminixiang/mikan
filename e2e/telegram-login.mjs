import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "grammy") return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  },
});

export { GrammyError } from "grammy";
export const InputFile = Blob;
export class Api {
  config = { use() {} };
  answered = new Set();
  sendMessage = async (chat, text) => {
    console.log("DM reply:", chat, text);
    if (String(text).includes("First answer")) this.answered.add(String(chat));
    if (this.answered.size === 2) process.kill(process.pid, "SIGTERM");
    return { message_id: 3, chat: { id: Number(chat), type: "private" } };
  };
}
export class Bot {
  api = {
    ...new Api(),
    getMe: async () => ({ id: 42, username: "example_bot" }),
    setMyCommands: async () => true,
    getChat: async (id) => ({ id: Number(id), type: "private" }),
    sendChatAction: async () => true,
    setMessageReaction: async () => true,
    editMessageText: async (chat, id, text) => this.api.sendMessage(chat, text),
    sendRichMessage: async (chat, text) => this.api.sendMessage(chat, JSON.stringify(text)),
  };
  command() {}
  catch() {}
  on(filter, handler) {
    if (filter === "message") this.receive = handler;
  }
  async start() {
    const firstDM = Boolean(process.env.MIKAN_TEST_SANDBOX_IMAGE);
    const first = Date.now();
    for (const id of firstDM ? [first, first + 1] : [7]) {
      const message = {
        date: Math.ceil(Date.now() / 1000),
        message_id: 1,
        text: firstDM ? "first question" : "/login",
        from: { id, is_bot: false, first_name: "Example" },
        chat: { id, type: "private" },
      };
      await this.receive({ message, update: { message, update_id: id } });
    }
    if (!firstDM) process.kill(process.pid, "SIGTERM");
  }
  async stop() {}
}
