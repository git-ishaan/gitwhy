/** Where a piece of evidence came from. The order of this list is the ranking: line-specific review comments first. */
export const EVIDENCE_KINDS = ["review-comment", "pr-description", "issue", "issue-comment", "agent-session", "commit-message"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** One quoted receipt. `quote` is always a verbatim excerpt of the source text (trimmed, possibly shortened with "…"). */
export interface Evidence {
  /** E1, E2, … in ranking order; summary sentences cite these. */
  id: string;
  kind: EvidenceKind;
  /** Human label: "PR #482 description", "Review on L34", "Issue #77", "Commit a91c2e0". */
  source: string;
  quote: string;
  url?: string;
  /** The commit this evidence explains. */
  commit: string;
  date?: string;
  /** Who wrote the quoted text, so a reader knows whom to ask (SF5): a GitHub login with its profile, or a git author name. */
  author?: Author;
}

export interface Author {
  name: string;
  /** Profile link for GitHub users; absent for git commit authors. */
  url?: string;
}

export interface PullRef {
  number: number;
  title: string;
  url: string;
  mergedAt?: string;
  labels: string[];
  /**
   * How the pull request was found: the host's commit → PR link; the history ("(#12)", "Merge pull request #12",
   * PR-URL, or "Closes #12" on a pull request closed without merging); or an identical change (git patch-id) for
   * commits rebased or cherry-picked by hand.
   */
  via: "host" | "message" | "patch-id";
}

export interface CommitInfo {
  sha: string;
  short: string;
  /** Commit date, ISO 8601. */
  date: string;
  subject: string;
  body: string;
  /** Lines of the asked range that this commit last changed. */
  lines: number;
  pr?: PullRef;
}

export interface SessionInfo {
  agent: string;
  sessionId: string;
  /** Local transcript path, only meaningful on the machine that wrote it. */
  summaryPath?: string;
  /** The user prompt that led to the commit, when the transcript is on this machine and still matches its hash. */
  excerpt?: string;
  commit: string;
}

export interface Guard {
  /** Days since the newest commit in the range changed it. */
  ageDays: number;
  /** A pull request or issue behind these lines mentions an incident, outage, regression or hotfix. */
  incidentLinked: boolean;
  /** True when an agent should read the evidence before deleting or rewriting the code. */
  checkBeforeChanging: boolean;
  reason?: string;
}

export interface WhyAnswer {
  file: string;
  start: number;
  end: number;
  /**
   * found: at least one recorded reason. partial: the code host wasn't consulted (offline, no GitHub remote,
   * or the API failed), so only local evidence is shown. none: no recorded reason exists.
   */
  status: "found" | "partial" | "none";
  introduced: CommitInfo | null;
  lastChanged: CommitInfo | null;
  commits: CommitInfo[];
  evidence: Evidence[];
  /** Sentences quoted from the evidence, each citing evidence IDs. Never contains text that isn't in a receipt. */
  summary: { text: string; cites: string[] }[];
  sessions: SessionInfo[];
  guard: Guard;
  notes: string[];
}

export interface HistoryEntry {
  sha: string;
  short: string;
  date: string;
  subject: string;
  added: number;
  removed: number;
  pr?: number;
}

export interface Decision {
  statement: string;
  kind: "adr" | "doc" | "pr" | "issue" | "commit";
  title: string;
  /** URL for host records, "path:line" for files in the repository, sha for commits. */
  location: string;
  date?: string;
}

export class UserError extends Error {
  override name = "UserError";
}
