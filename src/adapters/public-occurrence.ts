import type { PlatformName } from "../office/types.js";
import type { PublicInput } from "../runtime/types.js";
import type { PublicOccurrence, PublicConnection } from "./types.js";
export function connectPublicListener(
  platform: PlatformName,
  connect: PublicConnection,
  installed: () => string | null | undefined,
) {
  const records = new WeakMap<
    PublicOccurrence,
    Readonly<PublicInput & { platform: PlatformName; installation: string }>
  >();
  const bind = connect(
    Object.freeze({ lookup: (actual: PublicOccurrence) => records.get(actual) }),
  );
  return (input: PublicInput) => {
    const actual = Object.freeze({}) as PublicOccurrence;
    const installation = installed();
    if (installation) records.set(actual, Object.freeze({ ...input, platform, installation }));
    try {
      return bind(actual);
    } finally {
      records.delete(actual);
    }
  };
}
