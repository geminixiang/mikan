import { selfSigned } from "./relay-leaf.js";
const hosts = [
  "github.com",
  "api.github.com",
  "uploads.github.com",
  "raw.githubusercontent.com",
] as const;

export function createGithubLeaf(now = new Date()) {
  const end = new Date(now);
  end.setUTCFullYear(end.getUTCFullYear() + 5);
  return selfSigned(hosts, "mikan GitHub egress", now, end);
}
export function createRelayLeaf(host: string, now = new Date()) {
  const end = new Date(now);
  end.setUTCDate(end.getUTCDate() + 1);
  return selfSigned([host], "mikan install relay", now, end);
}
