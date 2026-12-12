export interface TokenRecord {
  token: string;
  expiresAt: number;
}

export interface StatusPageOptions extends Omit<PortalShellOptions, "body"> {
  eyebrow: string;
  title: string;
  message: string;
  tone: "ok" | "err";
  closeNote?: boolean;
}

type PortalView = "admin" | "session" | "vault";

export interface PortalShellOptions {
  activeView: PortalView;
  pageTitle: string;
  identity?: {
    primary: string;
    secondary?: string;
  };
  conversationSwitcher?: {
    currentId: string;
    options?: Array<{ id: string; label: string; running?: boolean }>;
  };
  navLinks?: Partial<Record<PortalView, string>>;
  body: string;
  extraStyles?: string;
  inlineScript?: string;
  extraHead?: string;
  bodyAttributes?: Record<string, string>;
}
