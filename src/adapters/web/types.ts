export interface TokenRecord {
  token: string;
  expiresAt: number;
}

export interface PortalErrorOptions extends Omit<PortalShellOptions, "body"> {
  eyebrow: string;
  title: string;
  message: string;
}

type PortalView = "admin" | "session" | "vault";

export interface PortalShellOptions {
  activeView: PortalView;
  pageTitle: string;
  identity?: {
    primary: string;
    secondary?: string;
  };
  body: string;
  extraStyles?: string;
  inlineScript?: string;
  bodyAttributes?: Record<string, string>;
}
