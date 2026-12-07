import type { DeletedAnswer } from "./evidence/deleted.js";
import type { CommitInfo, Decision, HistoryEntry, WhyAnswer } from "./model.js";

export interface TextOptions {
  color: boolean;
  plain: boolean;
}

const day = (iso: string) => iso.slice(0, 10);

export function renderWhy(a: WhyAnswer & { symbol?: string; history?: HistoryEntry[] }, opts: TextOptions): string {
  const paint = (code: string, s: string) => (opts.color ? `${code}${s}\x1b[0m` : s);
  const bold = (s: string) => paint("\x1b[1m", s);
  const dim = (s: string) => paint("\x1b[2m", s);
  const range = a.start === a.end ? `${a.start}` : `${a.start}-${a.end}`;
  const lines: string[] = [bold(`gitwhy ${a.file}:${range}${a.symbol ? ` (${a.symbol})` : ""}`), ""];
  const label = (s: string) => `  ${s.padEnd(17)}`;
  const commitLine = (c: CommitInfo) => `${c.short}  ${day(c.date)}  ${c.pr ? `PR #${c.pr.number} "${c.pr.title}"` : `"${c.subject}"`}`;

  if (a.introduced) lines.push(`${label("Introduced")}${commitLine(a.introduced)}`);
  if (a.lastChanged && a.lastChanged.sha !== a.introduced?.sha) lines.push(`${label("Last changed")}${commitLine(a.lastChanged)}`);
  if (a.commits.length > 2) lines.push(`${label("Commits")}${a.commits.length} commits changed these lines`);

  if (a.status === "none") {
    const c = a.introduced;
    lines.push("", c ? `  No recorded reason found. Introduced in ${c.short} with message '${c.subject}'.` : "  No recorded reason found: these lines aren't committed yet.");
  } else {
    if (a.status === "partial") lines.push(`${label("Partial")}${dim("local history only; pull requests and issues weren't checked")}`);
    lines.push(`  Evidence`);
    const width = Math.min(34, Math.max(...a.evidence.map((e) => e.source.length)));
    for (const e of a.evidence) {
      lines.push(`    ${dim(`[${e.id}]`)} ${e.source.padEnd(width)}  "${e.quote}"`);
      if (e.url) lines.push(`         ${" ".repeat(width)}  ${opts.plain ? e.url : dim(e.url)}`);
    }
    const people = authors(a.evidence);
    if (people) lines.push(`${label("People")}${people}`);
  }
  const session = a.sessions[0];
  // The prompt is already quoted as evidence when the transcript is on this machine; point at it instead of repeating it.
  const quoted = session?.excerpt ? a.evidence.find((e) => e.kind === "agent-session" && e.commit === session.commit) : undefined;
  const sessionText = !session ? "none recorded" : `${session.agent} ${session.sessionId}${quoted ? ` (prompt quoted as ${quoted.id})` : session.excerpt ? `: "${session.excerpt}"` : " (transcript not on this machine)"}`;
  lines.push(`${label("Agent session")}${sessionText}`);
  if (a.summary.length > 0) lines.push(`${label("Summary (cited)")}${a.summary.map((s) => `${s.text} [${s.cites.join(", ")}]`).join(" ")}`);
  if (a.guard.checkBeforeChanging) lines.push(`${label("Guard")}${paint("\x1b[33m", `check before changing: ${a.guard.reason}`)}`);
  if (a.history && a.history.length > 0) {
    lines.push("  History");
    for (const h of a.history) lines.push(`    ${h.short}  ${day(h.date)}  ${h.pr ? `#${h.pr} ` : ""}${h.subject}`);
  }
  for (const n of a.notes) lines.push(dim(`  ${opts.plain ? "Note:" : "·"} ${n}`));
  return lines.join("\n");
}

/** "@alice (E1, E3) · Bob Smith (E4)": who wrote the evidence, in order of first appearance. Not a ranking. */
export function authors(evidence: WhyAnswer["evidence"]): string {
  const seen = new Map<string, string[]>();
  for (const e of evidence) {
    if (!e.author) continue;
    const key = e.author.url ? `@${e.author.name}` : e.author.name;
    seen.set(key, [...(seen.get(key) ?? []), e.id]);
  }
  return [...seen].map(([name, ids]) => `${name} (${ids.join(", ")})`).join(" · ");
}

export function renderDeleted(d: DeletedAnswer, opts: TextOptions): string {
  const paint = (code: string, s: string) => (opts.color ? `${code}${s}\x1b[0m` : s);
  const dim = (s: string) => paint("\x1b[2m", s);
  const label = (s: string) => `  ${s.padEnd(17)}`;
  const commitLine = (c: CommitInfo) => `${c.short}  ${day(c.date)}  ${c.pr ? `PR #${c.pr.number} "${c.pr.title}"` : `"${c.subject}"`}`;
  const lines = [paint("\x1b[1m", `gitwhy deleted "${d.query}"${d.path ? ` in ${d.path}` : ""}`), ""];
  if (d.removals.length === 0) lines.push(d.stillPresent.length > 0 ? "  No commit removed this text; it's still there." : "  No commit removed this text, as far as the history goes.");
  for (const [i, r] of d.removals.entries()) {
    if (i > 0) lines.push("");
    lines.push(`${label("Removed")}${commitLine(r.commit)}`);
    for (const f of r.files) {
      lines.push(`${label("From")}${f.path}`);
      for (const l of f.lines) lines.push(dim(`    ${String(l.line).padStart(5)}  ${l.text.trim().slice(0, 100)}`));
    }
    if (r.introduced) lines.push(`${label("Added in")}${commitLine(r.introduced)}`);
    if (r.evidence.length === 0) lines.push("  No recorded reason found for this removal.");
    else {
      lines.push("  Evidence");
      const width = Math.min(34, Math.max(...r.evidence.map((e) => e.source.length)));
      for (const e of r.evidence) {
        lines.push(`    ${dim(`[${e.id}]`)} ${e.source.padEnd(width)}  "${e.quote}"`);
        if (e.url) lines.push(`         ${" ".repeat(width)}  ${opts.plain ? e.url : dim(e.url)}`);
      }
      const people = authors(r.evidence);
      if (people) lines.push(`${label("People")}${people}`);
      if (r.summary.length > 0) lines.push(`${label("Summary (cited)")}${r.summary.map((s) => `${s.text} [${s.cites.join(", ")}]`).join(" ")}`);
    }
  }
  if (d.stillPresent.length > 0) lines.push("", `${label("Still in")}${d.stillPresent.join(", ")}`);
  for (const n of d.notes) lines.push(dim(`  ${opts.plain ? "Note:" : "·"} ${n}`));
  return lines.join("\n");
}

export function renderHistory(h: { file: string; entries: HistoryEntry[]; notes: string[] }): string {
  const lines = [`gitwhy history ${h.file}`, ""];
  for (const e of h.entries) lines.push(`  ${e.short}  ${day(e.date)}  +${e.added} -${e.removed}`.padEnd(32) + `${e.pr ? `PR #${e.pr}  ` : ""}${e.subject}`);
  if (h.entries.length === 0) lines.push("  No commits touch this file yet.");
  for (const n of h.notes) lines.push(`  Note: ${n}`);
  return lines.join("\n");
}

export function renderDecisions(d: { query: string; results: Decision[]; notes: string[] }): string {
  const lines = [`gitwhy decisions "${d.query}"`, ""];
  if (d.results.length === 0) lines.push("  No recorded decision matches. Try fewer or different words.");
  for (const r of d.results) lines.push(`  "${r.statement}"`, `      ${r.kind === "commit" ? `commit ${r.location.slice(0, 7)}` : r.location}  ${r.title}${r.date ? `  ${day(r.date)}` : ""}`, "");
  for (const n of d.notes) lines.push(`  Note: ${n}`);
  return lines.join("\n").trimEnd();
}
