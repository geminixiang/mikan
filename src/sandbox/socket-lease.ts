import type { Socket } from "node:net";

export function bindSocketLifetime(socket: Socket, signal: AbortSignal) {
  const close = () => socket.destroy();
  if (signal.aborted) {
    close();
    return undefined;
  }
  signal.addEventListener("abort", close, { once: true });
  socket.once("close", () => signal.removeEventListener("abort", close));
  socket.on("error", close);
  socket.setTimeout(150_000, close);
  return close;
}
