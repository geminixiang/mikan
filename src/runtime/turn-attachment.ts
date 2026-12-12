export function validateAttachment(content: Uint8Array, filename: string) {
  if (
    !(content instanceof Uint8Array) ||
    typeof filename !== "string" ||
    !filename ||
    filename === "." ||
    filename === ".." ||
    /[\\/\0:]/.test(filename)
  )
    throw new Error("Invalid turn attachment");
}
