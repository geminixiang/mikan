const output = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write = () => true;
globalThis.say = (record) => output(JSON.stringify(record) + "\n");
function fail(error) {
  const line = /fixture.ts:(\d+)/.exec(String(error?.stack))?.[1];
  globalThis.say({
    code: [
      "ERR_MODULE_NOT_FOUND",
      "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
      "ERR_ASSERTION",
      "ENOENT",
      "EPERM",
    ].includes(error?.code)
      ? error.code
      : "other",
    failed: true,
    at: Array.from(String(error?.stack).matchAll(/(lab.mjs|public.mjs|tls.mjs):(\d+)/g), (m) => [
      m[1],
      Number(m[2]),
    ]),
    line: line ? Number(line) : null,
  });
  process.exit(1);
}
process.on("uncaughtException", fail);
await import("./fixture.ts").catch(fail);
