import type { TestApp } from "./app.ts";
import { BASE_URL } from "./app.ts";

/** Speaks MCP over HTTP the way a client with sessions does, without a library in between. */
export const mcpClient = (app: Pick<TestApp, "fetch">, token: string, version = "2025-06-18") => {
  let id = 0;
  const send = async (method: string, params: unknown, headers: Record<string, string> = {}) => {
    id += 1;
    const response = await app.fetch(
      new Request(`${BASE_URL}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      }),
    );
    const text = await response.text();
    const data =
      text.startsWith("event:") || text.startsWith("data:")
        ? (/^data: (.*)$/mu.exec(text)?.[1] ?? "")
        : text;
    return {
      status: response.status,
      headers: response.headers,
      body: data ? JSON.parse(data) : null,
    };
  };
  return {
    send,
    initialize: () =>
      send("initialize", {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      }),
    tool: async (name: string, args: unknown) => {
      const { body } = await send(
        "tools/call",
        { name, arguments: args },
        { "mcp-protocol-version": version },
      );
      if (!body?.result) throw new Error(`No result: ${JSON.stringify(body)}`);
      return {
        text: String(body.result.content?.[0]?.text ?? ""),
        isError: body.result.isError === true,
      };
    },
  };
};
