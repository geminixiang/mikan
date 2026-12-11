import type { PlatformName } from "../office/types.js";
import type { PublicInput } from "../runtime/public-occurrence.js";
declare const occurrence: unique symbol;
export interface PublicOccurrence {
  readonly [occurrence]: true;
}
export type PublicFacts = Readonly<PublicInput & { platform: PlatformName; installation: string }>;
type PublicLookup = (actual: PublicOccurrence) => PublicFacts | undefined;
export type PublicConnection = (source: {
  lookup: PublicLookup;
}) => (actual: PublicOccurrence) => () => Promise<void>;
export function connectPublicListener(
  platform: PlatformName,
  connect: PublicConnection,
  installed: () => string | null | undefined,
) {
  const records = new WeakMap<PublicOccurrence, PublicFacts>();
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
