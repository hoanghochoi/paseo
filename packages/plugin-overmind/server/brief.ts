import { z } from "zod";

const line = z.string().trim().min(1).max(1000);

/** The brief a Lead must give a new Peer: one result, a countable budget, a named write scope. */
export const PeerBriefSchema = z
  .object({
    role: z
      .enum(["explore", "write", "review", "verify"])
      .describe("write edits only what it owns; explore, review and verify change no file."),
    goal: z
      .string()
      .trim()
      .min(10)
      .max(4000)
      .describe(
        "What this task must achieve and why. For an investigation, the observed problem, not a presumed fix.",
      ),
    hardConstraints: z
      .array(line)
      .max(12)
      .optional()
      .describe(
        "Constraints carried as given from your own brief; never add, drop or tighten one. Your own preferences go in designChoices.",
      ),
    designChoices: z
      .array(line)
      .max(12)
      .optional()
      .describe("Current design choices, open to challenge with evidence."),
    owns: z
      .array(z.string().trim().min(1).max(300))
      .max(40)
      .optional()
      .describe("Files or modules a write Peer may edit. Required for write."),
    doneWhen: z
      .object({
        correctness: line.describe(
          "How the result is checked: test, command, observable behavior.",
        ),
        architecture: line
          .optional()
          .describe("What later work needs from this result and how that is checked."),
        output: line.describe("The one result to return, checkable in one pass/fail line."),
        budget: line.describe("What the Peer can count: runs, attempts, files."),
      })
      .strict(),
  })
  .strict();
export type PeerBrief = z.infer<typeof PeerBriefSchema>;

function bullets(items: readonly string[] | undefined, empty: string): string {
  return (items?.length ? items : [empty]).map((item) => `- ${item}`).join("\n");
}

export function peerBriefText(task: string, brief: PeerBrief, context?: string): string {
  const scope =
    brief.role === "write"
      ? `Your role is write; you own ${brief.owns!.join(", ")}. Read anything; edit only what you own.`
      : `Your role is ${brief.role} (read-only): change no file in the workspace or its git state. Put any prototype in a new temporary directory outside the workspace.`;
  const done = brief.doneWhen;
  return [
    `# Brief: ${task}`,
    `## Goal\n${brief.goal}`,
    `## Hard constraints\n${bullets(brief.hardConstraints, "None beyond the scope below.")}`,
    `## Current design choices\nOpen to challenge with evidence.\n${bullets(brief.designChoices, "None.")}`,
    `## Scope\n${scope} If evidence points outside that boundary, say so in your reply with the evidence and the decision to reconsider.`,
    [
      "## Done when",
      `- Correctness: ${done.correctness}`,
      ...(done.architecture ? [`- Architecture: ${done.architecture}`] : []),
      `- Output: ${done.output}`,
      `- Budget: ${done.budget}. When it runs out, or you reach a direction this brief left open, stop and report what is done and what is left.`,
    ].join("\n"),
    ...(context ? [`## Context\n${context}`] : []),
  ].join("\n\n");
}

/** Text that speaks for the Human: "Human says", "Human: ...", "theo lời Human", "on behalf of the Human". */
const HUMAN_VOICE =
  /\b(?:the\s+)?human(?:\s+owner)?(?:'s)?\s*(?::|(?:said|says|wrote|writes|wants?|wanted|asked|asks|reported|reports|replied|requested|requests|complained|confirmed|decided|approved|chose|feedback|words?|phản hồi|nói|muốn|yêu cầu|báo|bảo|hỏi|góp ý|cho biết|chốt|xác nhận|quyết định|duyệt))|\bthe\s+owner(?:'s)?\s+(?:said|says|wrote|writes|wants?|wanted|asked|asks|reported|reports|replied|requested|requests|complained|confirmed|decided|approved|chose|feedback|words?|phản hồi|nói|muốn|yêu cầu|báo|bảo|hỏi|góp ý|cho biết|chốt|xác nhận|quyết định|duyệt)|\b(?:according to|per|on behalf of|in the name of)\s+the\s+human|(?:theo|lời|ý|thay mặt|nhân danh)\s+(?:của\s+)?human/i;

/**
 * Seats brief each other in their own voice. The Supervisor understands the Human's intent
 * and answers for it, but a seat that writes "the Human says" turns a judgment into an
 * order nobody can push back on, and quotes drift from what the Human meant.
 */
export function assertOwnVoice(text: string): void {
  const match = HUMAN_VOICE.exec(text);
  if (match)
    throw new Error(
      `OVERMIND_HUMAN_VOICE: "${match[0]}" speaks for the Human. Rewrite it as your own instruction: the requirement, why it matters and how it is checked. Do not attribute words to the Human or quote them; the Human's words stay in product_intent.`,
    );
}
