import { registerHooks } from "node:module";
import "./telegram-login.mjs";

registerHooks({
  resolve(name, context, next) {
    if (name === "@clack/prompts") return { url: import.meta.url, shortCircuit: true };
    return next(name, context);
  },
});
Object.defineProperty(process.stdin, "isTTY", { value: true });
export const intro = console.log,
  outro = console.log,
  log = { info: console.log },
  isCancel = () => false;
export const confirm = async () => true;
export const select = async ({ message, options }) => {
  const choice = { Platform: "Telegram", Provider: "Anthropic", "Sandbox image": "Another image" }[
    message
  ];
  return options.find(({ label }) => label.startsWith(choice)).value;
};
export const password = async ({ message }) => {
  if (message.startsWith("TELEGRAM_BOT_TOKEN")) return "42:example";
  if (message.startsWith("ANTHROPIC_API_KEY")) return "example-saved-key#literal";
  throw Error("Unexpected password prompt");
};
export const text = async () => process.env.MIKAN_TEST_SANDBOX_IMAGE;

async function model(input, init) {
  const request = new Request(input, init);
  if (
    request.headers.get("x-api-key") !== "example-saved-key#literal" ||
    !(await request.text()).includes("first question")
  )
    throw Error("Expected the saved model key and DM prompt");
  console.log("Model received first DM with saved key");
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_example",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "First answer" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
Object.defineProperty(globalThis, "fetch", { get: () => model, set: () => {} });
