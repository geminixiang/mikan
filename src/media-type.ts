import { MIMEType } from "node:util";

export function mediaType(value: string | null | undefined) {
  if (!value) return;
  try {
    return new MIMEType(value);
  } catch {
    return;
  }
}
