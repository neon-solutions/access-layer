import type { BetterAuthPlugin } from "better-auth";

/**
 * Names one sign-in of one MCP client. Only the client that made the code challenge can use the
 * code that this sign-in ends with.
 */
export const oauthRequestOf = (oauthQuery: string) => {
  const query = new URLSearchParams(oauthQuery);
  const client = query.get("client_id");
  const redirectUri = query.get("redirect_uri") ?? "";
  const challenge = query.get("code_challenge");
  return client && challenge
    ? { client, redirectUri, id: `${client} ${challenge} ${redirectUri}` }
    : undefined;
};

/** The columns that access-layer adds to the tables of Better Auth. */
export const accessLayerSchema = () =>
  ({
    id: "access-layer",
    schema: {
      agent: {
        fields: {
          description: { type: "string", required: false, input: false },
          /**
           * When the agent ends. Agent Auth has `expiresAt`, but it starts an expired agent again
           * when that signs its next request.
           */
          endsAt: { type: "date", required: false, input: false },
          organizationId: {
            type: "string",
            required: false,
            input: false,
            index: true,
            references: { model: "organization", field: "id", onDelete: "cascade" },
          },
        },
      },
      agentCapabilityGrant: {
        fields: {
          /** `auto`, or `required` when a person approves each call. */
          approval: { type: "string", required: true, input: false, defaultValue: "auto" },
        },
      },
      session: {
        fields: {
          /** The agent that the user picked for the MCP client that is signing in right now. */
          oauthAgentId: { type: "string", required: false, input: false },
          /** The sign-in that the choice is for, so that no other client gets the agent. */
          oauthRequest: { type: "string", required: false, input: false },
        },
      },
    },
  }) satisfies BetterAuthPlugin;
