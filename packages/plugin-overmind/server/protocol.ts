import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CausalEntry } from "./modules/causal_notebook.js";
import { overmindDirectory } from "./project-history.js";

const START = "<!-- overmind:learned:start -->";
const END = "<!-- overmind:learned:end -->";
/** A Lead recognizes an unfilled protocol by this exact line. */
export const PROJECT_RULES_PLACEHOLDER =
  "_Empty. The first Lead fills this from repository evidence: verification commands (test, typecheck, lint, build), files agents must not change, release steps._";
const SKELETON = `# Workspace Protocol

Overmind Leads read this file in full before orchestrating. Edit anything outside the learned block; Overmind rewrites only that block from the Supervisor's notebook.

## Project rules

${PROJECT_RULES_PLACEHOLDER}
`;

/** New sessions that show a rule's cause again after adoption before the rule is retired. */
export const RETIRE_AFTER_SESSIONS = 2;

export interface LearnedRule {
  antiPattern: string;
  mechanism: string;
  rule: string;
  /** Sessions whose confirmed recurrence adopted the rule. */
  sessions: number;
  adoptedAt: string;
  /** New sessions where the cause appeared after adoption: the signal the rule failed to remove. */
  recurrences: number;
  retired: boolean;
  entryIds: string[];
}

export function protocolPath(root: string): string {
  return join(root, ".overmind", "WORKSPACE_PROTOCOL.md");
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** When an entry became a protocol candidate: its second occurrence. */
function qualifiedAt(entry: CausalEntry): string {
  return entry.occurrence_timestamps?.[1] ?? entry.timestamp;
}

/**
 * A rule is adopted once Supervisor-confirmed candidates with one cause span two sessions.
 * Its signal is that cause showing up again; in RETIRE_AFTER_SESSIONS new sessions after
 * adoption it retires, since the diagnosed mechanism did not stop it.
 */
export function learnedRules(entries: readonly CausalEntry[]): LearnedRule[] {
  const groups = new Map<string, CausalEntry[]>();
  for (const entry of entries) {
    const key = `${entry.anti_pattern ?? ""}\n${entry.suspected_mechanism.trim().toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  return [...groups.values()]
    .flatMap((items): LearnedRule[] => {
      const firstQualified = new Map<string, string>();
      for (const entry of items.filter((item) => item.protocol_candidate)) {
        const at = qualifiedAt(entry);
        const known = firstQualified.get(entry.session_id);
        if (!known || at < known) firstQualified.set(entry.session_id, at);
      }
      const adoptedAt = [...firstQualified.values()].sort()[1];
      if (!adoptedAt) return [];
      const adopting = new Set(
        [...firstQualified].filter(([, at]) => at <= adoptedAt).map(([session]) => session),
      );
      // shortcut: entry creation time approximates when the session met the cause; a session
      // already running before adoption may count, upgrade if notebook entries record a start.
      const recurrences = new Set(
        items
          .filter((entry) => !adopting.has(entry.session_id) && entry.timestamp > adoptedAt)
          .map((entry) => entry.session_id),
      ).size;
      const candidates = items.filter((entry) => entry.protocol_candidate);
      return [
        {
          antiPattern: items[0].anti_pattern ?? "workflow",
          mechanism: items[0].suspected_mechanism,
          rule: candidates.toSorted((a, b) => a.timestamp.localeCompare(b.timestamp)).at(-1)!
            .recommendation,
          sessions: adopting.size,
          adoptedAt,
          recurrences,
          retired: recurrences >= RETIRE_AFTER_SESSIONS,
          entryIds: candidates.map((entry) => entry.id),
        },
      ];
    })
    .sort(
      (a, b) =>
        a.antiPattern.localeCompare(b.antiPattern) || a.mechanism.localeCompare(b.mechanism),
    );
}

// Notebook text comes from agent output; keep it on one line and unable to forge a marker.
const safe = (value: string) =>
  value
    .replace(/<!--|-->/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);

function block(rules: readonly LearnedRule[]): string {
  const active = rules.filter((rule) => !rule.retired);
  const body = active.length
    ? active
        .map((rule) =>
          [
            `### ${safe(rule.antiPattern)}`,
            "",
            `- Cause: ${safe(rule.mechanism)}`,
            `- Rule: ${safe(rule.rule)}`,
            `- Signal to remove: ${safe(rule.antiPattern)} from this cause in a new session. Adopted ${rule.adoptedAt.slice(0, 10)} from ${rule.sessions} sessions (notebook entries ${rule.entryIds.join(", ")}); seen again in ${rule.recurrences} new sessions, retired at ${RETIRE_AFTER_SESSIONS}.`,
          ].join("\n"),
        )
        .join("\n\n")
    : "_None yet. A rule lands here when the Supervisor confirms the same cause in two sessions._";
  return `${START}\n${body}\n${END}`;
}

function withBlock(text: string, rules: readonly LearnedRule[]): string {
  const start = text.indexOf(START);
  const end = text.indexOf(END, start);
  if (start >= 0 && end >= 0)
    return text.slice(0, start) + block(rules) + text.slice(end + END.length);
  return `${text.replace(/\s*$/, "")}\n\n## Learned rules\n\n${block(rules)}\n`;
}

/**
 * Rewrites the learned block from the notebook. `create` makes the file when it is missing,
 * seeded from a hand-written root `WORKSPACE_PROTOCOL.md` when the project has one.
 */
export async function syncProtocol(
  root: string,
  entries: readonly CausalEntry[],
  create = false,
): Promise<{ path: string; changed: boolean; rules: LearnedRule[] }> {
  const path = protocolPath(root);
  const rules = learnedRules(entries);
  const current = await readIfExists(path);
  if (current === null && !create && !rules.length) return { path, changed: false, rules };
  const base = current ?? (await readIfExists(join(root, "WORKSPACE_PROTOCOL.md"))) ?? SKELETON;
  const next = withBlock(base, rules);
  if (next === current) return { path, changed: false, rules };
  await overmindDirectory(root);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, next);
  await rename(temporary, path);
  return { path, changed: true, rules };
}
