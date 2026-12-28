import type { McpServer, OAuthClientConfig, ServerAuth, ServerStatus } from "../api/schema.ts";
import { isoDate, isoDateOrNull } from "../db/helpers.ts";

/** A tool as the server describes it. */
export interface StoredTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
  readonly annotations?: { readonly readOnlyHint?: boolean };
}

/** A server as the database has it. */
export interface ServerRow {
  readonly id: string;
  readonly org_id: string;
  readonly slug: string;
  readonly name: string;
  readonly url: string;
  readonly auth: ServerAuth;
  readonly headers: Readonly<Record<string, string>>;
  readonly oauth: OAuthClientConfig;
  readonly enabled: boolean;
  readonly status: ServerStatus;
  readonly status_message: string | null;
  readonly checked_at: Date | null;
  readonly protocol: string | null;
  readonly tools: ReadonlyArray<StoredTool>;
  /** Changes with the URL or the authentication, so open connections are replaced. */
  readonly revision: number;
  readonly created_at: Date;
  readonly expires_at?: Date | null;
}

const toJson = (value: unknown) => JSON.parse(JSON.stringify(value ?? {}));

export const toServer = (row: ServerRow): McpServer => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  url: row.url,
  auth: row.auth,
  headers: row.headers,
  oauth: row.oauth,
  enabled: row.enabled,
  status: row.status,
  statusMessage: row.status_message,
  checkedAt: isoDateOrNull(row.checked_at),
  credentialExpiresAt: isoDateOrNull(row.expires_at ?? null),
  tools: row.tools.map((tool) => ({
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    inputSchema: toJson(tool.inputSchema),
    ...(tool.outputSchema === undefined ? {} : { outputSchema: toJson(tool.outputSchema) }),
    ...(tool.annotations?.readOnlyHint === undefined
      ? {}
      : { readOnly: tool.annotations.readOnlyHint }),
  })),
  createdAt: isoDate(row.created_at),
});
