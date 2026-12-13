export const publicStorySchemas = {
  inputSchema: {
    type: "object",
    properties: {
      print: {
        const: "pretty",
        type: "string",
        description: "The pretty-print flag for Firebase responses.",
      },
    },
    additionalProperties: false,
    description: "Optional Firebase request options.",
  },
  outputSchema: {
    type: "object",
    properties: {
      story_ids: {
        type: "array",
        items: {
          type: "integer",
          minimum: -9007199254740991,
          maximum: 9007199254740991,
        },
        description: "Hacker News item IDs.",
      },
      count: {
        type: "integer",
        minimum: -9007199254740991,
        maximum: 9007199254740991,
      },
    },
    additionalProperties: false,
    required: ["story_ids", "count"],
    description: "Story ID list with the number of returned IDs.",
  },
} as const;
