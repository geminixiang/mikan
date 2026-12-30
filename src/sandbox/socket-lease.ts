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

const maxActive = 6;
const maxWaiting = 128;
export function requestGate() {
  let active = 0;
  const waiting: (() => void)[] = [];
  return {
    async enter() {
      if (active < maxActive) {
        active++;
        return true;
      }
      if (waiting.length >= maxWaiting) return false;
      await new Promise<void>((resolve) => waiting.push(resolve));
      return true;
    },
    leave() {
      const next = waiting.shift();
      if (next) next();
      else active--;
    },
  };
}
