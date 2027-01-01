import { useState } from "react";

import { Choice, Snippet } from "@/components/bits.tsx";

const CLIENTS = [
  { value: "claude", label: "Claude Code" },
  { value: "cursor", label: "Cursor" },
  { value: "codex", label: "Codex" },
  { value: "other", label: "Another MCP client" },
  { value: "cli", label: "Command line" },
] as const;

type Client = (typeof CLIENTS)[number]["value"];

const instructions = (client: Client, baseUrl: string) => {
  const url = `${baseUrl}/mcp`;
  switch (client) {
    case "claude":
      return {
        label: "Copy Claude Code command",
        text: `claude mcp add --transport http access-layer ${url}`,
        hint: "Then run /mcp in Claude Code and sign in.",
      };
    case "cursor":
      return {
        label: "Copy Cursor configuration",
        text: JSON.stringify({ mcpServers: { "access-layer": { url } } }, null, 2),
        hint: "Add this to ~/.cursor/mcp.json. Cursor opens the sign-in.",
      };
    case "codex":
      return {
        label: "Copy Codex command",
        text: `codex mcp add access-layer --url ${url}`,
        hint: "Codex opens the sign-in.",
      };
    case "other":
      return {
        label: "Copy MCP URL",
        text: url,
        hint: "Add this address as a Streamable HTTP server. Clients without OAuth send a token in the header Authorization: Bearer <token>.",
      };
    case "cli":
      return {
        label: "Copy login command",
        text: `npx access-layer login ${baseUrl}`,
        hint: "This connects the machine as an agent of its own. Secrets then reach programs with access-layer run, and stay out of the conversation.",
      };
  }
};

export const ConnectAgent = () => {
  const [client, setClient] = useState<Client>("claude");
  const { label, text, hint } = instructions(client, window.location.origin);
  return (
    <div className="space-y-3">
      <Choice
        label="Client"
        value={client}
        onChange={setClient}
        options={CLIENTS}
        className="max-sm:w-full"
      />
      <Snippet label={label}>{text}</Snippet>
      <p className="max-w-prose text-sm text-muted-foreground">{hint}</p>
    </div>
  );
};
