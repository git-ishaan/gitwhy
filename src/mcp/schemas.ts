import { z } from "zod";
import { EVIDENCE_KINDS } from "../model.js";

const file = z.string().min(1).describe("Path to a file in the repository, relative to the repository root or absolute");
const line = z.number().int().min(1);

export const inputs = {
  why_line: { file, line: line.describe("1-based line number") },
  why_range: { file, start: line.describe("First line, 1-based"), end: line.describe("Last line, inclusive") },
  why_symbol: { file, symbol: z.string().min(1).max(200).describe("Function, class, method or variable name, case-sensitive") },
  history_of: { file, limit: z.number().int().min(1).max(100).optional().describe("Most recent commits to list (default 30)") },
  decisions: { query: z.string().min(2).max(300).describe("Words to look for, e.g. 'retry timeout provider'") },
  why_deleted: {
    text: z.string().min(3).max(300).describe("One line of text the removed code contained, e.g. a function name or a distinctive string"),
    path: z.string().min(1).optional().describe("Limit the search to this file or folder (it may no longer exist)"),
  },
};

const pullRef = z.object({ number: z.number(), title: z.string(), url: z.string(), mergedAt: z.string().optional(), labels: z.array(z.string()), via: z.enum(["host", "message", "patch-id"]) });
const commit = z.object({ sha: z.string(), short: z.string(), date: z.string(), subject: z.string(), body: z.string(), lines: z.number(), pr: pullRef.optional() });
const evidence = z.object({
  id: z.string(),
  kind: z.enum(EVIDENCE_KINDS),
  source: z.string(),
  quote: z.string().describe("Verbatim excerpt of the source"),
  url: z.string().optional(),
  commit: z.string(),
  date: z.string().optional(),
  author: z.object({ name: z.string(), url: z.string().optional() }).optional().describe("Who wrote the quoted text: a GitHub login with its profile, or a git author name"),
});
const session = z.object({ agent: z.string(), sessionId: z.string(), summaryPath: z.string().optional(), excerpt: z.string().optional(), commit: z.string() });
const history = z.object({ sha: z.string(), short: z.string(), date: z.string(), subject: z.string(), added: z.number(), removed: z.number(), pr: z.number().optional() });

const whyAnswer = {
  file: z.string(),
  start: z.number(),
  end: z.number(),
  status: z.enum(["found", "partial", "none"]).describe("found: recorded reasons; partial: local history only; none: no recorded reason exists"),
  introduced: commit.nullable(),
  lastChanged: commit.nullable(),
  commits: z.array(commit),
  evidence: z.array(evidence).describe("Ranked receipts: line-specific review comments first"),
  summary: z.array(z.object({ text: z.string(), cites: z.array(z.string()) })).describe("Quoted sentences only, each citing evidence IDs"),
  sessions: z.array(session),
  guard: z.object({ ageDays: z.number(), incidentLinked: z.boolean(), checkBeforeChanging: z.boolean(), reason: z.string().optional() }),
  notes: z.array(z.string()),
};

const removal = z.object({
  commit,
  files: z.array(z.object({ path: z.string(), lines: z.array(z.object({ line: z.number(), text: z.string() })) })),
  introduced: commit.nullable(),
  evidence: z.array(evidence),
  summary: z.array(z.object({ text: z.string(), cites: z.array(z.string()) })),
});

export const outputs = {
  why: whyAnswer,
  why_symbol: { ...whyAnswer, symbol: z.string(), kind: z.string(), history: z.array(history) },
  history_of: { file: z.string(), entries: z.array(history), notes: z.array(z.string()) },
  why_deleted: {
    query: z.string(),
    path: z.string().optional(),
    status: z.enum(["found", "partial", "none"]).describe("found: a recorded reason for a removal; partial: local history only; none: no removal or no recorded reason"),
    stillPresent: z.array(z.string()).describe("Files at HEAD that still contain the text"),
    removals: z.array(removal).describe("Most recent removals first, each with its own receipts"),
    notes: z.array(z.string()),
  },
  decisions: {
    query: z.string(),
    results: z.array(z.object({ statement: z.string(), kind: z.enum(["adr", "doc", "pr", "issue", "commit"]), title: z.string(), location: z.string(), date: z.string().optional() })),
    notes: z.array(z.string()),
  },
};
