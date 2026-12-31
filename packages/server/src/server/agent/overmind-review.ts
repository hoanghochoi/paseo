import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentSessionConfig, AgentTimelineItem } from "./agent-sdk-types.js";
import { parseAgentMessages } from "./agent-messages/envelope.js";
import { overmindRole, OVERMIND_REVIEW_STATUSES } from "./overmind-policy.js";

export const TASK_AGREEMENT_LABEL = "overmind.task.agreement";
const text = z.string().trim().min(1).max(4000);
const agreementInput = z.object({
  agentId: z.string().min(1),
  scope: text,
  acceptanceCriteria: z.array(text).min(1).max(20),
  humanQuotes: z.array(text).min(1).max(20),
});
const agreementSchema = agreementInput.omit({ agentId: true }).extend({
  id: z.uuid(),
  supervisorId: z.string(),
  leadId: z.string(),
  workspaceId: z.string(),
  humanContext: z.string(),
  recordedAt: z.iso.datetime(),
});
export const supervisorTaskInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("context"), agentId: z.string().min(1) }).strict(),
  agreementInput.extend({ action: z.literal("agreement") }).strict(),
  z
    .object({
      action: z.literal("review"),
      agentId: z.string().min(1),
      turnId: z.string().min(1),
      agreementId: z.uuid(),
      decision: z.enum(["accepted", "reopened", "needs_human"]),
      scope: z.enum(["within_agreement", "change_required"]),
      evidence: text,
      checks: z
        .array(z.object({ criterion: text, evidence: text }).strict())
        .max(20)
        .default([]),
      requestedChange: text.optional(),
    })
    .strict(),
]);
export type SupervisorTaskInput = z.infer<typeof supervisorTaskInput>;
interface ReviewSeat {
  id: string;
  config: Pick<AgentSessionConfig, "provider" | "featureValues">;
  workspaceId?: string;
  archivedAt?: Date | null;
  labels: Record<string, string>;
}

export function assertSupervisorReviewTarget(supervisor: ReviewSeat, target: ReviewSeat): void {
  if (
    overmindRole(supervisor.config) !== "supervisor" ||
    supervisor.archivedAt ||
    overmindRole(target.config) !== "lead" ||
    target.archivedAt ||
    !target.workspaceId ||
    getParentAgentIdFromLabels(target.labels) !== supervisor.id
  )
    throw new Error("OVERMIND_ROLE_DENIED: review only your assigned Lead's handback");
}

export function humanReviewContext(timeline: readonly AgentTimelineItem[]) {
  const messages = timeline
    .filter(
      (item): item is Extract<AgentTimelineItem, { type: "user_message" }> =>
        item.type === "user_message" &&
        Boolean(item.text.trim()) &&
        !parseAgentMessages(item.text)?.some((message) => message.source),
    )
    .map((item) => item.text)
    .filter(
      (message, index) =>
        index === 0 ||
        !/^(?:tiếp (?:đi|tục)|continue|(?:xong|đến đâu)\s*(?:rồi\s*)?(?:chưa)?|(?:báo cáo|cho (?:anh|tôi) biết) tiến độ|(?:what(?:'s| is) the )?status)[.!?\s]*$/iu.test(
          message.trim(),
        ),
    );
  return {
    messages,
    fingerprint: createHash("sha256").update(JSON.stringify(messages)).digest("hex"),
  };
}

export function readTaskAgreement(target: ReviewSeat) {
  const stored = target.labels[TASK_AGREEMENT_LABEL];
  return stored ? agreementSchema.parse(JSON.parse(stored)) : null;
}

/** Sup consolidates the existing conversation; recording is not a new owner approval step. */
export function createTaskAgreement(
  supervisor: ReviewSeat,
  target: ReviewSeat,
  input: z.infer<typeof agreementInput>,
  timeline: readonly AgentTimelineItem[],
) {
  assertSupervisorReviewTarget(supervisor, target);
  const parsed = agreementInput.parse(input);
  const context = humanReviewContext(timeline);
  if (
    !context.messages.length ||
    !parsed.humanQuotes.every((quote) =>
      context.messages.some((message) => message.includes(quote)),
    ) ||
    !parsed.humanQuotes.some((quote) => context.messages.at(-1)!.includes(quote))
  )
    throw new Error(
      "OVERMIND_AGREEMENT_DENIED: cite actual human messages, including the latest human input",
    );
  const current = readTaskAgreement(target);
  if (
    current &&
    (current.leadId !== target.id ||
      current.workspaceId !== target.workspaceId ||
      current.supervisorId !== supervisor.id)
  )
    throw new Error(
      "OVERMIND_AGREEMENT_DENIED: agreement belongs to another Lead, workspace or Supervisor",
    );
  const waiting = target.labels["overmind.review.decision"] === "needs_human";
  if (waiting && target.labels["overmind.review.human_context"] === context.fingerprint)
    throw new Error(
      "OVERMIND_AGREEMENT_DENIED: human input is required before resolving the requested change",
    );
  if (current?.humanContext === context.fingerprint && current.supervisorId === supervisor.id) {
    if (
      current.scope !== parsed.scope ||
      JSON.stringify(current.acceptanceCriteria) !== JSON.stringify(parsed.acceptanceCriteria)
    )
      throw new Error(
        "OVERMIND_AGREEMENT_DENIED: human input is required to change the agreed scope or criteria",
      );
    return current;
  }
  if (new Set(parsed.acceptanceCriteria).size !== parsed.acceptanceCriteria.length)
    throw new Error("OVERMIND_AGREEMENT_DENIED: acceptance criteria must be distinct");
  return {
    id: randomUUID(),
    supervisorId: supervisor.id,
    leadId: target.id,
    workspaceId: target.workspaceId!,
    scope: parsed.scope,
    acceptanceCriteria: parsed.acceptanceCriteria,
    humanQuotes: parsed.humanQuotes,
    humanContext: context.fingerprint,
    recordedAt: new Date().toISOString(),
  };
}

export function supervisorReviewLabels(
  supervisor: ReviewSeat,
  target: ReviewSeat & { lastUserMessageAt: Date | null },
  input: Extract<SupervisorTaskInput, { action: "review" }>,
  timeline: readonly AgentTimelineItem[],
): Record<string, string> {
  assertSupervisorReviewTarget(supervisor, target);
  const agreement = readTaskAgreement(target);
  const context = humanReviewContext(timeline);
  if (
    !agreement ||
    agreement.id !== input.agreementId ||
    agreement.supervisorId !== supervisor.id ||
    agreement.leadId !== target.id ||
    agreement.workspaceId !== target.workspaceId ||
    agreement.humanContext !== context.fingerprint
  )
    throw new Error(
      "OVERMIND_AGREEMENT_DENIED: reconcile the agreement with the current human conversation first",
    );
  if (
    target.labels["overmind.review.decision"] === "needs_human" &&
    target.labels["overmind.review.agreement_id"] === agreement.id
  )
    throw new Error("OVERMIND_AGREEMENT_DENIED: the requested change still needs human input");
  assertReviewScope(input);
  if (
    input.decision === "accepted" &&
    (input.checks.length !== agreement.acceptanceCriteria.length ||
      new Set(input.checks.map((check) => check.criterion)).size !== input.checks.length ||
      !agreement.acceptanceCriteria.every((criterion) =>
        input.checks.some((check) => check.criterion === criterion),
      ))
  )
    throw new Error(
      "OVERMIND_AGREEMENT_DENIED: acceptance needs evidence for every agreed criterion",
    );
  return {
    "overmind.task.status": OVERMIND_REVIEW_STATUSES.get(input.decision)!,
    "overmind.review.turn_id": input.turnId,
    "overmind.review.message_at": target.lastUserMessageAt?.toISOString() ?? "",
    "overmind.review.decision": input.decision,
    "overmind.review.evidence": input.evidence,
    "overmind.review.at": new Date().toISOString(),
    "overmind.review.reviewer_kind": "supervisor",
    "overmind.review.reviewer_id": supervisor.id,
    "overmind.review.agreement_id": agreement.id,
    "overmind.review.scope": input.scope,
    "overmind.review.checks": JSON.stringify(input.checks),
    "overmind.review.requested_change": input.requestedChange ?? "",
    "overmind.review.human_context": context.fingerprint,
  };
}

function assertReviewScope(input: Extract<SupervisorTaskInput, { action: "review" }>): void {
  if (
    (input.decision === "needs_human") !== (input.scope === "change_required") ||
    (input.decision === "needs_human" && !input.requestedChange) ||
    (input.decision !== "needs_human" && input.requestedChange)
  )
    throw new Error(
      "OVERMIND_AGREEMENT_DENIED: scope changes require human review, not acceptance",
    );
}
