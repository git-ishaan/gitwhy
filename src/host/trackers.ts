import type { Store } from "../cache.js";
import { HostError } from "./github.js";

/** An issue in Jira or Linear, flattened to text. */
export interface TrackerIssue {
  key: string;
  title: string;
  text: string;
  url: string;
  created?: string;
  author?: string;
}

export interface Tracker {
  name: "Jira" | "Linear";
  issue(key: string): Promise<TrackerIssue | undefined>;
}

/**
 * Words shaped like issue keys that aren't (UTF-8, SHA-256, RFC-7231, CVE-2024-…). Teams with an unusual project
 * key can list theirs in GITWHY_ISSUE_KEYS instead.
 */
const NOT_KEYS = new Set("UTF UCS ISO SHA MD RFC CVE CWE GHSA GPL LGPL AGPL MPL BSD MIT CC HTTP TLS SSL AES RSA ECDSA ECMA IEEE ANSI ASCII WCAG PEP ES ARM AVX SSE IPV DDR USB PCI WPA".split(" "));

/** Jira/Linear keys ("ENG-123") in text, in order, without duplicates. `only` limits them to these projects or teams. */
export function trackerKeys(text: string, only?: string[]): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b([A-Z][A-Z0-9]{1,9})-(\d{1,7})\b/g)) {
    const project = m[1] as string;
    if (only ? only.includes(project) : !NOT_KEYS.has(project)) out.add(`${project}-${m[2]}`);
  }
  return [...out];
}

/** The trackers configured in the environment: Jira (Cloud with JIRA_EMAIL, else Server/Data Center with a token), then Linear. */
export function trackersFromEnv(env: Record<string, string | undefined>, store?: Store, fetchImpl: typeof fetch = fetch): Tracker[] {
  const out: Tracker[] = [];
  if (env.JIRA_BASE_URL && env.JIRA_API_TOKEN) {
    const base = env.JIRA_BASE_URL.replace(/\/+$/, "");
    const cloud = Boolean(env.JIRA_EMAIL);
    const auth = cloud ? `Basic ${Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString("base64")}` : `Bearer ${env.JIRA_API_TOKEN}`;
    out.push({
      name: "Jira",
      async issue(key) {
        const url = `${base}/rest/api/${cloud ? 3 : 2}/issue/${encodeURIComponent(key)}?fields=summary,description,created,reporter`;
        const body = await cached(store, url, "Jira", () => fetchImpl(url, { headers: { authorization: auth, accept: "application/json" }, signal: AbortSignal.timeout(20_000) }));
        if (!body) return undefined;
        const j = JSON.parse(body) as { key: string; fields: { summary?: string; description?: unknown; created?: string; reporter?: { displayName?: string } | null } };
        return {
          key: j.key,
          title: j.fields.summary ?? "",
          text: adfText(j.fields.description).trim(),
          url: `${base}/browse/${j.key}`,
          ...(j.fields.created ? { created: j.fields.created } : {}),
          ...(j.fields.reporter?.displayName ? { author: j.fields.reporter.displayName } : {}),
        };
      },
    });
  }
  if (env.LINEAR_API_KEY) {
    const apiKey = env.LINEAR_API_KEY;
    out.push({
      name: "Linear",
      async issue(key) {
        const query = "query($id: String!) { issue(id: $id) { identifier title description url createdAt creator { name } } }";
        const body = await cached(store, `https://api.linear.app/graphql#issue=${key}`, "Linear", () =>
          fetchImpl("https://api.linear.app/graphql", { method: "POST", headers: { authorization: apiKey, "content-type": "application/json" }, body: JSON.stringify({ query, variables: { id: key } }), signal: AbortSignal.timeout(20_000) }),
        );
        if (!body) return undefined;
        const issue = (JSON.parse(body) as { data?: { issue?: { identifier: string; title: string; description?: string | null; url: string; createdAt?: string; creator?: { name?: string } | null } | null } }).data?.issue;
        if (!issue) return undefined;
        return { key: issue.identifier, title: issue.title, text: (issue.description ?? "").trim(), url: issue.url, ...(issue.createdAt ? { created: issue.createdAt } : {}), ...(issue.creator?.name ? { author: issue.creator.name } : {}) };
      },
    });
  }
  return out;
}

/** A GET/POST through the gitwhy cache; "not found" is cached as an answer, credentials and outages throw HostError. */
async function cached(store: Store | undefined, key: string, name: string, request: () => Promise<Response>): Promise<string | undefined> {
  const hit = store?.getHttp(key);
  if (hit) return hit.status === 404 ? undefined : hit.body;
  let res: Response;
  try {
    res = await request();
  } catch (err) {
    throw new HostError(`couldn't reach ${name} (${(err as Error).message})`);
  }
  // Linear answers 200 with errors for an unknown issue; Jira answers 404.
  const body = res.ok ? await res.text() : "";
  const missing = res.status === 404 || (res.ok && name === "Linear" && /"issue":null|Entity not found/.test(body));
  if (missing) {
    store?.putHttp(key, 404, "");
    return undefined;
  }
  if (res.status === 401 || res.status === 403) throw new HostError(`${name} rejected the credentials (${res.status})`);
  if (!res.ok) throw new HostError(`${name} answered ${res.status}`);
  store?.putHttp(key, res.status, body);
  return body;
}

/** Plain text from a Jira description: Atlassian Document Format (Cloud, v3) or a string (Server, v2). */
export function adfText(node: unknown): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === "text") return n.text ?? "";
  if (n.type === "hardBreak") return "\n";
  const inner = (n.content ?? []).map(adfText).join("");
  return ["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(n.type ?? "") ? `${inner}\n` : inner;
}
