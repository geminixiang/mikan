import type { TObject } from "typebox";
import {
  defineHostFnTool,
  type HostFnTool,
  textToolResult,
} from "../../../harness/tools/host-fn-tool.js";

export function defineGithubTool<Host, Params extends TObject>(
  definition: Omit<HostFnTool<Host, Params, string>, "unavailable">,
) {
  return defineHostFnTool<Host, Params>({
    ...definition,
    unavailable: `${definition.name} is only available in GitHub conversations.`,
    run: async (host, args) => textToolResult(await definition.run(host, args)),
  });
}
