import { launcherObservation, pinCleanIssuer } from "./issuer-pin.js";
const [root, endpoint, ...extra] = process.argv.slice(2);
if (!root || !endpoint || extra.length)
  throw Error(
    "Usage: node dist/infrastructure/pin-issuer.js PRIVATE_EMPTY_VAULT_ROOT HTTPS_MCP_ENDPOINT (verified clean launcher observation on fd 3)",
  );
pinCleanIssuer(root, endpoint, launcherObservation("3"));
