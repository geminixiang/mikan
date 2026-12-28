import { expect, test } from "vitest";
import { httpDispatcherSummary } from "../harness/http.js";

test.each(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"])(
  "startup reports %s without logging proxy configuration",
  (key) => {
    const env = { [key]: "https://example.invalid/private-path?demo=1" };
    expect(httpDispatcherSummary(300000, env)).toBe(
      "HTTP dispatcher: idle timeout 300000ms, proxy configured",
    );
  },
);

test("startup distinguishes direct HTTP", () => {
  expect(httpDispatcherSummary(1000, {})).toBe("HTTP dispatcher: idle timeout 1000ms, no proxy");
});
