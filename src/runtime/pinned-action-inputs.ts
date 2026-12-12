export const pinnedActionInputs = {
  "openai.list_models": {
    type: "object",
    properties: {},
    additionalProperties: false,
    description: "No input parameters are required for this action.",
  },
  "anthropic.list_models": {
    type: "object",
    properties: {
      before_id: {
        type: "string",
        description: "Returns models before this model identifier.",
      },
      after_id: {
        type: "string",
        description: "Returns models after this model identifier.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 1000,
        description: "The maximum number of models to return.",
      },
    },
    additionalProperties: false,
    description: "The input payload for listing Anthropic models.",
  },
  "openrouter.get_models_count": {
    type: "object",
    properties: {
      outputModalities: {
        type: "string",
        minLength: 1,
        description:
          "Filter statistics by output modality, such as text, image, audio, embeddings, or all.",
      },
    },
    additionalProperties: false,
    description: "Input parameters when getting the number of models.",
  },
  "gemini.list_models": {
    type: "object",
    properties: {
      filter_prefix: {
        type: "string",
        description: "The model name prefix to filter by.",
      },
    },
    additionalProperties: false,
    description: "The input payload for this action.",
  },
  "vercel.get_project": {
    type: "object",
    properties: {
      teamId: {
        type: "string",
        minLength: 1,
        description:
          "The Team identifier to perform the request on behalf of. Provide this or slug, not both. Defaults to the team configured on the connection.",
      },
      slug: {
        type: "string",
        minLength: 1,
        description:
          "The Team slug to perform the request on behalf of. Provide this or teamId, not both. Defaults to the team configured on the connection.",
      },
      idOrName: {
        type: "string",
        minLength: 1,
        description: "Vercel project ID or project name.",
      },
    },
    additionalProperties: false,
    required: ["idOrName"],
    description: "Vercel action input.",
    not: {
      required: ["teamId", "slug"],
    },
  },
  "sentry.list_organization_integrations": {
    type: "object",
    properties: {
      organizationIdOrSlug: {
        type: "string",
        minLength: 1,
        description:
          "The Sentry organization id or slug whose installed integrations should be listed.",
      },
      providerKey: {
        type: "string",
        minLength: 1,
        description: "Optional provider key filter such as slack, github, or jira.",
      },
      includeConfig: {
        type: "boolean",
        description: "Whether to ask Sentry to include expanded third-party configuration details.",
      },
      features: {
        type: "array",
        items: {
          type: "string",
          minLength: 1,
        },
        description: "Optional provider feature filters such as alert-rule or issue-sync.",
      },
    },
    additionalProperties: false,
    required: ["organizationIdOrSlug"],
    description: "The input payload for listing installed Sentry integrations.",
  },
  "gmail.get_profile": {
    type: "object",
    properties: {
      userId: {
        type: "string",
        description: "Gmail user ID. Omit to use the connected mailbox.",
      },
    },
    additionalProperties: false,
    description: "The input payload for this action.",
  },
  "googlecalendar.list_calendars": {
    type: "object",
    properties: {
      maxResults: {
        type: "integer",
        minimum: 1,
        maximum: 250,
        description: "Maximum calendar list entries to return.",
      },
      pageToken: {
        type: "string",
        description: "Page token.",
      },
      syncToken: {
        type: "string",
        description: "Incremental sync token.",
      },
      showHidden: {
        type: "boolean",
        description: "Include hidden calendars.",
      },
      showDeleted: {
        type: "boolean",
        description: "Include deleted calendars.",
      },
      minAccessRole: {
        type: "string",
        description: "Minimum access role.",
      },
    },
    additionalProperties: false,
    description: "The input payload for this action.",
  },
  "googledrive.drives.list": {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      q: {
        type: "string",
        description: "A query string to filter the shared drives.",
      },
      pageSize: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "The maximum number of shared drives to return per page (1–100).",
      },
      pageToken: {
        type: "string",
        minLength: 1,
        description: "The token for continuing a previous list request on the next page.",
      },
      useDomainAdminAccess: {
        type: "boolean",
        description: "Issue the request as a domain administrator.",
      },
    },
    additionalProperties: false,
  },
  "google_bigquery.list_projects": {
    type: "object",
    properties: {
      maxResults: {
        type: "integer",
        minimum: 1,
        description: "The maximum number of results to return.",
      },
      pageToken: {
        type: "string",
        minLength: 1,
        description: "The opaque page token returned by a previous BigQuery response.",
      },
    },
    additionalProperties: false,
    description: "The input payload for this action.",
  },
  "github.get_repository": {
    type: "object",
    properties: {
      owner: {
        type: "string",
        minLength: 1,
      },
      repo: {
        type: "string",
        minLength: 1,
      },
    },
    additionalProperties: false,
    required: ["owner", "repo"],
  },
  "cloudflare_worker.list_workers": {
    type: "object",
    properties: {
      accountId: {
        type: "string",
        minLength: 1,
        description:
          "The Cloudflare account ID. Omit this when the connection can uniquely determine the account. This field is required for multi-account OAuth connections; use list_accounts to find an accessible account ID.",
      },
      page: {
        type: "integer",
        minimum: 1,
        description: "The result page number.",
      },
      perPage: {
        type: "integer",
        minimum: 1,
        description: "The page size.",
      },
      order: {
        type: "string",
        enum: ["asc", "desc"],
        description: "The sort direction.",
      },
      orderBy: {
        type: "string",
        minLength: 1,
        description: "The field to order by.",
      },
    },
    additionalProperties: false,
    description: "The input payload for this action.",
  },
} as const;
