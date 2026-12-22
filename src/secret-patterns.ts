export const OPEN_CONNECTOR_TOKEN_PATTERN = /oct_[A-Za-z0-9_-]*/gi;
export const HOST_LINK_TOKEN_PATTERN = /mikan_link_[a-f0-9]+/gi;
export const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
export const TOKEN_PREFIX_PATTERN =
  /\b(gh[pousr]_|github_pat_|sk-|sk_(live|test)_|xox[a-z]-|glpat-|AIza|oct_)/i;

const KNOWN_TOKEN_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk_(?:live|test)_[A-Za-z0-9_-]{12,}\b/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{12,}\b/g,
  /\boct_[A-Za-z0-9_-]{8,}\b/gi,
  HOST_LINK_TOKEN_PATTERN,
];

export function redactKnownTokens(value: string, replacement = "[REDACTED]"): string {
  let sanitized = value;
  for (const pattern of KNOWN_TOKEN_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized.replace(BEARER_TOKEN_PATTERN, `Bearer ${replacement}`);
}
