import type { Usage } from "@earendil-works/pi-ai";
import type { UsageState } from "@earendil-works/pi-durable";

export function createEmptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function addUsage(total: Usage, usage: Usage, previous?: Usage): void {
  const input = previous ? usage.input - previous.input : usage.input;
  const output = previous ? usage.output - previous.output : usage.output;
  const cacheRead = previous ? usage.cacheRead - previous.cacheRead : usage.cacheRead;
  const cacheWrite = previous ? usage.cacheWrite - previous.cacheWrite : usage.cacheWrite;
  total.input += input;
  total.output += output;
  total.cacheRead += cacheRead;
  total.cacheWrite += cacheWrite;
  total.totalTokens += input + output + cacheRead + cacheWrite;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
    total.cost[key] += previous ? usage.cost[key] - previous.cost[key] : usage.cost[key];
  }
  for (const key of ["cacheWrite1h", "reasoning"] as const) {
    const value = usage[key];
    if (value === undefined || value === previous?.[key]) continue;
    const delta = previous ? value - (previous[key] ?? 0) : value;
    total[key] = (total[key] ?? 0) + delta;
  }
}

export function sumUsageState(state: UsageState): Usage {
  const total = createEmptyUsage();
  for (const usage of [...Object.values(state.models), ...Object.values(state.tools)]) {
    addUsage(total, usage);
  }
  return total;
}
