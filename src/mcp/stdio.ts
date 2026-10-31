import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { GitWhy } from "../service.js";
import { createServer } from "./server.js";

/** Serves the MCP tools on stdin/stdout until the client disconnects. Logs go to stderr only. */
export async function serve(service: GitWhy, opts: { guardDays: number; version: string }): Promise<void> {
  const server = createServer(service, opts);
  const transport = new StdioServerTransport();
  // The transport doesn't report stdin closing, so the client hanging up is watched for here too.
  const closed = new Promise<void>((resolve) => {
    transport.onclose = () => resolve();
    process.stdin.once("end", () => resolve());
    process.stdin.once("close", () => resolve());
  });
  await server.connect(transport);
  await closed;
  await server.close();
}
