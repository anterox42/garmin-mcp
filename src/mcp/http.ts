import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { HealthService } from "../service.js";
import { buildServer } from "./server.js";

/**
 * Stateless Streamable HTTP: one server and one transport per request, no session ids, plain JSON
 * responses. Nothing has to survive between calls, which is what a Worker (or any serverless
 * host) wants. Authentication is the caller's job and must already have happened.
 */
export async function handleMcpRequest(request: Request, service: HealthService): Promise<Response> {
  if (request.method !== "POST") {
    // No server-initiated streams and no sessions to delete.
    return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }), {
      status: 405,
      headers: { Allow: "POST", "Content-Type": "application/json" },
    });
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = buildServer(service);
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close().catch(() => {});
  }
}
