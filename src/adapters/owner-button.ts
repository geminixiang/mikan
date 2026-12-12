export const OWNER_BUTTON_PREFIX = "mikan:";
export interface OwnerButton {
  actionId: string;
  value: string;
}
export function nativeButtonValue({ actionId, value }: OwnerButton) {
  if (!/^[\w-]{1,24}$/.test(actionId) || !/^[\w-]{32}$/.test(value))
    throw new Error("Invalid owner button");
  return `${OWNER_BUTTON_PREFIX}${actionId}:${value}`;
}
export function nativeOwnerButton(value: string): OwnerButton | undefined {
  const match = /^mikan:([\w-]{1,24}):([\w-]{32})$/.exec(value);
  return match ? { actionId: match[1]!, value: match[2]! } : undefined;
}
