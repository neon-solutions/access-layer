import { defineConfig } from "@neon/config/v1";

import { optional } from "./scripts/env.ts";

export default defineConfig({
  functions: {
    // Serves the web app, the REST API and the MCP endpoint.
    access: {
      name: "access-layer",
      source: "functions/access.ts",
      env: {
        ACCESS_LAYER_URL: { value: process.env.ACCESS_LAYER_URL, required: true },
        ACCESS_LAYER_SECRET: { value: process.env.ACCESS_LAYER_SECRET, required: true },
        ...optional([
          "ACCESS_LAYER_PREVIOUS_SECRETS",
          "ACCESS_LAYER_SIGNUPS",
          "ACCESS_LAYER_REDACT_ARGUMENTS",
          "ACCESS_LAYER_AUDIT_OTLP_URL",
          "ACCESS_LAYER_AUDIT_OTLP_HEADERS",
          "ACCESS_LAYER_EMAIL_FROM",
          "RESEND_API_KEY",
          "GITHUB_CLIENT_ID",
          "GITHUB_CLIENT_SECRET",
          "GOOGLE_CLIENT_ID",
          "GOOGLE_CLIENT_SECRET",
        ]),
      },
    },
  },
  triggers: {
    // Refreshes sign-ins, checks every MCP server and deletes expired data.
    maintain: {
      type: "schedule",
      function: "access",
      cron: "*/5 * * * *",
      functionPath: "/internal/maintain",
    },
  },
});
