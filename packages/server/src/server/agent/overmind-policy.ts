import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentPromptInput, AgentSessionConfig } from "./agent-sdk-types.js";
import { parseAgentMessages } from "./agent-messages/envelope.js";
import { assertOvermindContractLocked, OVERMIND_CONTRACT_LABEL } from "./overmind-contract.js";

type Role = "supervisor" | "lead" | "peer";
const NEXT_ROLE: Partial<Record<Role, Role>> = { supervisor: "lead", lead: "peer" };
export const OVERMIND_REVIEW_STATUSES = new Map([
  ["accepted", "DONE"],
  ["reopened", "IN_PROGRESS"],
  ["needs_human", "WAITING_FOR_HUMAN"],
]);
const PROVIDER_ROLES = new Map<string, Role>([
  ["overmind-supervisor", "supervisor"],
  ["overmind-lead", "lead"],
  ["overmind-peer", "peer"],
]);
const COORDINATION_TOOLS = new Set([
  "create_agent",
  "send_agent_prompt",
  "list_agents",
  "get_agent_status",
  "get_agent_activity",
  "list_workspaces",
  "list_providers",
  "list_models",
  "list_profiles",
  "inspect_provider",
  "cancel_agent",
  "archive_agent",
]);
interface Seat {
  id: string;
  cwd?: string;
  config: Pick<AgentSessionConfig, "provider" | "featureValues">;
  workspaceId?: string;
  labels: Record<string, string>;
}

export function overmindRole(config: Seat["config"]): Role | undefined {
  const role = PROVIDER_ROLES.get(config.provider);
  if (role && config.featureValues?.overmindRole && config.featureValues.overmindRole !== role)
    throw new Error("OVERMIND_ROLE_DENIED: provider and persisted role disagree");
  return role;
}

/** Reject a stale review inside the daemon's serialized metadata mutation. */
export function assertOvermindReviewUpdate(
  agent: Seat & { lifecycle: string; activeTurnId: string | null; lastUserMessageAt: Date | null },
  labels: Record<string, string> | undefined,
): void {
  if (!labels || !Object.keys(labels).some((key) => key.startsWith("overmind.review."))) return;
  const decision = labels["overmind.review.decision"];
  const expectedStatus = OVERMIND_REVIEW_STATUSES.get(decision);
  if (
    !overmindRole(agent.config) ||
    agent.lifecycle !== "idle" ||
    agent.activeTurnId ||
    !["accepted", "reopened", "needs_human"].includes(decision) ||
    !labels["overmind.review.evidence"]?.trim() ||
    agent.labels["overmind.turn.outcome"] !== "completed" ||
    !labels["overmind.review.turn_id"] ||
    labels["overmind.review.turn_id"] !== agent.labels["overmind.turn.id"] ||
    labels["overmind.review.message_at"] !== agent.lastUserMessageAt?.toISOString() ||
    labels["overmind.review.message_at"] !== agent.labels["overmind.turn.message_at"] ||
    labels["overmind.task.status"] !== expectedStatus
  )
    throw new Error(
      "OVERMIND_REVIEW_CONFLICT: task changed or is not ready for evidence-backed review",
    );
}

export function assertOvermindTool(
  caller: Seat,
  name: string,
  input: Record<string, unknown>,
  getAgent: (id: string) => Seat | null | undefined,
): void {
  const role = overmindRole(caller.config);
  if (!role) return;
  if (name === "overmind_task_review") {
    assertReviewToolTarget(caller, input, getAgent);
    return;
  }
  if (name === "contract_lock") {
    if (role !== "lead" || input.serverId)
      throw new Error("OVERMIND_ROLE_DENIED: only the local Lead can manage its contract lock");
    return;
  }
  if (role === "peer" || !COORDINATION_TOOLS.has(name) || input.serverId)
    throw new Error("OVERMIND_ROLE_DENIED: tool or destination is outside your role");
  if (
    [
      "send_agent_prompt",
      "cancel_agent",
      "archive_agent",
      "get_agent_status",
      "get_agent_activity",
    ].includes(name)
  ) {
    const target = typeof input.agentId === "string" ? getAgent(input.agentId) : undefined;
    assertOvermindTarget(caller, role, name, target);
  }
  if (name === "create_agent") {
    const provider =
      typeof input.provider === "string" ? input.provider.split("/", 1)[0] : undefined;
    if (
      provider !== (role === "supervisor" ? "overmind-lead" : "overmind-peer") ||
      (role === "lead" && input.workspaceId && input.workspaceId !== caller.workspaceId) ||
      input.detached
    )
      throw new Error(
        "OVERMIND_ROLE_DENIED: create only the next attached provider in an authorized workspace",
      );
  }
}

function assertReviewToolTarget(
  caller: Seat,
  input: Record<string, unknown>,
  getAgent: (id: string) => Seat | null | undefined,
): void {
  const target = typeof input.agentId === "string" ? getAgent(input.agentId) : undefined;
  if (
    overmindRole(caller.config) !== "supervisor" ||
    input.serverId ||
    !target ||
    overmindRole(target.config) !== "lead" ||
    getParentAgentIdFromLabels(target.labels) !== caller.id
  )
    throw new Error("OVERMIND_ROLE_DENIED: review only your assigned Lead's handback");
}

function assertScopeDispatch(
  config: Seat["config"],
  labels: Record<string, string> | undefined,
  getAgent: (id: string) => Seat | null | undefined,
): void {
  const role = overmindRole(config);
  if (role !== "lead" && role !== "peer") return;
  const leadLabels =
    role === "lead" ? labels : getAgent(getParentAgentIdFromLabels(labels ?? {}) ?? "")?.labels;
  if (leadLabels?.["overmind.review.decision"] === "needs_human")
    throw new Error(
      "OVERMIND_SCOPE_WAITING_HUMAN: the requested scope change requires Human input",
    );
}

/** The daemon gate is shared by creation, queued delivery, steering and owner prompts. */
export async function assertOvermindPeerTask(
  config: Seat["config"],
  workspaceId: string | undefined,
  labels: Record<string, string> | undefined,
  prompt: AgentPromptInput | undefined,
  getAgent: (id: string) => Seat | null | undefined,
): Promise<boolean> {
  assertScopeDispatch(config, labels, getAgent);
  if (overmindRole(config) !== "peer") return false;
  let text = "";
  if (typeof prompt === "string") text = prompt;
  else if (prompt)
    text = prompt
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
  const messages = parseAgentMessages(text) ?? [{ source: null, text }];
  // shortcut: free-form intent is heuristic; add typed tasks before claiming semantic enforcement.
  if (
    labels?.["overmind.task.kind"] !== "test-generation" &&
    !messages.some(
      (message) =>
        message.source?.kind !== "agent-notification" &&
        /\btdd\b|\b(?:write|generate|create|add|implement|mint|build|author)\b[^\n.!?]{0,120}\b(?:tests?|testing|specs?)\b|(?:viết|tạo|sinh|thêm|bổ sung)[^\n.!?]{0,120}(?:\btests?\b|kiểm\s+thử)/i.test(
          message.text.replace(
            /\b(?:do not|don't|never|must not|cannot)\b[^\n.!?]*|(?:không|đừng)[^\n.!?]*/gi,
            "",
          ),
        ),
    )
  )
    return false;
  const parentId = getParentAgentIdFromLabels(labels ?? {});
  const parent = parentId ? getAgent(parentId) : undefined;
  if (!parent || overmindRole(parent.config) !== "lead" || parent.workspaceId !== workspaceId)
    throw new Error("OVERMIND_CONTRACT_DENIED: Peer has no owning Lead in this workspace");
  const lock = parent.labels[OVERMIND_CONTRACT_LABEL];
  await assertOvermindContractLocked(parent);
  const current = getAgent(parent.id);
  if (current?.labels[OVERMIND_CONTRACT_LABEL] !== lock || current.workspaceId !== workspaceId)
    throw new Error(
      "OVERMIND_CONTRACT_DENIED: contract lock changed during validation; retry the task",
    );
  return true;
}

function assertOvermindTarget(caller: Seat, role: Role, name: string, target?: Seat | null): void {
  const expected = NEXT_ROLE[role];
  const ownershipRequired = role === "lead" || ["cancel_agent", "archive_agent"].includes(name);
  if (
    !target ||
    overmindRole(target.config) !== expected ||
    (ownershipRequired && getParentAgentIdFromLabels(target.labels) !== caller.id) ||
    (role === "lead" && target.workspaceId !== caller.workspaceId)
  ) {
    throw new Error(
      "OVERMIND_ROLE_DENIED: target role, ownership or workspace is outside your authority",
    );
  }
}

export function assertOvermindCreation(
  config: Seat["config"],
  workspaceId: string | undefined,
  labels: Record<string, string> | undefined,
  getAgent: (id: string) => Seat | null | undefined,
): void {
  const role = overmindRole(config);
  const parentId = getParentAgentIdFromLabels(labels ?? {});
  const parent = parentId ? getAgent(parentId) : undefined;
  const parentRole = parent ? overmindRole(parent.config) : undefined;
  if (!role && !parentRole) return;
  if (!parentId && role === "supervisor") return;
  const expected = parentRole ? NEXT_ROLE[parentRole] : undefined;
  if (
    !parent ||
    !expected ||
    role !== expected ||
    !workspaceId ||
    (parentRole === "lead" && workspaceId !== parent.workspaceId)
  )
    throw new Error(
      "OVERMIND_ROLE_DENIED: create only the next attached role; Peers must stay in their Lead's workspace",
    );
}

export function assertOvermindPrompt(
  target: Seat,
  prompt: AgentPromptInput,
  getAgent: (id: string) => Seat | null | undefined,
): void {
  const targetRole = overmindRole(target.config);
  const text =
    typeof prompt === "string"
      ? prompt
      : prompt
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
  const messages = parseAgentMessages(text) ?? [{ source: null }];
  for (const { source } of messages) {
    const sender = source ? getAgent(source.agentId) : undefined;
    const senderRole = sender ? overmindRole(sender.config) : undefined;
    if (!targetRole && !senderRole) continue;
    if (!source) continue;
    if (!sender || !isDirectEdge(sender, target))
      throw new Error(
        "OVERMIND_ROLE_DENIED: agent messages require a Supervisor-Lead link or an owned Lead-Peer edge",
      );
  }
}

function isDirectEdge(a: Seat, b: Seat): boolean {
  if (!a.workspaceId || !b.workspaceId) return false;
  const aRole = overmindRole(a.config);
  const bRole = overmindRole(b.config);
  if ((aRole === "supervisor" && bRole === "lead") || (aRole === "lead" && bRole === "supervisor"))
    return true;
  if (a.workspaceId !== b.workspaceId) return false;
  const isChild = (parent: Seat, child: Seat) => {
    const role = overmindRole(parent.config);
    const expected = role ? NEXT_ROLE[role] : undefined;
    return (
      expected &&
      expected === overmindRole(child.config) &&
      getParentAgentIdFromLabels(child.labels) === parent.id
    );
  };
  return Boolean(isChild(a, b) || isChild(b, a));
}
