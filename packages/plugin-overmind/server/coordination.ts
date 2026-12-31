import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { SeatProfile } from "./providers.js";
import {
  CONTRACT_LABEL,
  createContractLock,
  readContractLock,
  readWorkspaceArtifact,
} from "./contract.js";
import {
  CREATION_TICKET_ENV,
  CreationTickets,
  NEXT_ROLE,
  assertPeerTask,
  assertScopeDispatch,
  assertTarget,
  denied,
  loadSeat,
  seatFrom,
  type Role,
  type Seat,
} from "./policy.js";
import { recentTimeline, type PanelMember, type Relay } from "./relay.js";
import {
  TASK_AGREEMENT_LABEL,
  assertReviewTarget,
  assertReviewable,
  createTaskAgreement,
  humanReviewContext,
  readTaskAgreement,
  supervisorReviewLabels,
  supervisorTaskInput,
} from "./review.js";
import type { SeatStore } from "./seat-store.js";
import { DetectionLog } from "./detection-log.js";
import { escalatedAntiPatterns, repetitionKey, type RepetitionTracker } from "./repetition.js";
import { NAME_LABEL, pickName, seatTitle } from "./names.js";
import type { IntentStore } from "./intent-store.js";
import { createSupervisorWake, supervisorWakeInput } from "./supervisor-wake.js";
import { PeerBriefSchema, assertOwnVoice, peerBriefText } from "./brief.js";
import { ReviewBaseSchema, freezeDiff, reviewPrompt } from "./dual-review.js";
import { PROFILE_SLOTS } from "../shared/providers.js";

const agentId = z.string().trim().min(1);
const prompt = z.string().trim().min(1).max(32_000);
const taskLabels = z
  .record(z.string().regex(/^overmind\.task\.[a-z_.]+$/), z.string().max(200))
  .optional();

interface ToolDefinition {
  description: string;
  schema: z.ZodType;
  roles: readonly Role[];
}

const BOTH = ["supervisor", "lead"] as const;
/** Open product-intent questions the Supervisor has put to the Human. */
export const INTENT_OPEN_LABEL = "overmind.intent.open";
const intentText = z.string().trim().min(1).max(4000);
const project = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe("Project name as list_workspaces reports it.");

/** Which direction ("A", "B") a dual-seat Peer researches. */
export const DUAL_SEAT_SIDE_LABEL = "overmind.dual_seat.side";
// Paseo restores an archived agent when it dispatches the prompt: a batching window, then
// a provider round trip (Codex spawns an app-server for it).
/** Where a Lead leaves recovery evidence: inside its workspace, in the directory Overmind owns. */
const RECOVERY_ARTIFACT = ".overmind/recovery.json";
const recoveryArtifactSchema = z.object({
  command: z.string().trim().min(1),
  exitCode: z.literal(0),
});

/** A read-only Supervisor cannot write the artifact, so every refusal names the call that can. */
function recoveryRequired(reason: string): never {
  throw new Error(
    `OVERMIND_RECOVERY_EVIDENCE_REQUIRED: ${reason}. Next: call send_agent_prompt on the existing Lead with recoveryOnly=true and this newApproach, without recoveryEvidence; the Lead writes ${RECOVERY_ARTIFACT}. When it reports back, resend with recoveryEvidence="${RECOVERY_ARTIFACT}". Do not ask the Human to create or approve the file.`,
  );
}

const RESTORE_POLL_MS = 1_000;
const RESTORE_TIMEOUT_MS = 30_000;

function dualSeatBrief(
  question: string,
  side: string,
  direction: { label: string; brief: string },
  criteria: readonly string[],
): string {
  return [
    `[Overmind dual-seat · direction ${side}]`,
    `Decision under study:\n${question}`,
    `Your direction: ${direction.label}\n${direction.brief}`,
    `Criteria:\n${
      criteria.length ? criteria.map((criterion) => `- ${criterion}`).join("\n") : "- None given."
    }`,
    "Research only this direction. Another Peer studies a different direction; you will not see its brief or result, and must not look for it.",
    "Read the code and gather the evidence you need, but do not modify files in the workspace or its git state. Build any prototype only in a new temporary directory outside the workspace.",
    "Report honestly, even against your direction: whether it is viable, the evidence (commands and their output), risks, the cost of adopting it, and your confidence.",
  ].join("\n\n");
}
const task = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .describe(
    "A few words naming the work, in the Human's language, e.g. \"Tạo ảnh cây cối\". Overmind titles the seat '<Name> - <Role> - <task>'.",
  );
const effort = z
  .string()
  .trim()
  .min(1)
  .max(24)
  .describe(
    "Thinking level for the new agent, one its profile's model offers; an unknown level is refused with the valid ones. Omit for the configured default.",
  );
const AWAIT_REPORT =
  "End your turn now and wait idle. Overmind sends you its result as a new message when its turn ends; do not poll its status or activity, sleep, or loop while it works.";
export const COORDINATION_TOOLS = {
  list_agents: {
    description: "List agents with their Overmind role, parent, workspace and status.",
    schema: z.object({ includeArchived: z.boolean().optional() }).strict(),
    roles: BOTH,
  },
  get_agent_status: {
    description:
      "Status and Overmind task labels of an agent you coordinate. Refused while it still owes you a report: wait for that report instead.",
    schema: z.object({ agentId }).strict(),
    roles: BOTH,
  },
  get_agent_activity: {
    description:
      "Recent timeline of an agent you coordinate. Refused while it still owes you a report: wait for that report instead.",
    schema: z.object({ agentId, limit: z.number().int().min(1).max(50).optional() }).strict(),
    roles: BOTH,
  },
  list_workspaces: {
    description: "List local workspaces and their directories.",
    schema: z.object({}).strict(),
    roles: BOTH,
  },
  list_providers: {
    description: "List agent providers available on this host.",
    schema: z.object({}).strict(),
    roles: BOTH,
  },
  list_models: {
    description: "List models of a provider.",
    schema: z.object({ provider: z.string().trim().min(1) }).strict(),
    roles: BOTH,
  },
  create_supervisor_wake: {
    description:
      "Supervisor only. Schedule one governance wake for this authenticated Supervisor. Pass a five-field cron and optional IANA timezone (default UTC); only the next matching time within 24 hours runs; a later time is rejected and paused. Target and maxRuns=1 are fixed by the server. The wake resumes existing work, without creating a Lead or changing provider/model. End your turn after scheduling; do not poll or loop.",
    schema: supervisorWakeInput,
    roles: ["supervisor"],
  },
  create_agent: {
    description:
      "Supervisor: create an overmind-lead attached to you in workspaceId; prompt starts its task; the Lead makes only small edits itself and splits the rest across Peers. Lead: create an overmind-peer attached to you in your workspace for one new task; brief is required and prompt adds optional context (issue, plan, earlier results). Pick an effort proportionate to the task. Set labels overmind.task.lane to a stable product outcome, preserving it across replacements and candidates. A stalled lane needs Supervisor newApproach and recoveryEvidence (path to workspace JSON with command and exitCode=0); changing an agent does not reset its budget. The result is reported back to you.",
    schema: z
      .object({
        prompt: prompt.optional(),
        brief: PeerBriefSchema.optional(),
        task,
        workspaceId: z.string().trim().min(1).optional(),
        labels: taskLabels,
        effort: effort.optional(),
        newApproach: z.string().trim().min(20).max(4000).optional(),
        recoveryEvidence: z.string().trim().min(1).max(2000).optional(),
      })
      .strict(),
    roles: BOTH,
  },
  ask_supervisor: {
    description:
      "Lead only. Ask your Supervisor for a decision or approval you must not make yourself (product intent, priority, scope, an owner choice, choosing or accepting a candidate for review) without waiting for your Peers to finish. Your final message alone reaches the Supervisor only once no Peer is still working. The question is delivered now; then end your turn and wait idle for the answer.",
    schema: z
      .object({
        question: z.string().trim().min(10).max(4000),
        context: z.string().trim().max(8000).optional(),
        options: z.array(z.string().trim().min(1).max(500)).max(6).optional(),
      })
      .strict(),
    roles: ["lead"],
  },
  answer_peer_question: {
    description:
      "Lead only. Answer a pending question permission from one of your directly owned Peers. Use the requestId from the OVERMIND PEER QUESTION notice and provide one answer for every question.",
    schema: z
      .object({
        agentId,
        requestId: agentId,
        answers: z.record(z.string().trim().min(1), z.string().trim().min(1)),
      })
      .strict(),
    roles: ["lead"],
  },
  dual_seat: {
    description:
      "Lead only. For a hard decision, research two directions independently before choosing: Overmind creates one Peer per direction, at the given effort, each blind to the other and limited to reading and prototyping outside the workspace. Both results come back to you in one report; then converge on a decision.",
    schema: z
      .object({
        question: z.string().trim().min(10).max(4000),
        directions: z
          .array(
            z
              .object({
                label: z.string().trim().min(1).max(40),
                brief: z.string().trim().min(10).max(4000),
              })
              .strict(),
          )
          .length(2),
        criteria: z.array(z.string().trim().min(1).max(500)).max(10).optional(),
        effort: effort.optional(),
      })
      .strict(),
    roles: ["lead"],
  },
  dual_review: {
    description:
      "Lead only. Independent review of finished work before you call it done: Overmind freezes the working tree's change against base (untracked files included) into a file outside the repo, and two read-only Peers on different models (Peer and Peer B) review it blind to each other and to how it was built. Both reviews come back to you in one report with how to merge them. Give goal as what the work is for, never what you changed or suspect.",
    schema: z
      .object({
        goal: z.string().trim().min(10).max(2000),
        base: ReviewBaseSchema.optional().describe("Git revision to diff against; default HEAD."),
      })
      .strict(),
    roles: ["lead"],
  },
  send_agent_prompt: {
    description:
      "Send a task or follow-up to a Lead (Supervisor) or to one of your Peers (Lead). Its turn result is reported back to you. Give task when the work changes: a Lead's workspace is retitled with it. After Overmind reports a repeated anti-pattern for the target, include newApproach: what changes from the approach that kept failing. For diagnostics before evidence exists, a Supervisor may send recoveryOnly=true with newApproach to the existing Lead; its lane stays blocked and Peer dispatch remains refused. A stalled workflow also requires recoveryEvidence: a workspace JSON path with the successful reproduction command and exitCode=0; a previously used artifact is rejected. The Lead writes that file during the recoveryOnly turn; never ask the Human for it.",
    schema: z
      .object({
        agentId,
        prompt,
        activeTurnBehavior: z.enum(["steer", "interrupt"]).optional(),
        task: task.optional(),
        newApproach: z.string().trim().min(20).max(4000).optional(),
        recoveryEvidence: z.string().trim().min(1).max(2000).optional(),
        recoveryOnly: z.boolean().optional(),
      })
      .strict(),
    roles: BOTH,
  },
  archive_agent: {
    description: "Archive a Lead or Peer that you own.",
    schema: z.object({ agentId }).strict(),
    roles: BOTH,
  },
  overmind_task_review: {
    description:
      "Supervisor only. Use context to read existing human discussion and the Lead's agreement. Record agreement with scope, acceptanceCriteria and exact humanQuotes; no repeat human approval is needed. Review the completed turn with agreementId, evidence and one check per criterion. Accept/reopen only within_agreement. A required scope change uses needs_human and requestedChange; wait for human input before reconciling the agreement. Never lower criteria to make work pass.",
    schema: supervisorTaskInput,
    roles: ["supervisor"],
  },
  product_intent: {
    description:
      "The Human's product intent per project, kept across tasks. read (Supervisor, Lead): recorded answers, newest first, and questions still open. ask (Supervisor): register the questions you are about to put to the Human, then ask them in your reply and end your turn. record (Supervisor): store the Human's answers with humanQuotes copied exactly from the Human's messages; questionId closes the open question it answers.",
    schema: z.discriminatedUnion("action", [
      z.object({ action: z.literal("read"), project }).strict(),
      z
        .object({
          action: z.literal("ask"),
          project,
          questions: z.array(intentText).min(1).max(5),
        })
        .strict(),
      z
        .object({
          action: z.literal("record"),
          project,
          answers: z
            .array(
              z
                .object({
                  questionId: z.string().trim().min(1).optional(),
                  question: intentText,
                  answer: intentText,
                  humanQuotes: z.array(intentText).min(1).max(10),
                })
                .strict(),
            )
            .min(1)
            .max(10),
        })
        .strict(),
    ]),
    roles: BOTH,
  },
  sensor_log: {
    description:
      "Supervisor only, read-only. Anomaly-sensor history for reviewing detection quality: per-rule hit and confirmation counts plus recent candidates, including those the semantic check rejected. Use it when the Human asks to evaluate or improve the sensor; recommend rule or threshold changes, do not apply them.",
    schema: z
      .object({
        limit: z.number().int().min(1).max(500).optional(),
        agentId: z.string().trim().min(1).optional(),
        rule: z.string().trim().min(1).optional(),
        confirmed: z.boolean().optional(),
      })
      .strict(),
    roles: ["supervisor"],
  },
  contract_lock: {
    description:
      "Lead only. Lock the current schema and API artifact files before delegating Peer test tasks. Content changes invalidate the lock. Unlock before revising a contract; read returns the stored fingerprints.",
    schema: z.discriminatedUnion("action", [
      z
        .object({
          action: z.literal("lock"),
          schemaPath: z.string().trim().min(1),
          apiContractPath: z.string().trim().min(1),
        })
        .strict(),
      z.object({ action: z.literal("unlock") }).strict(),
      z.object({ action: z.literal("read") }).strict(),
    ]),
    roles: ["lead"],
  },
} satisfies Record<string, ToolDefinition>;
export type CoordinationTool = keyof typeof COORDINATION_TOOLS;

export function toolsForRole(role: Role): CoordinationTool[] {
  return (Object.keys(COORDINATION_TOOLS) as CoordinationTool[]).filter((name) =>
    (COORDINATION_TOOLS[name].roles as readonly Role[]).includes(role),
  );
}

function summary(seat: Seat) {
  return {
    agentId: seat.id,
    title: seat.title,
    provider: seat.provider,
    role: seat.role,
    parentAgentId: seat.parentId,
    workspaceId: seat.workspaceId ?? null,
    cwd: seat.cwd,
    status: seat.status,
    archivedAt: seat.archivedAt,
    labels: Object.fromEntries(
      Object.entries(seat.labels).filter(
        ([key]) => key.startsWith("overmind.") && key !== TASK_AGREEMENT_LABEL,
      ),
    ),
  };
}

export interface CoordinatorDependencies {
  paseo: PaseoApi;
  seats: SeatStore;
  relay: Relay;
  tickets: CreationTickets;
  detections: DetectionLog;
  repetition: RepetitionTracker;
  intents: IntentStore;
  /** Registered profiles to create seats from; the SDK requires `provider/model`. */
  profiles: () => Promise<SeatProfile[]>;
  /** Creates the workspace's project protocol if missing and returns its absolute path. */
  protocol: (workspaceId: string) => Promise<string>;
}

/** Overmind's control plane: every call is checked against the caller's live role. */
export class Coordinator {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: CoordinatorDependencies) {}

  /** Serialize label mutations per Lead so checks and writes see one state. */
  private exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.locks.set(key, run);
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.locks.get(key) === run) this.locks.delete(key);
      });
    return run;
  }

  private seat(id: string): Promise<Seat | null> {
    return loadSeat(this.deps.paseo, this.deps.seats, id);
  }

  /** The live caller must hold a role the tool allows. */
  private async authorize(callerId: string, name: string) {
    const caller = await this.seat(callerId);
    if (!caller?.role || caller.archivedAt || caller.role === "peer")
      denied("Overmind tools require an active Supervisor or Lead");
    const tool = COORDINATION_TOOLS[name as CoordinationTool];
    if (!tool || !(tool.roles as readonly Role[]).includes(caller.role))
      denied(`${name} is outside the ${caller.role} role`);
    return { caller, tool };
  }

  async call(callerId: string, name: string, raw: unknown): Promise<unknown> {
    const { caller, tool } = await this.authorize(callerId, name);
    const input = tool.schema.parse(raw ?? {});
    const { paseo } = this.deps;
    switch (name as CoordinationTool) {
      case "create_supervisor_wake":
        return createSupervisorWake(caller.id, input as z.infer<typeof supervisorWakeInput>);
      case "create_agent":
        return this.createAgent(
          caller,
          input as z.infer<typeof COORDINATION_TOOLS.create_agent.schema>,
        );
      case "ask_supervisor":
        return this.askSupervisor(
          caller,
          input as z.infer<typeof COORDINATION_TOOLS.ask_supervisor.schema>,
        );
      case "answer_peer_question":
        return this.answerPeerQuestion(
          caller,
          input as z.infer<typeof COORDINATION_TOOLS.answer_peer_question.schema>,
        );
      case "dual_seat":
        return this.dualSeat(caller, input as z.infer<typeof COORDINATION_TOOLS.dual_seat.schema>);
      case "dual_review":
        return this.dualReview(
          caller,
          input as z.infer<typeof COORDINATION_TOOLS.dual_review.schema>,
        );
      case "send_agent_prompt":
        return this.sendPrompt(
          caller,
          input as z.infer<typeof COORDINATION_TOOLS.send_agent_prompt.schema>,
        );
      case "archive_agent": {
        const target = await this.seat((input as { agentId: string }).agentId);
        assertTarget(caller, name, target);
        this.deps.relay.forget(target.id);
        return paseo.agents.ref(target.id).archive();
      }
      case "overmind_task_review":
        return this.review(caller, input as z.infer<typeof supervisorTaskInput>);
      case "product_intent":
        return this.productIntent(
          caller,
          input as z.infer<typeof COORDINATION_TOOLS.product_intent.schema>,
        );
      case "sensor_log":
        return this.sensorLog(input as z.infer<typeof COORDINATION_TOOLS.sensor_log.schema>);
      case "contract_lock":
        return this.contractLock(
          caller,
          input as z.infer<typeof COORDINATION_TOOLS.contract_lock.schema>,
        );
      default:
        return this.inspect(caller, name, input);
    }
  }

  /** Read-only tools: agents, workspaces, providers and models. */
  private async inspect(caller: Seat, name: string, input: unknown): Promise<unknown> {
    const { paseo } = this.deps;
    switch (name as CoordinationTool) {
      case "list_agents": {
        const { includeArchived } = input as { includeArchived?: boolean };
        const page = await paseo.agents.list({ filter: { includeArchived } });
        const ids = page.entries.map((entry) => entry.agent.id);
        const overlays = await this.deps.seats.getMany(ids);
        return {
          agents: page.entries.map((entry) =>
            summary(seatFrom(entry.agent, overlays[entry.agent.id] ?? {})),
          ),
        };
      }
      case "get_agent_status": {
        const target = await this.seat((input as { agentId: string }).agentId);
        assertTarget(caller, name, target);
        this.assertNotAwaiting(caller, target);
        return {
          ...summary(target),
          lastUserMessageAt: target.lastUserMessageAt,
          peerQuestions: this.deps.relay.peerQuestions(target.id),
        };
      }
      case "get_agent_activity": {
        const { agentId: id, limit } = input as {
          agentId: string;
          limit?: number;
        };
        const target = await this.seat(id);
        assertTarget(caller, name, target);
        this.assertNotAwaiting(caller, target);
        const items = await recentTimeline(paseo, target.id, limit ?? 20);
        return {
          items: items.map((item) => ({
            type: item.type,
            text: item.text?.slice(0, 2000),
          })),
        };
      }
      case "list_workspaces": {
        const page = await paseo.workspaces.list();
        return {
          workspaces: page.entries.map((workspace) => ({
            workspaceId: workspace.id,
            name: workspace.name,
            project: workspace.projectDisplayName,
            directory: workspace.workspaceDirectory ?? null,
            kind: workspace.workspaceKind,
          })),
        };
      }
      case "list_providers":
        return paseo.providers.listAvailable();
      case "list_models":
        return paseo.providers.listModels((input as { provider: string }).provider);
      default:
        throw new Error(`Unknown Overmind tool ${name}`);
    }
  }

  private async sensorLog(filter: z.infer<typeof COORDINATION_TOOLS.sensor_log.schema>) {
    const entries = (await this.deps.detections.read()).filter(
      (entry) =>
        (!filter.agentId || entry.agentId === filter.agentId) &&
        (!filter.rule || entry.patterns.includes(filter.rule)) &&
        (filter.confirmed === undefined || entry.confirmed === filter.confirmed),
    );
    const antiPatterns: Record<string, number> = {};
    for (const entry of entries)
      for (const antiPattern of entry.antiPatterns)
        antiPatterns[antiPattern] = (antiPatterns[antiPattern] ?? 0) + 1;
    return {
      total: entries.length,
      antiPatterns,
      rules: DetectionLog.summarize(entries),
      entries: entries.slice(-(filter.limit ?? 50)).toReversed(),
    };
  }

  private async createAgent(
    caller: Seat,
    input: z.infer<typeof COORDINATION_TOOLS.create_agent.schema>,
  ) {
    const role = NEXT_ROLE[caller.role!]!;
    const workspaceId = role === "lead" ? input.workspaceId : caller.workspaceId;
    if (!workspaceId) denied("a Lead needs the target workspaceId");
    if (role === "peer" && input.workspaceId && input.workspaceId !== caller.workspaceId)
      denied("a Peer stays in its Lead's workspace");
    let text: string;
    if (role === "peer") {
      if (!input.brief)
        denied(
          "a Peer task needs brief: role, goal, hardConstraints, designChoices, owns and doneWhen (correctness, output, budget)",
        );
      if (input.brief.role === "write" && !input.brief.owns?.length)
        denied("a write Peer needs owns: the files or modules it may edit");
      text = peerBriefText(input.task, input.brief, input.prompt);
    } else {
      if (input.brief) denied("brief describes a Peer task; brief a Lead with prompt");
      if (!input.prompt) denied("a Lead needs prompt: the task it starts with");
      text = input.prompt;
    }
    const lead = role === "lead" ? null : caller;
    return this.exclusive(lead?.id ?? caller.id, async () => {
      const id = await this.spawn(caller, role, workspaceId, {
        ...input,
        prompt: text,
        readOnly: input.brief && input.brief.role !== "write",
      });
      this.deps.relay.expectFinish(id, caller.id);
      return { agentId: id, role, workspaceId, next: AWAIT_REPORT };
    });
  }

  /** Creates the caller's next role; callers hold the dispatching Lead's exclusive lock. */
  private async spawn(
    caller: Seat,
    role: Role,
    workspaceId: string,
    input: {
      prompt: string;
      task: string;
      labels?: Record<string, string>;
      effort?: string;
      newApproach?: string;
      recoveryEvidence?: string;
      recoveryOnly?: boolean;
      /** Overmind profile to create from; the role's default profile when omitted. */
      profile?: string;
      /** A read-only Peer cannot write tests, so the contract-lock check does not apply. */
      readOnly?: boolean;
    },
  ): Promise<string> {
    assertOwnVoice(`${input.prompt}
${input.newApproach ?? ""}`);
    const profile = await this.profileFor(role, input.profile);
    if (input.effort && !profile.efforts.includes(input.effort))
      denied(
        `effort ${input.effort} is not offered by ${role}; choose one of: ${
          profile.efforts.join(", ") || "none"
        }`,
      );
    const labels: Record<string, string> = { ...input.labels };
    labels["overmind.task.lane"] ??= caller.labels["overmind.task.lane"] ?? input.task;
    if (role === "peer") await this.admitPeer(caller, labels, input);
    const key = repetitionKey("", workspaceId, role, labels);
    const recovery = { ...input, workspaceId };
    const redirect = await this.checkWorkflow(caller, key, recovery);
    const peerKey = repetitionKey("", workspaceId, "peer", labels);
    const peerRedirect = role === "lead" && (await this.checkWorkflow(caller, peerKey, recovery));
    const name = await this.freeName();
    labels[NAME_LABEL] = name;
    const title = seatTitle(name, role, input.task);
    let brief = input.newApproach
      ? `${input.prompt}\n\nNew approach: ${input.newApproach}`
      : input.prompt;
    // A Lead owns its workspace; Peers share it, so only a Lead names it.
    if (role === "lead") {
      await this.deps.paseo.workspaces.ref(workspaceId).setTitle(title);
      // An absolute path: a worktree's own root does not hold the main checkout's .overmind.
      brief += `\n\nWorkspace protocol: ${await this.deps.protocol(workspaceId)}`;
    }
    const handle = await this.deps.paseo.workspaces.ref(workspaceId).agents.create({
      config: {
        provider: `${profile.provider}/${profile.model}`,
        ...(input.effort ? { thinkingOptionId: input.effort } : {}),
      },
      parent: caller.id,
      title,
      prompt: brief,
      labels,
      env: {
        [CREATION_TICKET_ENV]: this.deps.tickets.issue(role, caller.id),
      },
    });
    if (redirect) await this.redirectWorkflow(key, input.newApproach!, redirect);
    if (peerRedirect) await this.redirectWorkflow(peerKey, input.newApproach!, peerRedirect);
    return handle.id;
  }

  /** A Lead may dispatch this Peer: not stalled, in scope, contract locked for tests. */
  private async admitPeer(
    lead: Seat,
    labels: Record<string, string>,
    input: { prompt: string; readOnly?: boolean },
  ): Promise<void> {
    if (lead.labels["overmind.workflow.recovery_only"])
      throw new Error(
        "OVERMIND_WORKFLOW_STALLED: finish the recovery diagnostics before dispatching Peers",
      );
    assertScopeDispatch(lead);
    if (!input.readOnly && (await assertPeerTask(labels, lead, input.prompt)))
      labels["overmind.task.kind"] = "test-generation";
  }

  private async checkWorkflow(
    caller: Seat,
    key: string,
    recovery: {
      newApproach?: string;
      recoveryEvidence?: string;
      recoveryOnly?: boolean;
      workspaceId?: string;
    },
  ): Promise<string | false> {
    const { newApproach, recoveryEvidence, workspaceId } = recovery;
    const labels = await this.deps.seats.get(key);
    if (!escalatedAntiPatterns(labels).length) return false;
    if (
      caller.role !== "supervisor" ||
      !newApproach ||
      labels["overmind.workflow.last_approach"] === newApproach.trim().toLowerCase()
    )
      throw new Error(
        "OVERMIND_WORKFLOW_STALLED: this lane exhausted its budget across agents/candidates. Ask the Supervisor to reconcile the existing evidence and send a different newApproach; do not replace the agent or rerun the same gates.",
      );
    if (recovery.recoveryOnly) return false;
    const fingerprint = await this.recoveryFingerprint(caller, recoveryEvidence, workspaceId).catch(
      (error: unknown) => recoveryRequired(error instanceof Error ? error.message : String(error)),
    );
    if (labels["overmind.workflow.recovery_sha256"] === fingerprint)
      recoveryRequired("this artifact was already used; reproduce and verify the new recovery");
    return fingerprint;
  }

  private async recoveryFingerprint(
    caller: Seat,
    recoveryEvidence: string | undefined,
    workspaceId: string | undefined,
  ): Promise<string> {
    if (!recoveryEvidence || !workspaceId) throw new Error("no recoveryEvidence was given");
    const workspace = await this.deps.paseo.workspaces.ref(workspaceId).refresh();
    const cwd = workspace?.workspaceDirectory ?? workspace?.projectRootPath;
    if (!cwd) throw new Error("workspace is unavailable");
    const { content } = await readWorkspaceArtifact(
      { cwd, workspaceId, labels: {}, id: caller.id },
      recoveryEvidence,
    );
    if (content.length > 64 * 1024) throw new Error("artifact exceeds 64 KiB");
    const artifact = recoveryArtifactSchema.safeParse(JSON.parse(content.toString("utf8")));
    if (!artifact.success)
      throw new Error("the artifact needs top-level command (string) and exitCode: 0");
    return createHash("sha256").update(content).digest("hex");
  }

  private async redirectWorkflow(
    key: string,
    newApproach: string,
    recoveryFingerprint: string,
  ): Promise<void> {
    await this.deps.repetition.redirect(key);
    await this.deps.seats.merge(key, {
      "overmind.workflow.last_approach": newApproach.trim().toLowerCase(),
      "overmind.workflow.recovery_sha256": recoveryFingerprint,
    });
  }

  private async profileFor(role: Role, id: string = PROFILE_SLOTS[role].id): Promise<SeatProfile> {
    const profile = (await this.deps.profiles()).find(
      (entry) => entry.role === role && entry.provider === id,
    );
    if (profile) return profile;
    throw new Error(`Chưa cấu hình model cho Overmind ${role}. Mở Overmind Command → Settings.`);
  }

  private async productIntent(
    caller: Seat,
    input: z.infer<typeof COORDINATION_TOOLS.product_intent.schema>,
  ) {
    const { intents } = this.deps;
    if (input.action === "read") return intents.read(input.project);
    if (caller.role !== "supervisor")
      denied(`product_intent ${input.action} belongs to the Supervisor`);
    if (input.action === "ask") {
      const questions = await intents.ask(input.project, input.questions);
      await this.deps.seats.merge(caller.id, {
        [INTENT_OPEN_LABEL]: String(await intents.openCount()),
      });
      return {
        questions,
        next: "Put these questions to the Human now in your reply, in the Human's language, then end your turn. When the Human answers, call record with their exact words and the questionId.",
      };
    }
    const { messages } = humanReviewContext(await recentTimeline(this.deps.paseo, caller.id, 0));
    const unquoted = input.answers
      .flatMap((answer) => answer.humanQuotes)
      .filter((quote) => !messages.some((message) => message.includes(quote)));
    if (unquoted.length)
      throw new Error(
        `OVERMIND_INTENT_DENIED: these quotes are not in the Human's messages to you: ${unquoted
          .map((quote) => JSON.stringify(quote))
          .join(", ")}`,
      );
    const recorded = await intents.record(
      input.project,
      input.answers.map(({ question, answer, humanQuotes }) => ({
        question,
        answer,
        humanQuotes,
      })),
      input.answers.flatMap((answer) => (answer.questionId ? [answer.questionId] : [])),
    );
    const open = await intents.openCount();
    await this.deps.seats.merge(caller.id, {
      [INTENT_OPEN_LABEL]: open ? String(open) : "",
    });
    return { recorded, open: (await intents.read(input.project)).open };
  }

  private async askSupervisor(
    lead: Seat,
    input: z.infer<typeof COORDINATION_TOOLS.ask_supervisor.schema>,
  ) {
    const supervisor = lead.parentId ? await this.seat(lead.parentId) : null;
    if (supervisor?.role !== "supervisor" || supervisor.archivedAt)
      denied("this Lead has no live Supervisor");
    const lines = [
      `[Overmind · Lead question] ${lead.title ?? "Lead"} (${
        lead.id
      }) needs your decision and waits idle for it; its own Peers may still be working.`,
      `Question:\n${input.question}`,
      ...(input.context ? [`Context:\n${input.context}`] : []),
      ...(input.options?.length
        ? [`Options:\n${input.options.map((option) => `- ${option}`).join("\n")}`]
        : []),
      `Answer with send_agent_prompt to ${lead.id}. If the answer depends on the Human's product intent or changes the agreed scope, ask the Human first, then send the decision as your own instruction, not as the Human's words.`,
    ];
    await this.deps.relay.expectAnswer(lead.id);
    await this.deps.relay.deliver(this.deps.paseo, supervisor.id, {
      text: lines.join("\n\n"),
      sourceAgentId: lead.id,
    });
    return {
      supervisorId: supervisor.id,
      next: "End your turn now and wait idle. The Supervisor's answer arrives as a new message; your Peers' reports still reach you meanwhile.",
    };
  }

  private async answerPeerQuestion(
    lead: Seat,
    input: z.infer<typeof COORDINATION_TOOLS.answer_peer_question.schema>,
  ) {
    const peer = await this.seat(input.agentId);
    assertTarget(lead, "answer_peer_question", peer);
    const current = await this.deps.paseo.agents.ref(peer.id).refresh();
    const request = current?.agent.pendingPermissions?.find(
      (entry) => entry.id === input.requestId,
    );
    if (!request)
      throw new Error(
        `OVERMIND_QUESTION_NOT_FOUND: ${input.requestId} is not pending on ${peer.id}`,
      );
    if (request.kind !== "question")
      throw new Error(`OVERMIND_QUESTION_KIND: ${input.requestId} is not a question permission`);
    const questions = Array.isArray(
      (request.input as { questions?: unknown } | undefined)?.questions,
    )
      ? (request.input as { questions: unknown[] }).questions
      : [];
    if (!questions.length)
      throw new Error(`OVERMIND_QUESTION_EMPTY: ${input.requestId} has no questions`);
    const answers: Record<string, string> = {};
    for (const [index, raw] of questions.entries()) {
      const question = raw as {
        header?: unknown;
        question?: unknown;
        title?: unknown;
      };
      const keys = [
        `Question ${index + 1}`,
        typeof question.header === "string" ? question.header : null,
        typeof question.question === "string" ? question.question : null,
        typeof question.title === "string" ? question.title : null,
      ].filter((key): key is string => Boolean(key));
      const answer = keys.map((key) => input.answers[key]).find((value) => value !== undefined);
      if (!answer)
        throw new Error(`OVERMIND_ANSWER_MISSING: answer question ${index + 1} before submitting`);
      answers[`Question ${index + 1}`] = answer;
      for (const key of keys) answers[key] = answer;
    }
    await this.deps.paseo.agents.ref(peer.id).respondToPermission({
      requestId: input.requestId,
      response: {
        behavior: "allow",
        updatedInput: { ...request.input, answers },
      },
    });
    this.deps.relay.clearPeerQuestion(peer.id, input.requestId);
    return { agentId: peer.id, requestId: input.requestId, accepted: true };
  }

  private dualSeat(lead: Seat, input: z.infer<typeof COORDINATION_TOOLS.dual_seat.schema>) {
    const workspaceId = lead.workspaceId;
    if (!workspaceId) denied("a dual-seat needs the Lead's workspace");
    const criteria = input.criteria ?? [];
    return this.exclusive(lead.id, async () => {
      const [peer, peerB] = await this.peerPair();
      // Without Peer B both directions run on one model, as before Peer B existed.
      const profiles = [peer, peerB ?? peer];
      const members = await this.spawnPanel(
        input.directions.map((direction, index) => {
          const side = String.fromCharCode(65 + index);
          return {
            side,
            label: direction.label,
            profile: profiles[index]!,
            input: {
              prompt: dualSeatBrief(input.question, side, direction, criteria),
              task: `Hướng ${side}: ${direction.label}`,
              labels: { [DUAL_SEAT_SIDE_LABEL]: side },
              effort: input.effort,
            },
          };
        }),
        lead,
        workspaceId,
      );
      await this.deps.relay.expectPanel(lead.id, input.question, criteria, members);
      return {
        peers: members.map((member) => ({
          side: member.side,
          agentId: member.id,
          model: member.model,
        })),
        ...(peerB
          ? {}
          : {
              note: "Overmind Peer B is not configured, so both directions run on the same model.",
            }),
        next: "End your turn now and wait idle. Overmind sends both results together in one report once every direction has reported; do not poll the Peers, sleep, or loop.",
      };
    });
  }

  private dualReview(lead: Seat, input: z.infer<typeof COORDINATION_TOOLS.dual_review.schema>) {
    const workspaceId = lead.workspaceId;
    if (!workspaceId) denied("a dual review needs the Lead's workspace");
    return this.exclusive(lead.id, async () => {
      const [peer, peerB] = await this.peerPair();
      if (!peerB || peerB.source === peer.source)
        denied(
          "dual_review needs Overmind Peer B configured on a different model from Overmind Peer (Overmind Command → Settings)",
        );
      const base = input.base ?? "HEAD";
      const frozen = await freezeDiff(lead.cwd, base);
      const members = await this.spawnPanel(
        [peer, peerB].map((profile, index) => {
          const side = String.fromCharCode(65 + index);
          return {
            side,
            label: "review",
            profile,
            input: {
              prompt: reviewPrompt(side, input.goal, frozen.path, base, lead.cwd),
              task: `Review ${side}`,
              labels: { [DUAL_SEAT_SIDE_LABEL]: side, "overmind.task.kind": "review" },
              readOnly: true,
            },
          };
        }),
        lead,
        workspaceId,
      );
      await this.deps.relay.expectPanel(lead.id, input.goal, [], members, {
        subject: frozen.path,
      });
      return {
        diff: frozen.path,
        sha256: frozen.sha256,
        reviewers: members.map((member) => ({
          side: member.side,
          agentId: member.id,
          model: member.model,
        })),
        next: "End your turn now and wait idle. Overmind sends both reviews together in one report; do not poll the reviewers, sleep, or loop.",
      };
    });
  }

  /** The default Peer profile and Peer B, or null when Peer B is not configured. */
  private async peerPair(): Promise<[SeatProfile, SeatProfile | null]> {
    const profiles = await this.deps.profiles();
    const peer = await this.profileFor("peer");
    return [peer, profiles.find((entry) => entry.provider === PROFILE_SLOTS.peerB.id) ?? null];
  }

  /** Spawns every member or none: a lone member never converges, so it is withdrawn. */
  private async spawnPanel(
    seats: readonly {
      side: string;
      label: string;
      profile: SeatProfile;
      input: Parameters<Coordinator["spawn"]>[3];
    }[],
    lead: Seat,
    workspaceId: string,
  ): Promise<PanelMember[]> {
    const members: PanelMember[] = [];
    try {
      for (const seat of seats) {
        const id = await this.spawn(lead, "peer", workspaceId, {
          ...seat.input,
          profile: seat.profile.provider,
          readOnly: true,
        });
        members.push({ id, side: seat.side, label: seat.label, model: seat.profile.source });
      }
    } catch (error) {
      for (const member of members)
        await this.deps.paseo.agents
          .ref(member.id)
          .archive()
          .catch(() => undefined);
      throw error;
    }
    return members;
  }

  private async freeName(): Promise<string> {
    const page = await this.deps.paseo.agents.list();
    const taken = new Set(
      page.entries.map(
        (entry) => entry.agent.labels?.[NAME_LABEL] ?? entry.agent.title?.split(" - ")[0] ?? "",
      ),
    );
    return pickName(taken);
  }

  private assertNotAwaiting(caller: Seat, target: Seat): void {
    // A Supervisor answering its Lead's question may read the Lead's work.
    if (this.deps.relay.isAsking(target.id)) return;
    if (this.deps.relay.awaitsReport(target.id, caller.id))
      throw new Error(
        `OVERMIND_AWAIT_REPORT: ${target.id} is still working on what you sent it. ${AWAIT_REPORT}`,
      );
  }

  private async sendPrompt(
    caller: Seat,
    input: z.infer<typeof COORDINATION_TOOLS.send_agent_prompt.schema>,
  ) {
    const target = await this.seat(input.agentId);
    assertTarget(caller, "send_agent_prompt", target);
    if (caller.role === "lead" && caller.labels["overmind.workflow.recovery_only"])
      throw new Error(
        "OVERMIND_WORKFLOW_STALLED: finish the recovery diagnostics before dispatching Peers",
      );
    const lead = target.role === "lead" ? target : caller;
    return this.exclusive(lead.id, async () => {
      assertScopeDispatch(lead);
      const key = repetitionKey(target.id, target.workspaceId, target.role, target.labels);
      const workflowRedirect =
        key.startsWith("workflow:") &&
        (await this.checkWorkflow(caller, key, { ...input, workspaceId: target.workspaceId }));
      const peerKey = repetitionKey(target.id, target.workspaceId, "peer", target.labels);
      const peerRedirect =
        caller.role === "supervisor" &&
        target.role === "lead" &&
        peerKey.startsWith("workflow:") &&
        (await this.checkWorkflow(caller, peerKey, { ...input, workspaceId: target.workspaceId }));
      if (target.role === "peer" && (await assertPeerTask(target.labels, lead, input.prompt)))
        await this.deps.seats.merge(target.id, {
          "overmind.task.kind": "test-generation",
        });
      const stalled = escalatedAntiPatterns(target.labels);
      if (stalled.length && !input.newApproach)
        throw new Error(
          `OVERMIND_REDIRECT_REQUIRED: ${target.id} repeated ${stalled.join(
            ", ",
          )} without progress; resend with newApproach describing a different direction`,
        );
      const text = this.dispatchPrompt(caller, input);
      assertOwnVoice(text);
      await this.deps.paseo.agents.ref(target.id).send(text, {
        sourceAgentId: caller.id,
        activeTurnBehavior: input.activeTurnBehavior ?? "steer",
      });
      await this.awaitRestore(target);
      if (caller.role === "supervisor") {
        await this.deps.seats.merge(target.id, {
          "overmind.workflow.recovery_only": input.recoveryOnly ? "true" : "",
        });
        await this.deps.relay.answered(target.id);
      }
      if (input.newApproach && !input.recoveryOnly) await this.deps.repetition.redirect(target.id);
      if (workflowRedirect) await this.redirectWorkflow(key, input.newApproach!, workflowRedirect);
      if (peerRedirect) await this.redirectWorkflow(peerKey, input.newApproach!, peerRedirect);
      // Paseo cannot retitle an agent after creation; the Lead's workspace carries the current work.
      const name = target.labels[NAME_LABEL];
      if (input.task && name && target.role === "lead" && target.workspaceId)
        await this.deps.paseo.workspaces
          .ref(target.workspaceId)
          .setTitle(seatTitle(name, "lead", input.task));
      this.deps.relay.expectFinish(target.id, caller.id);
      return { agentId: target.id, accepted: true, next: AWAIT_REPORT };
    });
  }

  /**
   * Paseo accepts a prompt to an archived agent before it restores it, and a failed
   * restore only reaches the daemon log. Confirm the restore so a caller never reports a
   * delivery that did not happen.
   */
  private async awaitRestore(target: Seat) {
    if (!target.archivedAt) return;
    const ref = this.deps.paseo.agents.ref(target.id);
    for (let waited = 0; ; waited += RESTORE_POLL_MS) {
      const snapshot = await ref.refresh();
      if (snapshot && !snapshot.agent.archivedAt) return;
      if (waited >= RESTORE_TIMEOUT_MS) break;
      await new Promise((resolve) => setTimeout(resolve, RESTORE_POLL_MS));
    }
    throw new Error(
      `OVERMIND_RESTORE_FAILED: ${target.id} is still archived ${RESTORE_TIMEOUT_MS / 1000} s after the prompt, so it never received it. Do not report it as delegated: tell the user the restore failed (they can press Unarchive in the app), or hand the task to a new agent.`,
    );
  }

  private dispatchPrompt(
    caller: Seat,
    input: z.infer<typeof COORDINATION_TOOLS.send_agent_prompt.schema>,
  ): string {
    const text = input.newApproach
      ? `${input.prompt}\n\nNew approach (replaces the one that kept failing): ${input.newApproach}`
      : input.prompt;
    if (!input.recoveryOnly) return text;
    if (caller.role !== "supervisor" || !input.newApproach)
      throw new Error("OVERMIND_ROLE_DENIED: recoveryOnly requires a Supervisor and newApproach");
    return `${text}\n\nRecovery diagnostics only: reconcile existing evidence and run bounded reproduction checks; do not dispatch another candidate, package/release attempt or replacement agent. Once the reproduction passes, write ${RECOVERY_ARTIFACT} yourself, relative to your workspace root even when the work lives in another directory: JSON with top-level command, exitCode 0 and finishedAt (an ISO time, so a later recovery is not refused as already used). Record only a command you ran and saw exit 0. Overmind owns that directory and git ignores it, so this needs no approval even when the project is read-only. Return that path or a precise blocker. The workflow budget remains exhausted until that evidence is accepted on the next dispatch.`;
  }

  private review(supervisor: Seat, input: z.infer<typeof supervisorTaskInput>) {
    return this.exclusive(input.agentId, async () => {
      const target = await this.seat(input.agentId);
      assertReviewTarget(supervisor, target);
      const timeline = await recentTimeline(this.deps.paseo, supervisor.id, 0);
      if (input.action === "context")
        return {
          humanMessages: humanReviewContext(timeline).messages,
          agreement: readTaskAgreement(target),
          turnId: target.labels["overmind.turn.id"] ?? null,
          status: target.labels["overmind.task.status"] ?? null,
          peerQuestions: this.deps.relay.peerQuestions(target.id),
        };
      if (input.action === "agreement") {
        const agreement = createTaskAgreement(supervisor, target, input, timeline);
        const resumed = target.labels["overmind.review.decision"] === "needs_human";
        await this.deps.seats.merge(target.id, {
          [TASK_AGREEMENT_LABEL]: JSON.stringify(agreement),
          ...(resumed
            ? {
                "overmind.review.decision": "",
                "overmind.task.status":
                  target.status === "idle" && target.labels["overmind.turn.outcome"] === "completed"
                    ? "READY_FOR_REVIEW"
                    : "IN_PROGRESS",
              }
            : {}),
        });
        return { agreement };
      }
      const labels = supervisorReviewLabels(supervisor, target, input, timeline);
      assertReviewable(target, labels);
      await this.deps.seats.merge(target.id, labels);
      if (input.decision === "accepted")
        await this.deps.repetition.resolve(
          target.id,
          target.workspaceId,
          target.role,
          target.labels,
        );
      return { agentId: target.id, labels };
    });
  }

  private contractLock(lead: Seat, input: z.infer<typeof COORDINATION_TOOLS.contract_lock.schema>) {
    return this.exclusive(lead.id, async () => {
      if (input.action === "lock") {
        const lock = await createContractLock(lead, input.schemaPath, input.apiContractPath);
        await this.deps.seats.merge(lead.id, {
          [CONTRACT_LABEL]: JSON.stringify(lock),
        });
      } else if (input.action === "unlock") {
        await this.deps.seats.merge(lead.id, { [CONTRACT_LABEL]: "" });
      }
      const current = await this.seat(lead.id);
      return { lock: current ? readContractLock(current) : null };
    });
  }
}
