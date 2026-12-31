import { describe, expect, test } from "vitest";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import {
  assertOvermindCreation,
  assertOvermindPeerTask,
  assertOvermindReviewUpdate,
  assertOvermindPrompt,
  assertOvermindTool,
  overmindRole,
} from "./overmind-policy.js";
import { prepareAgentMessage } from "./agent-messages/envelope.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OVERMIND_CONTRACT_LABEL, createOvermindContractLock } from "./overmind-contract.js";
import {
  createTaskAgreement,
  assertSupervisorReviewTarget,
  supervisorReviewLabels,
  TASK_AGREEMENT_LABEL,
} from "./overmind-review.js";

import {
  isAgentSkillAllowed,
  isPaseoToolEnabled,
  resolvePaseoToolPolicy,
} from "./paseo-tool-policy.js";

describe("Paseo tool policy", () => {
  test("scope-change waits stop Lead and Peer dispatch until the agreement is reconciled", async () => {
    const lead = {
      id: "l",
      config: { provider: "overmind-lead" },
      labels: {
        "overmind.review.decision": "needs_human",
        "overmind.review.agreement_id": "a1",
        "overmind.task.agreement": JSON.stringify({ id: "a1" }),
      },
    };
    const peer = {
      config: { provider: "overmind-peer" },
      labels: { "paseo.parent-agent-id": "l" },
    };
    const lookup = (id: string) => (id === "l" ? lead : undefined);
    await expect(
      assertOvermindPeerTask(lead.config, "w", lead.labels, "Continue", lookup),
    ).rejects.toThrow("OVERMIND_SCOPE_WAITING_HUMAN");
    await expect(
      assertOvermindPeerTask(peer.config, "w", peer.labels, "Review", lookup),
    ).rejects.toThrow("OVERMIND_SCOPE_WAITING_HUMAN");
    lead.labels["overmind.review.decision"] = "";
    lead.labels["overmind.task.agreement"] = JSON.stringify({ id: "a2" });
    await expect(
      assertOvermindPeerTask(lead.config, "w", lead.labels, "Continue", lookup),
    ).resolves.toBe(false);
    await expect(
      assertOvermindPeerTask(peer.config, "w", peer.labels, "Review", lookup),
    ).resolves.toBe(false);
  });
  test("Supervisor agreements use existing human messages and only their assigned Lead", () => {
    const supervisor = { id: "s", config: { provider: "overmind-supervisor" }, labels: {} };
    const lead = {
      id: "l",
      config: { provider: "overmind-lead" },
      workspaceId: "project",
      labels: { "paseo.parent-agent-id": "s" },
    };
    const input = {
      agentId: "l",
      scope: "Keep the API stable",
      acceptanceCriteria: ["Existing API passes"],
      humanQuotes: ["Keep the API stable"],
    };
    const history = [{ type: "user_message" as const, text: "Keep the API stable" }];
    expect(createTaskAgreement(supervisor, lead, input, history)).toMatchObject({
      supervisorId: "s",
      scope: input.scope,
      acceptanceCriteria: input.acceptanceCriteria,
    });
    expect(() => createTaskAgreement(supervisor, lead, input, [])).toThrow("human");
    expect(() =>
      createTaskAgreement(
        supervisor,
        lead,
        { ...input, humanQuotes: ["Invented approval"] },
        history,
      ),
    ).toThrow("human");
    expect(() => assertSupervisorReviewTarget(lead, lead)).toThrow("OVERMIND_ROLE_DENIED");
    expect(() =>
      assertSupervisorReviewTarget(supervisor, {
        ...lead,
        labels: { "paseo.parent-agent-id": "another" },
      }),
    ).toThrow("OVERMIND_ROLE_DENIED");
  });
  test("Sup accepts complete evidence, reopens within scope and keeps scope changes blocked until human input", () => {
    const supervisor = { id: "s", config: { provider: "overmind-supervisor" }, labels: {} };
    const lead = {
      id: "l",
      config: { provider: "overmind-lead" },
      workspaceId: "project",
      lastUserMessageAt: new Date("2026-10-26T04:00:00Z"),
      labels: { "paseo.parent-agent-id": "s" } as Record<string, string>,
    };
    const history = [{ type: "user_message" as const, text: "Keep the API stable" }];
    const agreementInput = {
      agentId: "l",
      scope: "Keep the API stable",
      acceptanceCriteria: ["API passes"],
      humanQuotes: ["Keep the API stable"],
    };
    const agreement = createTaskAgreement(supervisor, lead, agreementInput, history);
    lead.labels[TASK_AGREEMENT_LABEL] = JSON.stringify(agreement);
    const review = {
      action: "review" as const,
      agentId: "l",
      turnId: "t1",
      agreementId: agreement.id,
      scope: "within_agreement" as const,
      decision: "accepted" as const,
      evidence: "Artifact checked",
      checks: [{ criterion: "API passes", evidence: "API regression passed" }],
    };
    for (const text of ["tiếp đi", "xong chưa?", "status?"]) {
      const statusHistory = [...history, { type: "user_message" as const, text }];
      expect(createTaskAgreement(supervisor, lead, agreementInput, statusHistory).id).toBe(
        agreement.id,
      );
      expect(
        supervisorReviewLabels(supervisor, lead, review, statusHistory)["overmind.task.status"],
      ).toBe("DONE");
    }
    expect(() =>
      supervisorReviewLabels(supervisor, lead, review, [
        ...history,
        { type: "user_message", text: "Dừng lại, không được deploy" },
      ]),
    ).toThrow("reconcile");
    expect(supervisorReviewLabels(supervisor, lead, review, history)["overmind.task.status"]).toBe(
      "DONE",
    );
    expect(
      supervisorReviewLabels(
        supervisor,
        lead,
        { ...review, decision: "reopened", checks: [] },
        history,
      )["overmind.task.status"],
    ).toBe("IN_PROGRESS");
    expect(() =>
      supervisorReviewLabels(supervisor, lead, { ...review, checks: [] }, history),
    ).toThrow("every agreed criterion");
    expect(() =>
      supervisorReviewLabels(
        supervisor,
        lead,
        { ...review, scope: "change_required", requestedChange: "Break API" },
        history,
      ),
    ).toThrow("scope changes");
    expect(() =>
      createTaskAgreement(
        supervisor,
        lead,
        { ...agreementInput, acceptanceCriteria: ["Lower bar"] },
        history,
      ),
    ).toThrow("human input");
    const wait = supervisorReviewLabels(
      supervisor,
      lead,
      {
        ...review,
        decision: "needs_human",
        scope: "change_required",
        requestedChange: "Break API",
      },
      history,
    );
    expect(wait["overmind.task.status"]).toBe("WAITING_FOR_HUMAN");
    Object.assign(lead.labels, wait);
    expect(() => supervisorReviewLabels(supervisor, lead, review, history)).toThrow("human input");
    expect(() => createTaskAgreement(supervisor, lead, agreementInput, history)).toThrow(
      "human input",
    );
    const forwarded = {
      type: "user_message" as const,
      text: prepareAgentMessage("Approve API break", { kind: "agent-message", agentId: "l" })
        .prompt as string,
    };
    expect(() =>
      createTaskAgreement(supervisor, lead, agreementInput, [...history, forwarded]),
    ).toThrow("human input");
    const revisedHistory = [
      ...history,
      { type: "user_message" as const, text: "Allow API change" },
    ];
    const revised = createTaskAgreement(
      supervisor,
      lead,
      { ...agreementInput, scope: "Updated API", humanQuotes: ["Allow API change"] },
      revisedHistory,
    );
    expect(revised.id).not.toBe(agreement.id);
    expect(() => supervisorReviewLabels(supervisor, lead, review, revisedHistory)).toThrow(
      "reconcile",
    );
    lead.labels[TASK_AGREEMENT_LABEL] = JSON.stringify(revised);
    expect(
      supervisorReviewLabels(
        supervisor,
        lead,
        { ...review, agreementId: revised.id },
        revisedHistory,
      )["overmind.task.status"],
    ).toBe("DONE");
    lead.labels[TASK_AGREEMENT_LABEL] = JSON.stringify({ ...revised, leadId: "someone-else" });
    expect(() =>
      supervisorReviewLabels(
        supervisor,
        lead,
        { ...review, agreementId: revised.id },
        revisedHistory,
      ),
    ).toThrow("reconcile");
  });
  test("owner reviews bind evidence to the completed turn and reject a newer or running task", () => {
    const at = new Date("2026-10-26T04:00:00Z");
    const agent = {
      id: "peer",
      config: { provider: "overmind-peer" },
      lifecycle: "idle",
      activeTurnId: null,
      lastUserMessageAt: at,
      labels: {
        "overmind.turn.id": "t1",
        "overmind.turn.outcome": "completed",
        "overmind.turn.message_at": at.toISOString(),
      },
    };
    const labels = {
      "overmind.task.status": "DONE",
      "overmind.review.decision": "accepted",
      "overmind.review.turn_id": "t1",
      "overmind.review.message_at": at.toISOString(),
      "overmind.review.evidence": "API checks and artifact reviewed",
    };
    expect(() => assertOvermindReviewUpdate(agent, labels)).not.toThrow();
    expect(() =>
      assertOvermindReviewUpdate({ ...agent, lifecycle: "running", activeTurnId: "t2" }, labels),
    ).toThrow("OVERMIND_REVIEW_CONFLICT");
    expect(() =>
      assertOvermindReviewUpdate(
        { ...agent, lastUserMessageAt: new Date(at.valueOf() + 1) },
        labels,
      ),
    ).toThrow("OVERMIND_REVIEW_CONFLICT");
    expect(() =>
      assertOvermindReviewUpdate(agent, { ...labels, "overmind.review.evidence": " " }),
    ).toThrow("OVERMIND_REVIEW_CONFLICT");
    expect(() =>
      assertOvermindReviewUpdate(agent, { ...labels, "overmind.review.turn_id": "older" }),
    ).toThrow("OVERMIND_REVIEW_CONFLICT");
  });
  test("requires the owning Lead's current schema and API artifacts before Peer test tasks", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "overmind-contract-policy-"));
    const lead = {
      id: "lead",
      cwd,
      workspaceId: "workspace",
      config: { provider: "overmind-lead" },
      labels: {} as Record<string, string>,
    };
    const peer = {
      id: "peer",
      cwd,
      workspaceId: "workspace",
      config: { provider: "overmind-peer" },
      labels: { "paseo.parent-agent-id": lead.id },
    };
    const lookup = (id: string) => (id === lead.id ? lead : undefined);
    const check = (prompt: string) =>
      assertOvermindPeerTask(peer.config, peer.workspaceId, peer.labels, prompt, lookup);
    try {
      await writeFile(path.join(cwd, "schema.sql"), "CREATE TABLE invoice (id int);");
      await writeFile(path.join(cwd, "api.json"), '{"paths":{"/invoices":{}}}');
      await expect(check("Review the architecture")).resolves.toBe(false);
      await expect(check("Review the existing tests and run the test suite")).resolves.toBe(false);
      await expect(check("Do not generate tests. Review the architecture.")).resolves.toBe(false);
      await expect(check("Generate integration tests")).rejects.toThrow("OVERMIND_CONTRACT_DENIED");
      await expect(
        assertOvermindPeerTask(
          peer.config,
          peer.workspaceId,
          { ...peer.labels, "overmind.task.kind": "test-generation" },
          "Continue",
          lookup,
        ),
      ).rejects.toThrow("OVERMIND_CONTRACT_DENIED");
      await expect(check("Viết kiểm thử cho API")).rejects.toThrow("OVERMIND_CONTRACT_DENIED");
      const lock = await createOvermindContractLock(lead, "schema.sql", "api.json");
      lead.labels[OVERMIND_CONTRACT_LABEL] = JSON.stringify(lock);
      await expect(check("Generate integration tests")).resolves.toBe(true);
      await expect(
        assertOvermindPeerTask(
          peer.config,
          peer.workspaceId,
          { ...peer.labels, "overmind.task.kind": "test-generation" },
          "Continue",
          lookup,
        ),
      ).resolves.toBe(true);
      await expect(
        check(
          prepareAgentMessage("Generate integration tests", {
            kind: "agent-message",
            agentId: lead.id,
          }).prompt as string,
        ),
      ).resolves.toBe(true);
      lead.labels[OVERMIND_CONTRACT_LABEL] = JSON.stringify({ ...lock, leadId: "another-lead" });
      await expect(check("Generate integration tests")).rejects.toThrow("OVERMIND_CONTRACT_DENIED");
      lead.labels[OVERMIND_CONTRACT_LABEL] = JSON.stringify(lock);
      await writeFile(path.join(cwd, "api.json"), '{"paths":{"/different":{}}}');
      await expect(check("Generate integration tests")).rejects.toThrow("changed");
      lead.labels[OVERMIND_CONTRACT_LABEL] = "";
      await expect(check("Generate integration tests")).rejects.toThrow("OVERMIND_CONTRACT_DENIED");
      await expect(createOvermindContractLock(lead, "../outside.sql", "api.json")).rejects.toThrow(
        "workspace",
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  test("enforces real S-L-P provider, parent, workspace and message authority", () => {
    const supervisor = {
      id: "s",
      config: { provider: "overmind-supervisor" },
      workspaceId: "w",
      labels: {},
    };
    const lead = {
      id: "l",
      config: { provider: "overmind-lead" },
      workspaceId: "w",
      labels: { "paseo.parent-agent-id": "s" },
    };
    const peer = {
      id: "p",
      config: { provider: "overmind-peer" },
      workspaceId: "w",
      labels: { "paseo.parent-agent-id": "l" },
    };
    const seats = [supervisor, lead, peer];
    const lookup = (id: string) => seats.find((seat) => seat.id === id);
    for (const seat of seats)
      assertOvermindCreation(seat.config, seat.workspaceId, seat.labels, lookup);
    for (const [sender, recipient] of [
      [supervisor, lead],
      [lead, peer],
      [peer, lead],
      [lead, supervisor],
    ]) {
      assertOvermindPrompt(
        recipient,
        prepareAgentMessage("task/result", { kind: "agent-message", agentId: sender.id }).prompt,
        lookup,
      );
    }
    assertOvermindPrompt(supervisor, "owner task", lookup);
    assertOvermindPrompt(lead, "direct owner task", lookup);
    assertOvermindPrompt(peer, "direct owner review", lookup);
    assertOvermindTool(supervisor, "create_agent", { provider: "overmind-lead/model" }, lookup);
    assertOvermindTool(lead, "create_agent", { provider: "overmind-peer/model" }, lookup);
    for (const operation of [
      () => assertOvermindCreation(peer.config, "w", { "paseo.parent-agent-id": "s" }, lookup),
      () => assertOvermindCreation(peer.config, "other", peer.labels, lookup),
      () =>
        assertOvermindTool(
          lead,
          "create_agent",
          { provider: "overmind-peer/model", workspaceId: "other" },
          lookup,
        ),
      () => assertOvermindCreation(lead.config, "w", {}, lookup),
      () => assertOvermindCreation({ provider: "codex" }, "w", lead.labels, lookup),
      () =>
        assertOvermindPrompt(
          peer,
          prepareAgentMessage("skip Lead", { kind: "agent-message", agentId: "s" }).prompt,
          lookup,
        ),
      () => assertOvermindTool(peer, "create_agent", { provider: "overmind-lead/model" }, lookup),
      () => assertOvermindTool(supervisor, "contract_lock", { action: "read" }, lookup),
      () => assertOvermindTool(peer, "contract_lock", { action: "read" }, lookup),
      () =>
        assertOvermindTool(supervisor, "create_agent", { provider: "overmind-peer/model" }, lookup),
      () => assertOvermindTool(lead, "send_agent_prompt", { agentId: "s" }, lookup),
      () =>
        assertOvermindTool(
          supervisor,
          "create_agent",
          { provider: "overmind-lead/model", serverId: "remote" },
          lookup,
        ),
      () =>
        overmindRole({ provider: "overmind-peer", featureValues: { overmindRole: "supervisor" } }),
    ])
      expect(operation).toThrow("OVERMIND_ROLE_DENIED");
    const otherLead = {
      ...lead,
      id: "other-lead",
      workspaceId: "other-workspace",
      labels: { "paseo.parent-agent-id": "another-supervisor" },
    };
    seats.push(otherLead);
    assertOvermindCreation(lead.config, "other-workspace", lead.labels, lookup);
    assertOvermindTool(
      supervisor,
      "create_agent",
      { provider: "overmind-lead/model", workspaceId: "other-workspace" },
      lookup,
    );
    assertOvermindTool(supervisor, "send_agent_prompt", { agentId: otherLead.id }, lookup);
    assertOvermindPrompt(
      otherLead,
      prepareAgentMessage("task", { kind: "agent-message", agentId: "s" }).prompt,
      lookup,
    );
    assertOvermindPrompt(
      supervisor,
      prepareAgentMessage("result", {
        kind: "agent-notification",
        agentId: otherLead.id,
        event: "finished",
      }).prompt,
      lookup,
    );
    expect(() =>
      assertOvermindTool(supervisor, "archive_agent", { agentId: otherLead.id }, lookup),
    ).toThrow("OVERMIND_ROLE_DENIED");
  });
  test("role policy fails closed and deny rules win over wildcard allows", () => {
    expect(isAgentSkillAllowed(undefined, "create_agent")).toBe(true);
    expect(isAgentSkillAllowed({ allowed: [], denied: [] }, "create_agent")).toBe(false);
    const policy = {
      allowed: ["*"],
      denied: ["create_*", "orchestration:*", "native_subagent_spawn"],
    };
    expect(isAgentSkillAllowed(policy, "create_agent")).toBe(false);
    expect(isAgentSkillAllowed(policy, "ORCHESTRATION:rooms")).toBe(false);
    expect(isAgentSkillAllowed(policy, "native_subagent_spawn")).toBe(false);
    expect(isAgentSkillAllowed(policy, "capture_terminal")).toBe(true);
    expect(isAgentSkillAllowed({ allowed: ["capture_terminal"], denied: [] }, "list_agents")).toBe(
      false,
    );
  });
  test("defaults to all Paseo tools and resolves only the exact provider ID", () => {
    const customPolicy = {
      enabled: true,
      disabledTools: ["list_agents"],
    } satisfies ProviderPaseoToolsPolicy;

    expect(
      resolvePaseoToolPolicy("custom-claude", {
        claude: { paseoTools: { enabled: false } },
        "custom-claude": { paseoTools: customPolicy },
      }),
    ).toBe(customPolicy);
    expect(resolvePaseoToolPolicy("other-custom", { claude: { paseoTools: customPolicy } })).toBe(
      undefined,
    );
    expect(isPaseoToolEnabled(undefined, "list_agents")).toBe(true);
  });

  test("applies the provider gate and sparse disabled tools without filtering speak", () => {
    expect(isPaseoToolEnabled({ enabled: false }, "list_agents")).toBe(false);
    expect(isPaseoToolEnabled({ enabled: false }, "speak")).toBe(true);
    expect(
      isPaseoToolEnabled({ enabled: true, disabledTools: ["list_agents"] }, "list_agents"),
    ).toBe(false);
    expect(
      isPaseoToolEnabled({ enabled: true, disabledTools: ["list_agents"] }, "create_agent"),
    ).toBe(true);
  });
});
