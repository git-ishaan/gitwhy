import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { UserError } from "../model.js";
import type { GitWhy } from "../service.js";
import { inputs, outputs } from "./schemas.js";

/**
 * F8: what the server tells agents when they connect. The guard: before deleting or rewriting code that's old or
 * tied to an incident, ask why it's there, and keep it if the receipts say it's load-bearing.
 */
export function instructions(guardDays: number): string {
  return [
    "gitwhy answers why code exists, with receipts: the commits, pull requests, review comments and issues behind it, quoted and linked. It never guesses a reason.",
    "",
    "Before you delete, rewrite or 'clean up' code, call why_range (or why_symbol) on it when any of these is true:",
    `- the code hasn't changed in ${guardDays} days or more;`,
    "- it looks odd, redundant or overly defensive (retries, sleeps, special cases, version checks, workarounds);",
    "- you're removing a whole function, branch or error handler.",
    "",
    "Read the result before editing:",
    "- guard.checkBeforeChanging is true: the code is old or tied to an incident. Keep it unless the evidence shows the reason no longer applies, and say which evidence you relied on.",
    "- status 'found': cite the evidence IDs (E1, E2…) when you explain your change.",
    "- status 'none': no recorded reason exists; that isn't proof the code is unneeded.",
    "- status 'partial': only local history was available.",
    "Use decisions to look up earlier choices (\"why do we use X?\") before proposing a different approach.",
    "Before re-adding something that seems to be missing (a check, an option, a fallback), call why_deleted with a distinctive piece of its text: it may have been removed on purpose.",
  ].join("\n");
}

const json = (value: object): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value as Record<string, unknown> });
const failure = (err: unknown): CallToolResult => {
  if (err instanceof UserError) return { content: [{ type: "text", text: err.message }], isError: true };
  throw err;
};

export function createServer(service: GitWhy, opts: { guardDays: number; version: string }): McpServer {
  const server = new McpServer({ name: "gitwhy", version: opts.version }, { instructions: instructions(opts.guardDays) });
  const readOnly = { readOnlyHint: true, openWorldHint: true } as const;

  server.registerTool(
    "why_line",
    { title: "Why does this line exist?", description: "Receipts for one line: the commit that wrote it, its pull request, review comments on that line, linked issues and any agent session.", inputSchema: inputs.why_line, outputSchema: outputs.why, annotations: readOnly },
    async ({ file, line }) => {
      try {
        return json(await service.whyLine(file, line));
      } catch (err) {
        return failure(err);
      }
    },
  );
  server.registerTool(
    "why_range",
    { title: "Why do these lines exist?", description: "Receipts for a range of lines, merged across every commit that last changed them. Call before deleting or rewriting code.", inputSchema: inputs.why_range, outputSchema: outputs.why, annotations: readOnly },
    async ({ file, start, end }) => {
      try {
        if (end < start) return failure(new UserError(`end (${end}) is before start (${start}).`));
        return json(await service.whyRange(file, start, end));
      } catch (err) {
        return failure(err);
      }
    },
  );
  server.registerTool(
    "why_symbol",
    { title: "Why does this function exist?", description: "Receipts for a function, class or method, plus its full change history (git log -L).", inputSchema: inputs.why_symbol, outputSchema: outputs.why_symbol, annotations: readOnly },
    async ({ file, symbol }) => {
      try {
        return json(await service.whySymbol(file, symbol));
      } catch (err) {
        return failure(err);
      }
    },
  );
  server.registerTool(
    "history_of",
    { title: "Key changes to a file", description: "The file's commits, newest first, following renames, with the pull request each came from.", inputSchema: inputs.history_of, outputSchema: outputs.history_of, annotations: readOnly },
    async ({ file, limit }) => {
      try {
        return json(await service.historyOf(file, limit));
      } catch (err) {
        return failure(err);
      }
    },
  );
  server.registerTool(
    "why_deleted",
    { title: "When and why was this code removed?", description: "Finds the commits that removed code containing the text, with each removal's pull request, review threads on the removed lines, issues and commit message. Use before re-adding something that was taken out.", inputSchema: inputs.why_deleted, outputSchema: outputs.why_deleted, annotations: readOnly },
    async ({ text, path }) => {
      try {
        return json(await service.deleted(text, path));
      } catch (err) {
        return failure(err);
      }
    },
  );
  server.registerTool(
    "decisions",
    { title: "Find recorded decisions", description: "Search 'we chose X because Y' statements from ADRs, docs, commit messages, pull requests and issues. Each result links to its source.", inputSchema: inputs.decisions, outputSchema: outputs.decisions, annotations: readOnly },
    async ({ query }) => {
      try {
        return json(await service.decisions(query));
      } catch (err) {
        return failure(err);
      }
    },
  );
  return server;
}
