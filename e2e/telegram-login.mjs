import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "grammy") return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  },
});

export const InputFile = Blob;
export class Bot {
  api = {
    getMe: async () => ({ id: 42, username: "example_bot" }),
    setMyCommands: async () => true,
    sendMessage: async (chat, text) => {
      console.log("DM reply:", chat, text);
      return { message_id: 3, chat: { id: Number(chat), type: "private" } };
    },
  };
  command() {}
  catch() {}
  on(filter, handler) {
    if (filter === "message") this.receive = handler;
  }
  async start() {
    const message = {
      date: Math.ceil(Date.now() / 1000),
      message_id: 1,
      text: "/login",
      from: { id: 7, is_bot: false, first_name: "Example" },
      chat: { id: 7, type: "private" },
    };
    await this.receive({ message, update: { message, update_id: 2 } });
    process.kill(process.pid, "SIGTERM");
  }
  async stop() {}
}
