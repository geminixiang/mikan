export const pinnedProviderAuth: Readonly<Record<string, readonly string[]>> = {
  openai: ["api_key"],
  anthropic: ["api_key"],
  openrouter: ["api_key"],
  gemini: ["api_key"],
  vercel: ["api_key"],
  sentry: ["oauth2"],
  gmail: ["oauth2", "custom_credential"],
  googlecalendar: ["oauth2", "custom_credential"],
  googledrive: ["oauth2", "custom_credential"],
  google_bigquery: ["oauth2", "custom_credential"],
  github: ["oauth2", "api_key"],
  cloudflare_worker: ["custom_credential", "oauth2"],
};
