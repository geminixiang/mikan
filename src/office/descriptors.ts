import { closeSync } from "node:fs";

interface Pin {
  path: string;
  fd: number;
}
export function pinPaths<T>(setup: (held: Pin[], close: () => void) => T) {
  const held: Pin[] = [];
  const close = () => {
    for (const { fd } of held.splice(0)) closeSync(fd);
  };
  try {
    return setup(held, close);
  } catch (error) {
    close();
    throw error;
  }
}
