import { Check } from "typebox/schema";
import { pinnedActionInputs } from "./pinned-action-inputs.js";

type ActionInput = Record<string, string | number | boolean | string[]>;
export function canonicalActionInput(action: string, input: unknown): ActionInput | undefined {
  if (
    !Object.hasOwn(pinnedActionInputs, action) ||
    !input ||
    Object.getPrototypeOf(input) !== Object.prototype
  )
    return undefined;
  const schema = pinnedActionInputs[action as keyof typeof pinnedActionInputs];
  const result: ActionInput = {};
  for (const name of Reflect.ownKeys(input as object).toSorted((a, b) =>
    String(a).localeCompare(String(b)),
  )) {
    if (typeof name !== "string" || !Object.hasOwn(schema.properties, name)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(input, name);
    if (!descriptor?.enumerable || !("value" in descriptor)) return undefined;
    const value: unknown = descriptor.value;
    if (
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    )
      result[name] = value;
    else if (
      Array.isArray(value) &&
      Object.getPrototypeOf(value) === Array.prototype &&
      Reflect.ownKeys(value).length === value.length + 1
    ) {
      const items: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const item: unknown = Object.getOwnPropertyDescriptor(value, String(i))?.value;
        if (typeof item !== "string") return undefined;
        items.push(item);
      }
      result[name] = items;
    } else return undefined;
  }
  for (const [field, rule] of Object.entries(schema.properties)) {
    if ("default" in rule && !Object.hasOwn(result, field)) result[field] = rule.default;
  }
  if (!Check(schema, result)) return undefined;
  return Object.fromEntries(Object.entries(result).toSorted(([a], [b]) => a.localeCompare(b)));
}
