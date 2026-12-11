import type { PlatformName } from "../../../office/types.js";
import type { TokenRecord } from "../types.js";

export interface DesktopToken extends TokenRecord {
  platform: PlatformName;
  platformUserId: string;
  containerKey: string;
}
