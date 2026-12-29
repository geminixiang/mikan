const warnings = {
  unreadable: "could not read the mint journal. Check private file access and integrity.",
  format: "the mint journal has an unsupported or invalid format.",
  deployment:
    "the mint journal belongs to a different deployment. Verify the configured issuer and MCP endpoint.",
  reconcile:
    "could not reconcile outstanding token records. Verify each record with the issuing OpenConnector operator.",
} as const;

export class MintJournalFailure extends Error {
  constructor(
    readonly reason: keyof typeof warnings,
    message: string,
  ) {
    super(message);
  }
}

export function personalStartupWarning(error: unknown): string {
  if (error instanceof MintJournalFailure) {
    return `Personal accounts are unavailable: ${warnings[error.reason]} Preserve the original state. Follow the Personal accounts guide before re-linking.`;
  }
  return "Personal accounts are unavailable. Check the OpenConnector /mcp endpoint, admin access, LINK_URL and private vault permissions.";
}

export class AccountPinRefused extends Error {
  constructor(reason: "limits" | "issuer") {
    super(
      reason === "limits"
        ? "This grant exceeds OpenConnector expectedAccounts limits. Ask the operator to check the linked accounts."
        : "Ask the operator to verify OpenConnector expectedAccounts support before using personal MCP.",
    );
  }
}
