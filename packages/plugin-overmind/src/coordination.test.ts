import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execCommand } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import { Coordinator } from "../server/coordination.js";
import { CREATION_TICKET_ENV, CreationTickets } from "../server/policy.js";
import { Relay } from "../server/relay.js";
import { SeatStore } from "../server/seat-store.js";
import { DetectionLog } from "../server/detection-log.js";
import { repetitionKey, RepetitionTracker } from "../server/repetition.js";
import { GREAT_NAMES, pickName } from "../server/names.js";
import { IntentStore } from "../server/intent-store.js";
import type { SeatProfile } from "../server/providers.js";

vi.mock("@getpaseo/plugin/server", () => ({ execCommand: vi.fn() }));

interface FakeAgent {
  id: string;
  provider: string;
  cwd: string;
  workspaceId?: string;
  labels: Record<string, string>;
  status: string;
  activeTurn: { turnId: string } | null;
  lastUserMessageAt: string | null;
  archivedAt: string | null;
  title: string | null;
  timeline: { type: string; text: string }[];
  pendingPermissions?: {
    id: string;
    kind: string;
    input?: Record<string, unknown>;
    title?: string;
  }[];
}

function fakePaseo(directory: string) {
  const agents = new Map<string, FakeAgent>();
  const sent: { to: string; text: string; sourceAgentId?: string }[] = [];
  const created: { workspaceId: string; options: Record<string, unknown> }[] = [];
  const workspaceTitles = new Map<string, string | null>();
  const add = (agent: Partial<FakeAgent> & { id: string; provider: string }) => {
    agents.set(agent.id, {
      cwd: directory,
      workspaceId: "ws-1",
      labels: {},
      status: "idle",
      activeTurn: null,
      lastUserMessageAt: null,
      archivedAt: null,
      title: agent.id,
      timeline: [],
      pendingPermissions: [],
      ...agent,
    });
  };
  const parent = (id: string) => ({ "paseo.parent-agent-id": id });
  const api = {
    agents: {
      list: async () => ({
        entries: [...agents.values()].map((agent) => ({ agent })),
      }),
      ref: (id: string) => ({
        refresh: async () => (agents.has(id) ? { agent: agents.get(id)! } : null),
        send: async (text: string, options: { sourceAgentId?: string }) => {
          sent.push({ to: id, text, sourceAgentId: options.sourceAgentId });
          // Paseo unarchives an agent that receives a prompt, unless the restore fails.
          const agent = agents.get(id);
          if (agent && !(agent as FakeAgent & { restoreFails?: boolean }).restoreFails)
            agent.archivedAt = null;
        },
        respondToPermission: async ({
          requestId,
          response,
        }: {
          requestId: string;
          response: unknown;
        }) => {
          const agent = agents.get(id)!;
          agent.pendingPermissions = (agent.pendingPermissions ?? []).filter(
            (permission) => permission.id !== requestId,
          );
          (agent as FakeAgent & { lastPermissionResponse?: unknown }).lastPermissionResponse =
            response;
        },
        archive: async () => {
          agents.get(id)!.archivedAt = new Date().toISOString();
          return { archivedAt: agents.get(id)!.archivedAt! };
        },
        timeline: {
          refetch: async () => ({
            entries: (agents.get(id)?.timeline ?? []).map((item) => ({ item })),
          }),
        },
      }),
    },
    workspaces: {
      ref: (workspaceId: string) => ({
        refresh: async () => ({ workspaceDirectory: directory, projectRootPath: directory }),
        setTitle: async (title: string | null) => {
          workspaceTitles.set(workspaceId, title);
          return { title };
        },
        agents: {
          create: async (options: Record<string, unknown>) => {
            // The released SDK rejects a provider without a model.
            if (!/^[^/]+\/.+$/.test((options.config as { provider: string }).provider))
              throw new Error('Expected config.provider in "provider/model" format');
            created.push({ workspaceId, options });
            const id = `created-${created.length}`;
            add({
              id,
              provider: (options.config as { provider: string }).provider.split("/")[0]!,
              workspaceId,
              title: options.title as string,
              labels: {
                ...(options.labels as object),
                ...parent(options.parent as string),
              },
            });
            return { id };
          },
        },
      }),
    },
  } as unknown as PaseoApi;
  return { api, agents, add, parent, sent, created, workspaceTitles };
}

let directory: string;
beforeEach(async () => {
  vi.resetAllMocks();
  directory = await mkdtemp(path.join(tmpdir(), "overmind-coordination-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

/** A minimal write brief; `owns` names what the Peer may edit. */
function peerBrief(goal = "Draw the trees of the garden scene") {
  return {
    role: "write" as const,
    goal,
    owns: ["src/scene"],
    doneWhen: { correctness: "the scene renders", output: "the changed files", budget: "3 runs" },
  };
}

function setup(options: { peerB?: boolean } = {}) {
  const fake = fakePaseo(directory);
  const seats = new SeatStore(path.join(directory, "state", "seats.json"));
  const relay = new Relay(seats);
  const tickets = new CreationTickets();
  const detections = new DetectionLog(path.join(directory, "state", "detections.jsonl"));
  const repetition = new RepetitionTracker(seats);
  const coordinator = new Coordinator({
    paseo: fake.api,
    seats,
    relay,
    tickets,
    detections,
    repetition,
    intents: new IntentStore(path.join(directory, "state", "intent.json")),
    protocol: async (workspaceId) => `/projects/${workspaceId}/.overmind/WORKSPACE_PROTOCOL.md`,
    profiles: async () => [
      seatProfile({
        role: "lead",
        provider: "overmind-lead",
        model: "lead-model",
      }),
      seatProfile({
        role: "peer",
        provider: "overmind-peer",
        model: "peer-model",
        efforts: ["low", "high"],
      }),
      ...(options.peerB
        ? [
            seatProfile({
              role: "peer",
              provider: "overmind-peer-b",
              model: "peerb-model",
              efforts: ["low"],
              source: "claude/peerb-model",
            }),
          ]
        : []),
    ],
  });
  fake.add({ id: "sup", provider: "overmind-supervisor" });
  fake.add({
    id: "lead",
    provider: "overmind-lead",
    labels: fake.parent("sup"),
  });
  fake.add({
    id: "peer",
    provider: "overmind-peer",
    labels: fake.parent("lead"),
  });
  fake.add({
    id: "other-lead",
    provider: "overmind-lead",
    labels: fake.parent("someone"),
  });
  fake.add({
    id: "foreign-peer",
    provider: "overmind-peer",
    labels: fake.parent("other-lead"),
  });
  return { ...fake, seats, relay, tickets, coordinator, detections };
}

function seatProfile(
  profile: Pick<SeatProfile, "role" | "provider" | "model"> & Partial<SeatProfile>,
): SeatProfile {
  return {
    efforts: [],
    defaultEffort: null,
    source: `codex/${profile.model}`,
    ...profile,
  };
}

function hookAgent(id: string, provider: string, parentAgentId: string | null): PluginHookAgent {
  return {
    id,
    provider,
    cwd: directory,
    workspaceId: "ws-1",
    parentAgentId,
    title: id,
  };
}

describe("Overmind coordination tools", () => {
  test("a Peer question whose delivery fails is retried and remains visible to its Lead", async () => {
    const { api, agents, relay, coordinator, sent } = setup();
    const request = {
      id: "retry-question",
      kind: "question",
      input: { questions: [{ title: "Which fixture?" }] },
    };
    agents.get("peer")!.pendingPermissions = [request];
    const delivery = vi
      .spyOn(relay, "deliver")
      .mockRejectedValueOnce(new Error("connection closed"));
    await expect(relay.notifyPeerQuestion(api, "peer", "lead", request as never)).rejects.toThrow(
      "connection closed",
    );
    await relay.reconcilePeerQuestions(api);
    expect(delivery).toHaveBeenCalledTimes(2);
    expect(sent.at(-1)?.text).toContain("Which fixture?");
    await expect(
      coordinator.call("lead", "get_agent_status", { agentId: "peer" }),
    ).resolves.toBeDefined();
    expect(relay.peerQuestions("lead")).toMatchObject([
      { peerId: "peer", requestId: "retry-question" },
    ]);
    expect(relay.peerQuestions("other-lead")).toEqual([]);
  });

  test("routine status messages do not invalidate the existing agreement", async () => {
    const { coordinator, agents, seats } = setup();
    const sup = agents.get("sup")!;
    sup.timeline = [{ type: "user_message", text: "Keep the API stable" }];
    const input = {
      action: "agreement",
      agentId: "lead",
      scope: "Keep the API stable",
      acceptanceCriteria: ["API passes"],
      humanQuotes: ["Keep the API stable"],
    };
    const first = (await coordinator.call("sup", "overmind_task_review", input)) as {
      agreement: { id: string };
    };
    sup.timeline.push({ type: "user_message", text: "tiếp đi" });
    const second = (await coordinator.call("sup", "overmind_task_review", input)) as {
      agreement: { id: string };
    };
    expect(second.agreement.id).toBe(first.agreement.id);
    expect((await seats.get("lead"))["overmind.task.agreement"]).toContain(first.agreement.id);
  });

  test("a Supervisor schedules one wake for its authenticated current agent", async () => {
    const { coordinator, created } = setup();
    vi.spyOn(Date, "now").mockReturnValue(new Date("2026-11-04T23:00:00Z").getTime());
    vi.mocked(execCommand).mockResolvedValueOnce({
      stdout: JSON.stringify({
        id: "wake-1",
        status: "active",
        nextRunAt: "2026-11-05T00:00:00Z",
      }),
      stderr: "",
    });
    await expect(
      coordinator.call("sup", "create_supervisor_wake", {
        cron: "0 7 * * *",
        timezone: "Asia/Bangkok",
      }),
    ).resolves.toMatchObject({
      id: "wake-1",
      target: { type: "agent", agentId: "sup" },
      maxRuns: 1,
      nextRunAt: "2026-11-05T00:00:00Z",
    });
    expect(execCommand).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([
        "heartbeat",
        "create",
        "--cron",
        "0 7 * * *",
        "--timezone",
        "Asia/Bangkok",
        "--max-runs",
        "1",
        "--json",
      ]),
      expect.objectContaining({
        env: expect.objectContaining({ PASEO_AGENT_ID: "sup" }),
      }),
    );
    expect(created).toHaveLength(0);
  });

  test.each(["lead", "peer", "missing"])("%s cannot schedule a Supervisor wake", async (id) => {
    const { coordinator } = setup();
    await expect(
      coordinator.call(id, "create_supervisor_wake", { cron: "* * * * *" }),
    ).rejects.toThrow("OVERMIND_ROLE_DENIED");
    expect(execCommand).not.toHaveBeenCalled();
  });

  test.each([
    { agentId: "other-supervisor" },
    { target: { type: "agent", agentId: "lead" } },
    { target: { type: "new-agent", config: { provider: "overmind-lead" } } },
    { maxRuns: 2 },
    { maxRuns: null },
    { provider: "overmind-lead" },
    { model: "different-model" },
    { prompt: "Create another Lead" },
    { serverId: "other-host" },
    { cron: "* * * * * & whoami" },
    { timezone: "UTC%PATH%" },
  ])("rejects wake overrides and shell text: %j", async (override) => {
    const { coordinator } = setup();
    await expect(
      coordinator.call("sup", "create_supervisor_wake", {
        cron: "* * * * *",
        ...override,
      }),
    ).rejects.toThrow();
    expect(execCommand).not.toHaveBeenCalled();
  });

  test("rechecks the live Supervisor role and archive state before a wake", async () => {
    const { coordinator, agents } = setup();
    const sup = agents.get("sup")!;
    sup.archivedAt = new Date().toISOString();
    await expect(
      coordinator.call("sup", "create_supervisor_wake", { cron: "* * * * *" }),
    ).rejects.toThrow("OVERMIND_ROLE_DENIED");
    sup.archivedAt = null;
    sup.provider = "overmind-lead";
    await expect(
      coordinator.call("sup", "create_supervisor_wake", { cron: "* * * * *" }),
    ).rejects.toThrow("OVERMIND_ROLE_DENIED");
    expect(execCommand).not.toHaveBeenCalled();
  });

  test("surfaces a failed wake creation without reporting success", async () => {
    const { coordinator } = setup();
    vi.mocked(execCommand).mockRejectedValueOnce(new Error("Invalid cron expression"));
    await expect(
      coordinator.call("sup", "create_supervisor_wake", { cron: "99 * * * *" }),
    ).rejects.toThrow("Invalid cron expression");
  });

  test("pauses a wake accidentally scheduled next year instead of reporting success", async () => {
    const { coordinator } = setup();
    vi.spyOn(Date, "now").mockReturnValue(new Date("2026-11-06T10:36:00Z").getTime());
    vi.mocked(execCommand)
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          id: "late-wake",
          status: "active",
          nextRunAt: "2027-11-06T10:32:00Z",
        }),
        stderr: "",
      })
      .mockResolvedValueOnce({ stdout: "{}", stderr: "" });
    await expect(
      coordinator.call("sup", "create_supervisor_wake", {
        cron: "32 17 6 11 *",
        timezone: "Asia/Bangkok",
      }),
    ).rejects.toThrow("OVERMIND_WAKE_OUT_OF_RANGE");
    expect(execCommand).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.arrayContaining(["schedule", "pause", "late-wake"]),
      expect.any(Object),
    );
    expect(execCommand).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(["--expires-in", "24h"]),
      expect.any(Object),
    );
  });

  test("a Supervisor creates an attached Lead with a one-time ticket", async () => {
    const { coordinator, created, tickets } = setup();
    const result = await coordinator.call("sup", "create_agent", {
      prompt: "Plan the release",
      task: "Lên kế hoạch release",
      workspaceId: "ws-2",
    });
    expect(result).toMatchObject({ role: "lead", workspaceId: "ws-2" });
    const options = created[0]!.options as {
      env: Record<string, string>;
      parent: string;
    };
    expect(created[0]).toMatchObject({
      workspaceId: "ws-2",
      options: {
        config: { provider: "overmind-lead/lead-model" },
        parent: "sup",
      },
    });
    expect(created[0]!.options).toMatchObject({
      prompt:
        "Plan the release\n\nWorkspace protocol: /projects/ws-2/.overmind/WORKSPACE_PROTOCOL.md",
    });
    expect(tickets.consume(options.env[CREATION_TICKET_ENV], "peer")).toBe(false);
    await expect(
      coordinator.call("sup", "create_agent", {
        prompt: "missing workspace",
        task: "x",
      }),
    ).rejects.toThrow("needs the target workspaceId");
  });

  test("children are titled '<Name> - <Role> - <task>' with distinct names", async () => {
    const { coordinator, agents, workspaceTitles } = setup();
    const lead = (await coordinator.call("sup", "create_agent", {
      prompt: "Build the garden scene",
      task: "Cảnh khu vườn",
      workspaceId: "ws-2",
    })) as { agentId: string };
    const leadTitle = agents.get(lead.agentId)!.title!;
    expect(leadTitle).toMatch(/^\w+ - Lead - Cảnh khu vườn$/);
    expect(GREAT_NAMES).toContain(leadTitle.split(" - ")[0]);
    expect(workspaceTitles.get("ws-2")).toBe(leadTitle);
    const peer = (await coordinator.call(lead.agentId, "create_agent", {
      brief: peerBrief(),
      task: "Tạo ảnh cây cối",
    })) as { agentId: string };
    const peerTitle = agents.get(peer.agentId)!.title!;
    expect(peerTitle).toMatch(/^\w+ - Peer - Tạo ảnh cây cối$/);
    expect(peerTitle.split(" - ")[0]).not.toBe(leadTitle.split(" - ")[0]);
    // Peers share the Lead's workspace and leave its title alone.
    expect(workspaceTitles.get("ws-2")).toBe(leadTitle);
    await coordinator.call("sup", "send_agent_prompt", {
      agentId: lead.agentId,
      prompt: "Now the river",
      task: "Cảnh dòng sông",
    });
    expect(workspaceTitles.get("ws-2")).toBe(
      `${leadTitle.split(" - ")[0]} - Lead - Cảnh dòng sông`,
    );
  });

  test("a Lead picks an effort the Peer's model offers", async () => {
    const { coordinator, created } = setup();
    await coordinator.call("lead", "create_agent", {
      brief: peerBrief(),
      task: "Tạo ảnh cây",
      effort: "high",
    });
    expect(created.at(-1)!.options).toMatchObject({
      config: {
        provider: "overmind-peer/peer-model",
        thinkingOptionId: "high",
      },
    });
    await expect(
      coordinator.call("lead", "create_agent", {
        brief: peerBrief(),
        task: "x",
        effort: "xhigh",
      }),
    ).rejects.toThrow("effort xhigh is not offered by peer");
    await expect(
      coordinator.call("lead", "create_agent", {
        prompt: "x",
        task: "x",
        kind: "image",
      }),
    ).rejects.toThrow();
  });

  test("the name pool repeats only once every name is taken", () => {
    expect(GREAT_NAMES).toHaveLength(20);
    expect(pickName(new Set(GREAT_NAMES.slice(1)), () => 0.99)).toBe(GREAT_NAMES[0]);
    expect(GREAT_NAMES).toContain(pickName(new Set(GREAT_NAMES)));
  });

  test("a Lead reaches only its own Peers and a Peer has no tools", async () => {
    const { coordinator, sent } = setup();
    await coordinator.call("lead", "send_agent_prompt", {
      agentId: "peer",
      prompt: "Review X",
    });
    expect(sent).toEqual([{ to: "peer", text: "Review X", sourceAgentId: "lead" }]);
    await expect(
      coordinator.call("lead", "send_agent_prompt", {
        agentId: "foreign-peer",
        prompt: "x",
      }),
    ).rejects.toThrow("OVERMIND_ROLE_DENIED");
    await expect(
      coordinator.call("lead", "send_agent_prompt", {
        agentId: "other-lead",
        prompt: "x",
      }),
    ).rejects.toThrow("OVERMIND_ROLE_DENIED");
    await expect(coordinator.call("peer", "list_agents", {})).rejects.toThrow(
      "OVERMIND_ROLE_DENIED",
    );
    await expect(
      coordinator.call("sup", "archive_agent", { agentId: "other-lead" }),
    ).rejects.toThrow("OVERMIND_ROLE_DENIED");
    await expect(coordinator.call("lead", "overmind_task_review", {})).rejects.toThrow(
      "outside the lead role",
    );
  });

  test("Peer test generation needs the Lead's current contract lock", async () => {
    const { coordinator, seats } = setup();
    const brief = { agentId: "peer", prompt: "Write tests for the login API" };
    await expect(coordinator.call("lead", "send_agent_prompt", brief)).rejects.toThrow(
      "OVERMIND_CONTRACT_DENIED",
    );
    await writeFile(path.join(directory, "schema.sql"), "create table users();");
    await writeFile(path.join(directory, "api.yaml"), "openapi: 3.1.0");
    await coordinator.call("lead", "contract_lock", {
      action: "lock",
      schemaPath: "schema.sql",
      apiContractPath: "api.yaml",
    });
    await coordinator.call("lead", "send_agent_prompt", brief);
    expect((await seats.get("peer"))["overmind.task.kind"]).toBe("test-generation");
    await writeFile(path.join(directory, "api.yaml"), "openapi: 3.1.1");
    await expect(coordinator.call("lead", "send_agent_prompt", brief)).rejects.toThrow(
      "contract artifacts changed",
    );
    await expect(
      coordinator.call("lead", "contract_lock", {
        action: "lock",
        schemaPath: "../outside.sql",
        apiContractPath: "api.yaml",
      }),
    ).rejects.toThrow("OVERMIND_CONTRACT_DENIED");
  });

  test("Supervisor review binds the agreement, the completed turn and every criterion", async () => {
    const { coordinator, agents, seats } = setup();
    agents.get("sup")!.timeline = [{ type: "user_message", text: "Ship login with 2FA" }];
    await seats.merge("lead", {
      "overmind.turn.id": "turn-1",
      "overmind.turn.outcome": "completed",
    });
    await expect(
      coordinator.call("sup", "overmind_task_review", {
        action: "agreement",
        agentId: "lead",
        scope: "Login",
        acceptanceCriteria: ["2FA works"],
        humanQuotes: ["invented quote"],
      }),
    ).rejects.toThrow("cite actual human messages");
    const { agreement } = (await coordinator.call("sup", "overmind_task_review", {
      action: "agreement",
      agentId: "lead",
      scope: "Login",
      acceptanceCriteria: ["2FA works"],
      humanQuotes: ["login with 2FA"],
    })) as { agreement: { id: string } };
    const review = {
      action: "review",
      agentId: "lead",
      turnId: "turn-1",
      agreementId: agreement.id,
      decision: "accepted",
      scope: "within_agreement",
      evidence: "Ran the 2FA suite",
    };
    await expect(coordinator.call("sup", "overmind_task_review", review)).rejects.toThrow(
      "evidence for every agreed criterion",
    );
    await coordinator.call("sup", "overmind_task_review", {
      ...review,
      checks: [{ criterion: "2FA works", evidence: "suite passed" }],
    });
    expect(await seats.get("lead")).toMatchObject({
      "overmind.task.status": "DONE",
      "overmind.review.reviewer_kind": "supervisor",
    });
    agents.get("lead")!.activeTurn = { turnId: "turn-2" };
    await expect(
      coordinator.call("sup", "overmind_task_review", {
        ...review,
        checks: [{ criterion: "2FA works", evidence: "suite passed" }],
      }),
    ).rejects.toThrow("OVERMIND_REVIEW_CONFLICT");
  });
});

describe("Overmind redirect after repetition", () => {
  test("acceptance clears the Lead and Peer lane, preserves other work, and serializes pending failures", async () => {
    const { seats } = setup();
    const tracker = new RepetitionTracker(seats);
    const labels = { "overmind.task.lane": "release" };
    const leadKey = repetitionKey("lead", "ws-1", "lead", labels);
    const peerKey = repetitionKey("peer", "ws-1", "peer", labels);
    const otherKey = repetitionKey("other", "ws-2", "peer", labels);
    const otherLane = repetitionKey("other", "ws-1", "peer", { "overmind.task.lane": "login" });
    const failure = new Map([["repeated-local-patch", "package failed"]]);
    await Promise.all(
      [leadKey, peerKey, otherKey, otherLane].map((key) => tracker.observe(key, "t1", failure)),
    );
    await Promise.all([
      tracker.observe(leadKey, "t2", failure),
      tracker.resolve("lead", "ws-1", "lead", labels),
    ]);
    expect(await seats.get(leadKey)).toEqual({});
    expect(await seats.get(peerKey)).toEqual({});
    expect((await seats.get(otherKey))["overmind.repeat.repeated-local-patch"]).toBe("1");
    expect((await seats.get(otherLane))["overmind.repeat.repeated-local-patch"]).toBe("1");
  });
  test("replacement peers retain the lane budget and need a Supervisor redirect", async () => {
    const { coordinator, seats, agents, created, sent } = setup();
    agents.get("lead")!.labels["overmind.task.lane"] = "release";
    const tracker = new RepetitionTracker(seats);
    const key = repetitionKey("old-peer", "ws-1", "peer", { "overmind.task.lane": "release" });
    const failure = new Map([["repeated-local-patch", "package failed"]]);
    const turns = await Promise.all(
      ["peer1:t1", "peer2:t1", "peer3:t1"].map((turn) => tracker.observe(key, turn, failure)),
    );
    expect(turns.flat()).toHaveLength(1);
    expect(await tracker.observe(key, "peer3:t1", failure)).toEqual([]);
    expect((await seats.get(key))["overmind.repeat.repeated-local-patch"]).toBe("3");
    await tracker.observe(key, "checkpoint", new Map());
    await expect(
      coordinator.call("sup", "create_agent", {
        workspaceId: "ws-1",
        task: "Candidate v4",
        prompt: "Replace the Lead",
        labels: { "overmind.task.lane": "release" },
      }),
    ).rejects.toThrow("OVERMIND_WORKFLOW_STALLED");
    await expect(
      coordinator.call("lead", "create_agent", {
        brief: peerBrief("Review the next release candidate"),
        task: "Candidate v4",
      }),
    ).rejects.toThrow("OVERMIND_WORKFLOW_STALLED");
    expect(created).toHaveLength(0);
    await coordinator.call("sup", "send_agent_prompt", {
      agentId: "lead",
      prompt: "Reconcile existing evidence and reproduce the failure only",
      newApproach: "Reproduce the whole smoke matrix before retrying.",
      recoveryOnly: true,
    });
    // The Lead is told where the artifact goes, so it does not land outside the workspace.
    expect(sent.at(-1)!.text).toContain("write .overmind/recovery.json yourself");
    expect((await seats.get(key))["overmind.repeat.repeated-local-patch"]).toBe("3");
    await expect(
      coordinator.call("lead", "create_agent", {
        task: "Another candidate",
        brief: peerBrief("Try another patch for the release"),
      }),
    ).rejects.toThrow("OVERMIND_WORKFLOW_STALLED");
    await expect(
      coordinator.call("sup", "send_agent_prompt", {
        agentId: "lead",
        prompt: "Try a different approach",
        newApproach: "Reproduce the whole smoke matrix before retrying.",
      }),
    ).rejects.toThrow("OVERMIND_RECOVERY_EVIDENCE_REQUIRED");
    await writeFile(
      path.join(directory, "recovery.json"),
      JSON.stringify({ command: "npm test -- smoke-matrix", exitCode: 0 }),
    );
    await coordinator.call("sup", "send_agent_prompt", {
      agentId: "lead",
      prompt: "Reconcile the full chain",
      newApproach:
        "Reproduce the whole smoke matrix on the baseline runtime before changing another assertion.",
      recoveryEvidence: "recovery.json",
    });
    await coordinator.call("lead", "create_agent", {
      brief: peerBrief("Review the full baseline matrix"),
      task: "Candidate v4",
    });
    expect(created).toHaveLength(1);
    expect((created[0].options.labels as Record<string, string>)["overmind.task.lane"]).toBe(
      "release",
    );
    for (const turn of ["t4", "t5", "t6"]) await tracker.observe(key, turn, failure);
    await expect(
      coordinator.call("sup", "send_agent_prompt", {
        agentId: "lead",
        prompt: "Retry the previous recovery",
        newApproach:
          "Reproduce the whole smoke matrix on the baseline runtime before changing another assertion.",
      }),
    ).rejects.toThrow("OVERMIND_WORKFLOW_STALLED");
    await expect(
      coordinator.call("sup", "send_agent_prompt", {
        agentId: "lead",
        prompt: "Try with the same old proof",
        newApproach: "Compare a different trace and reproduce the entire failure.",
        recoveryEvidence: "recovery.json",
      }),
    ).rejects.toThrow("already used");
    await writeFile(
      path.join(directory, "failed-recovery.json"),
      JSON.stringify({ command: "npm test -- smoke-matrix", exitCode: 1 }),
    );
    await expect(
      coordinator.call("sup", "send_agent_prompt", {
        agentId: "lead",
        prompt: "Try with a failed proof",
        newApproach: "Compare a different trace and reproduce the entire failure.",
        recoveryEvidence: "failed-recovery.json",
      }),
    ).rejects.toThrow();
    await expect(
      coordinator.call("sup", "send_agent_prompt", {
        agentId: "lead",
        prompt: "Try an external artifact",
        newApproach: "Compare a different trace and reproduce the entire failure.",
        recoveryEvidence: "../outside.json",
      }),
    ).rejects.toThrow("inside the Lead workspace");
  });
  test("every refused recovery artifact tells the Supervisor to have the Lead write it", async () => {
    const { coordinator, seats, agents, sent } = setup();
    agents.get("lead")!.labels["overmind.task.lane"] = "release";
    await seats.merge(repetitionKey("lead", "ws-1", "lead", { "overmind.task.lane": "release" }), {
      "overmind.repeat.escalated": "repeated-local-patch",
    });
    await writeFile(
      path.join(directory, "nested.json"),
      JSON.stringify({ status: "pass", build: { command: "npm run build", exitCode: 0 } }),
    );
    await writeFile(path.join(directory, "broken.json"), "exit 0");
    const send = (extra: object) =>
      coordinator.call("sup", "send_agent_prompt", {
        agentId: "lead",
        prompt: "Split the work into independent slices",
        newApproach: "Stop stacking changes on one candidate; accept each slice on its own.",
        ...extra,
      });
    for (const recoveryEvidence of [
      undefined,
      "../outside.json",
      "missing.json",
      "nested.json",
      "broken.json",
    ]) {
      const refusal = expect(send(recoveryEvidence ? { recoveryEvidence } : {})).rejects;
      await refusal.toThrow(
        /^OVERMIND_RECOVERY_EVIDENCE_REQUIRED: .*recoveryOnly=true.*Do not ask the Human/su,
      );
    }
    expect(sent).toEqual([]);
    // The call the refusal names goes through, and what the Lead then writes reopens the lane.
    await send({ recoveryOnly: true });
    await mkdir(path.join(directory, ".overmind"), { recursive: true });
    await writeFile(
      path.join(directory, ".overmind", "recovery.json"),
      JSON.stringify({ command: "npm run build", exitCode: 0, finishedAt: "2026-12-16T00:00:00Z" }),
    );
    await send({ recoveryEvidence: ".overmind/recovery.json" });
    expect(sent).toHaveLength(2);
  });
  test("a stalled seat only accepts a prompt that states a new approach", async () => {
    const { coordinator, seats, sent } = setup();
    await seats.merge("peer", {
      "overmind.repeat.escalated": "repeated-local-patch",
      "overmind.repeat.repeated-local-patch": "3",
    });
    await expect(
      coordinator.call("lead", "send_agent_prompt", {
        agentId: "peer",
        prompt: "Try again",
      }),
    ).rejects.toThrow("OVERMIND_REDIRECT_REQUIRED");
    expect(sent).toEqual([]);
    await coordinator.call("lead", "send_agent_prompt", {
      agentId: "peer",
      prompt: "Review the index design",
      newApproach: "Stop patching the migration; compare the index against the query plan first.",
    });
    expect(sent[0]!.text).toContain("New approach (replaces the one that kept failing)");
    expect(await seats.get("peer")).toEqual({});
  });
});

describe("Overmind sensor log", () => {
  test("only the Supervisor reads the sensor history, filtered and newest first", async () => {
    const { coordinator, detections } = setup();
    const base = {
      title: "Lead",
      role: "lead",
      turnId: "t",
      stage: "turn-end" as const,
      semanticScore: 0.4,
      threshold: 0.7,
      jev: null,
      error: null,
    };
    await detections.record({
      ...base,
      at: "2026-10-27T00:00:00.000Z",
      agentId: "lead",
      patterns: ["blocked"],
      matched: "I'm blocked",
      confirmed: false,
    });
    await detections.record({
      ...base,
      at: "2026-10-27T00:01:00.000Z",
      agentId: "peer",
      patterns: ["repeated-failure"],
      matched: "still failing",
      confirmed: true,
    });
    const all = (await coordinator.call("sup", "sensor_log", {})) as {
      total: number;
      rules: { rule: string }[];
      entries: { agentId: string }[];
    };
    expect(all.total).toBe(2);
    expect(all.entries.map((entry) => entry.agentId)).toEqual(["peer", "lead"]);
    expect(all.rules.map((rule) => rule.rule).sort()).toEqual(["blocked", "repeated-failure"]);
    const rejected = (await coordinator.call("sup", "sensor_log", {
      confirmed: false,
    })) as {
      entries: { agentId: string }[];
    };
    expect(rejected.entries.map((entry) => entry.agentId)).toEqual(["lead"]);
    await expect(coordinator.call("lead", "sensor_log", {})).rejects.toThrow(
      "outside the lead role",
    );
  });
});

describe("Overmind product intent", () => {
  test("the Supervisor asks the Human, records quoted answers, and the Lead reads them", async () => {
    const { coordinator, agents, seats } = setup();
    await expect(
      coordinator.call("lead", "product_intent", {
        action: "ask",
        project: "FirstBloom",
        questions: ["Cozy or hardcore?"],
      }),
    ).rejects.toThrow("belongs to the Supervisor");
    const asked = (await coordinator.call("sup", "product_intent", {
      action: "ask",
      project: "FirstBloom",
      questions: ["Who is the target player?"],
    })) as { questions: { id: string }[] };
    expect((await seats.get("sup"))["overmind.intent.open"]).toBe("1");
    agents.get("sup")!.timeline = [
      {
        type: "user_message",
        text: "Người chơi casual, chơi 10 phút mỗi ngày",
      },
    ];
    const answer = {
      questionId: asked.questions[0]!.id,
      question: "Who is the target player?",
      answer: "Casual players, 10-minute daily sessions",
      humanQuotes: ["chơi 10 phút mỗi ngày"],
    };
    await expect(
      coordinator.call("sup", "product_intent", {
        action: "record",
        project: "FirstBloom",
        answers: [{ ...answer, humanQuotes: ["hardcore players"] }],
      }),
    ).rejects.toThrow("OVERMIND_INTENT_DENIED");
    await coordinator.call("sup", "product_intent", {
      action: "record",
      project: "FirstBloom",
      answers: [answer],
    });
    expect(await seats.get("sup")).toEqual({});
    // Project names compare loosely, and the Lead can read what was recorded.
    expect(
      await coordinator.call("lead", "product_intent", {
        action: "read",
        project: "firstbloom",
      }),
    ).toMatchObject({
      open: [],
      entries: [{ answer: "Casual players, 10-minute daily sessions" }],
    });
  });
});

describe("Overmind dual-seat", () => {
  test("two blind Peers research one direction each and report together", async () => {
    const { coordinator, agents, created, sent, relay, api, seats } = setup();
    await expect(
      coordinator.call("sup", "dual_seat", {
        question: "x".repeat(10),
        directions: [],
      }),
    ).rejects.toThrow("outside the supervisor role");
    const result = (await coordinator.call("lead", "dual_seat", {
      question: "How should sessions be cached across restarts?",
      directions: [
        { label: "Redis cache", brief: "Keep sessions in a Redis instance." },
        {
          label: "SQLite",
          brief: "Persist sessions in the local SQLite file.",
        },
      ],
      criteria: ["Survives a restart"],
      effort: "low",
    })) as { peers: { side: string; agentId: string }[] };
    // Both research Peers run at the chosen effort.
    for (const entry of created.slice(0, 2))
      expect(entry.options).toMatchObject({
        config: {
          provider: "overmind-peer/peer-model",
          thinkingOptionId: "low",
        },
      });
    const [a, b] = result.peers;
    expect(result.peers.map((peer) => peer.side)).toEqual(["A", "B"]);
    const briefA = created[0]!.options.prompt as string;
    expect(briefA).toContain("Redis instance");
    expect(briefA).not.toContain("SQLite");
    expect(briefA).toContain("do not modify files in the workspace");
    expect(agents.get(a!.agentId)!.title).toMatch(/ - Peer - Hướng A: Redis cache$/);
    expect(agents.get(b!.agentId)!.labels["overmind.dual_seat.side"]).toBe("B");
    expect((await seats.get("lead"))["overmind.dual_seat.status"]).toBe("0/2");
    await expect(
      coordinator.call("lead", "get_agent_status", { agentId: a!.agentId }),
    ).rejects.toThrow("OVERMIND_AWAIT_REPORT");

    agents.get(a!.agentId)!.timeline = [{ type: "assistant_message", text: "Redis works" }];
    await relay.onTurnEnded(api, hookAgent(a!.agentId, "overmind-peer", "lead"), {
      kind: "completed",
    });
    expect(sent).toEqual([]);
    expect((await seats.get("lead"))["overmind.dual_seat.status"]).toBe("1/2");

    await relay.onArchived(api, hookAgent(b!.agentId, "overmind-peer", "lead"));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "lead" });
    expect(sent[0]!.text).toContain("Direction A: Redis cache");
    expect(sent[0]!.text).toContain("Redis works");
    expect(sent[0]!.text).toContain("Direction B: SQLite");
    expect(sent[0]!.text).toContain("archived before it reported back");
    expect(sent[0]!.text).toContain("- Survives a restart");
    expect(await seats.get("lead")).toEqual({});
  });

  test("with Peer B configured, direction B runs on the second model", async () => {
    const { coordinator, created, sent, relay, api, agents } = setup({ peerB: true });
    const result = (await coordinator.call("lead", "dual_seat", {
      question: "How should sessions be cached across restarts?",
      directions: [
        { label: "Redis cache", brief: "Keep sessions in a Redis instance." },
        { label: "SQLite", brief: "Persist sessions in the local SQLite file." },
      ],
    })) as { peers: { agentId: string; model: string }[]; note?: string };
    expect(created.map((entry) => (entry.options.config as { provider: string }).provider)).toEqual(
      ["overmind-peer/peer-model", "overmind-peer-b/peerb-model"],
    );
    expect(result.note).toBeUndefined();
    for (const peer of result.peers) {
      agents.get(peer.agentId)!.timeline = [{ type: "assistant_message", text: "viable" }];
      await relay.onTurnEnded(api, hookAgent(peer.agentId, "overmind-peer", "lead"), {
        kind: "completed",
      });
    }
    expect(sent[0]!.text).toContain("Direction B: SQLite (claude/peerb-model, Peer");
  });
});

describe("Overmind dual review", () => {
  async function repository() {
    const git = (...args: string[]) => execFileSync("git", ["-C", directory, ...args]);
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(path.join(directory, "a.ts"), "export const a = 1;\n");
    git("add", "a.ts");
    git("commit", "-qm", "init");
    await writeFile(path.join(directory, "a.ts"), "export const a = 2;\n");
    await writeFile(path.join(directory, "b.ts"), "export const b = 3;");
  }

  test("freezes the change and has two models review it blind, then reports once", async () => {
    await repository();
    const { coordinator, created, sent, relay, api, agents, seats } = setup({ peerB: true });
    const goal = "Users can add tests for the counter without a lock";
    const result = (await coordinator.call("lead", "dual_review", { goal })) as {
      diff: string;
      reviewers: { agentId: string; model: string }[];
    };
    const diff = readFileSync(result.diff, "utf8");
    expect(diff).toContain("+export const a = 2;");
    expect(diff).toContain("+++ b/b.ts\n@@ -0,0 +1,1 @@\n+export const b = 3;\n\\ No newline");
    expect(path.relative(directory, result.diff).startsWith("..")).toBe(true);
    expect(created.map((entry) => (entry.options.config as { provider: string }).provider)).toEqual(
      ["overmind-peer/peer-model", "overmind-peer-b/peerb-model"],
    );
    // Same prompt for both, without how the work was built; a read-only reviewer needs no lock.
    const prompts = created.map((entry) => entry.options.prompt as string);
    expect(prompts[0]!.replace("reviewer A", "")).toBe(prompts[1]!.replace("reviewer B", ""));
    expect(prompts[0]).toContain(result.diff);
    expect(prompts[0]).toContain("Read-only");
    expect(agents.get(result.reviewers[0]!.agentId)!.labels["overmind.task.kind"]).toBe("review");
    expect((await seats.get("lead"))["overmind.dual_seat.status"]).toBe("0/2");
    for (const [index, reviewer] of result.reviewers.entries()) {
      agents.get(reviewer.agentId)!.timeline = [
        { type: "assistant_message", text: `finding from ${index}` },
      ];
      await relay.onTurnEnded(api, hookAgent(reviewer.agentId, "overmind-peer", "lead"), {
        kind: "completed",
      });
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("[Overmind dual-review]");
    expect(sent[0]!.text).toContain("Reviewer B: review (claude/peerb-model, Peer");
    expect(sent[0]!.text).toContain("finding from 0");
    expect(sent[0]!.text).toContain("Both raised it: accept it.");
  });

  test("refuses without a second model, without a change, and an option-like base", async () => {
    await repository();
    const single = setup();
    await expect(
      single.coordinator.call("lead", "dual_review", { goal: "Counter shows the total" }),
    ).rejects.toThrow("needs Overmind Peer B");
    const { coordinator } = setup({ peerB: true });
    await expect(
      coordinator.call("lead", "dual_review", {
        goal: "Counter shows the total",
        base: "--output=x",
      }),
    ).rejects.toThrow();
    execFileSync("git", ["-C", directory, "add", "-A"]);
    execFileSync("git", ["-C", directory, "commit", "-qm", "next"]);
    await expect(
      coordinator.call("lead", "dual_review", { goal: "Counter shows the total" }),
    ).rejects.toThrow("OVERMIND_REVIEW_EMPTY");
  });

  test("names a workspace outside git instead of dumping git's usage", async () => {
    const { coordinator } = setup({ peerB: true });
    await expect(
      coordinator.call("lead", "dual_review", { goal: "Counter shows the total" }),
    ).rejects.toThrow("OVERMIND_REVIEW_NO_GIT");
  });
});

describe("Overmind archived seats", () => {
  test("an owner restores an archived child by prompting it; other tools need it live", async () => {
    const { coordinator, agents, sent } = setup();
    agents.get("lead")!.archivedAt = new Date().toISOString();
    await expect(coordinator.call("sup", "get_agent_status", { agentId: "lead" })).rejects.toThrow(
      "outside your authority",
    );
    // Paseo unarchives an agent that receives a prompt.
    await coordinator.call("sup", "send_agent_prompt", { agentId: "lead", prompt: "Continue" });
    expect(sent.at(-1)).toMatchObject({ to: "lead", text: "Continue" });
    agents.get("other-lead")!.archivedAt = new Date().toISOString();
    await expect(
      coordinator.call("sup", "send_agent_prompt", { agentId: "other-lead", prompt: "x" }),
    ).rejects.toThrow("outside your authority");
  });

  test("a restore that never happens fails the send instead of reporting delivery", async () => {
    // Only setTimeout: the coordinator still does real file I/O between polls.
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const { coordinator, agents } = setup();
      const lead = agents.get("lead") as FakeAgent & { restoreFails?: boolean };
      lead.archivedAt = new Date().toISOString();
      lead.restoreFails = true;
      const failed = expect(
        coordinator.call("sup", "send_agent_prompt", { agentId: "lead", prompt: "Continue" }),
      ).rejects.toThrow("OVERMIND_RESTORE_FAILED");
      for (let tick = 0; tick < 40; tick++) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await failed;
      expect(lead.archivedAt).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Overmind Peer briefs", () => {
  test("a Peer needs a structured brief, rendered with its scope and budget", async () => {
    const { coordinator, created } = setup();
    await expect(
      coordinator.call("lead", "create_agent", { prompt: "Draw trees", task: "Cây" }),
    ).rejects.toThrow("a Peer task needs brief");
    await expect(
      coordinator.call("lead", "create_agent", {
        brief: { ...peerBrief(), owns: undefined },
        task: "Cây",
      }),
    ).rejects.toThrow("a write Peer needs owns");
    await coordinator.call("lead", "create_agent", {
      brief: {
        ...peerBrief(),
        hardConstraints: ["Keep the existing palette"],
        designChoices: ["Reuse the sprite atlas"],
      },
      prompt: "Issue: .scratch/garden/issues/01.md",
      task: "Cây",
    });
    const text = created[0]!.options.prompt as string;
    expect(text).toContain("# Brief: Cây");
    expect(text).toContain("## Hard constraints\n- Keep the existing palette");
    expect(text).toContain("Open to challenge with evidence.\n- Reuse the sprite atlas");
    expect(text).toContain("you own src/scene. Read anything; edit only what you own.");
    expect(text).toContain("- Budget: 3 runs. When it runs out");
    expect(text).toContain("## Context\nIssue: .scratch/garden/issues/01.md");
    await expect(
      coordinator.call("sup", "create_agent", {
        brief: peerBrief(),
        task: "x",
        workspaceId: "ws-2",
      }),
    ).rejects.toThrow("brief a Lead with prompt");
  });

  test("seats brief in their own voice, never speaking for the Human", async () => {
    const { coordinator, sent } = setup();
    for (const prompt of [
      "Human phản hồi rằng nút `Tạo sản phẩm & render` chỉ trả raw JSON, không có tiến độ",
      'Human: "làm lại cái nút đi"',
      "The Human wants a progress bar.",
      "Theo lời Human, giữ nguyên bảng màu.",
    ])
      await expect(
        coordinator.call("sup", "send_agent_prompt", { agentId: "lead", prompt }),
      ).rejects.toThrow("OVERMIND_HUMAN_VOICE");
    await expect(
      coordinator.call("lead", "create_agent", {
        brief: { ...peerBrief(), goal: "The human owner asked for a progress bar" },
        task: "Tiến độ",
      }),
    ).rejects.toThrow("OVERMIND_HUMAN_VOICE");
    await coordinator.call("sup", "send_agent_prompt", {
      agentId: "lead",
      prompt:
        "Nút `Tạo sản phẩm & render` đang trả raw JSON. Hiện tiến độ render cho người dùng; xong khi bấm nút thấy từng bước. Owner: Lead.",
    });
    expect(sent.at(-1)!.text).toContain("raw JSON");
  });

  test("the Lead, not its Supervisor, staffs Peers", async () => {
    const { coordinator, created } = setup();
    await expect(
      coordinator.call("sup", "create_agent", {
        prompt: "Tune the button colors",
        task: "Màu nút",
        workspaceId: "ws-2",
        solo: true,
      }),
    ).rejects.toThrow();
    const lead = (await coordinator.call("sup", "create_agent", {
      prompt: "Tune the button colors",
      task: "Màu nút",
      workspaceId: "ws-2",
    })) as { agentId: string };
    await coordinator.call(lead.agentId, "create_agent", { brief: peerBrief(), task: "Cây" });
    expect(created).toHaveLength(2);
  });
});

describe("Overmind relay", () => {
  test("a Lead reports to its Supervisor only after its own Peer work is back", async () => {
    const { coordinator, agents, sent, relay, api } = setup();
    await coordinator.call("sup", "send_agent_prompt", {
      agentId: "lead",
      prompt: "Ship X",
    });
    await coordinator.call("lead", "send_agent_prompt", {
      agentId: "peer",
      prompt: "Build X",
    });
    sent.length = 0;
    agents.get("lead")!.timeline = [{ type: "assistant_message", text: "Peer dispatched" }];
    await relay.onTurnEnded(api, hookAgent("lead", "overmind-lead", "sup"), {
      kind: "completed",
    });
    expect(sent).toEqual([]);
    agents.get("peer")!.timeline = [{ type: "assistant_message", text: "X built" }];
    await relay.onTurnEnded(api, hookAgent("peer", "overmind-peer", "lead"), {
      kind: "completed",
    });
    expect(sent.map((entry) => entry.to)).toEqual(["lead"]);
    agents.get("lead")!.timeline = [{ type: "assistant_message", text: "X shipped, verified" }];
    await relay.onTurnEnded(api, hookAgent("lead", "overmind-lead", "sup"), {
      kind: "completed",
    });
    expect(sent.at(-1)).toMatchObject({
      to: "sup",
      text: expect.stringContaining("X shipped, verified"),
    });
  });

  test("a turn that ended while the plugin was down is reported after reload", async () => {
    const { coordinator, agents, sent, relay, api } = setup();
    await coordinator.call("sup", "send_agent_prompt", {
      agentId: "lead",
      prompt: "Ship X",
    });
    // Still working, or prompted with no answer yet: nothing to report.
    agents.get("lead")!.status = "running";
    await relay.reconcile(api);
    agents.get("lead")!.status = "idle";
    agents.get("lead")!.timeline = [{ type: "user_message", text: "Ship X" }];
    await relay.reconcile(api);
    expect(sent.filter((entry) => entry.to === "sup")).toEqual([]);
    // The handback the plugin missed reaches the Supervisor once, after the reload.
    agents.get("lead")!.timeline.push({ type: "assistant_message", text: "X shipped" });
    await relay.reconcile(api);
    await relay.reconcile(api);
    expect(sent.filter((entry) => entry.to === "sup")).toEqual([
      expect.objectContaining({ text: expect.stringContaining("X shipped") }),
    ]);
  });

  test("a Lead asks its Supervisor mid-task and reports only once answered and done", async () => {
    const { coordinator, agents, sent, relay, api, seats } = setup();
    await coordinator.call("sup", "send_agent_prompt", {
      agentId: "lead",
      prompt: "Ship X",
    });
    await coordinator.call("lead", "send_agent_prompt", {
      agentId: "peer",
      prompt: "Build X",
    });
    await expect(
      coordinator.call("peer", "ask_supervisor", {
        question: "Which market first?",
      }),
    ).rejects.toThrow("OVERMIND_ROLE_DENIED");
    sent.length = 0;
    // The question goes up now, while the Peer is still working.
    await coordinator.call("lead", "ask_supervisor", {
      question: "Ship to EU or US first?",
      options: ["EU", "US"],
    });
    expect(sent).toEqual([
      expect.objectContaining({
        to: "sup",
        text: expect.stringContaining("- EU"),
      }),
    ]);
    expect((await seats.get("lead"))["overmind.ask.pending"]).toBe("supervisor");
    // The Supervisor may read the asking Lead's work to answer.
    await expect(
      coordinator.call("sup", "get_agent_activity", { agentId: "lead" }),
    ).resolves.toBeDefined();
    sent.length = 0;
    await relay.onTurnEnded(api, hookAgent("peer", "overmind-peer", "lead"), {
      kind: "completed",
    });
    agents.get("lead")!.timeline = [{ type: "assistant_message", text: "Peer done, still asking" }];
    await relay.onTurnEnded(api, hookAgent("lead", "overmind-lead", "sup"), {
      kind: "completed",
    });
    expect(sent.map((entry) => entry.to)).toEqual(["lead"]);
    await coordinator.call("sup", "send_agent_prompt", {
      agentId: "lead",
      prompt: "EU first",
    });
    expect(await seats.get("lead")).toEqual({});
    agents.get("lead")!.timeline = [{ type: "assistant_message", text: "Shipped to EU" }];
    await relay.onTurnEnded(api, hookAgent("lead", "overmind-lead", "sup"), {
      kind: "completed",
    });
    expect(sent.at(-1)).toMatchObject({
      to: "sup",
      text: expect.stringContaining("Shipped to EU"),
    });
  });

  test("a Lead answers a pending Peer question and clears the relay entry", async () => {
    const { api, coordinator, agents, relay } = setup();
    agents.get("peer")!.pendingPermissions = [
      {
        id: "question-1",
        kind: "question",
        input: {
          questions: [{ header: "Scope", question: "Which API should I keep?" }],
        },
      },
    ];
    await relay.notifyPeerQuestion(
      api,
      "peer",
      "lead",
      agents.get("peer")!.pendingPermissions[0] as never,
    );
    // Use the coordinator's live API path; the question must be answered by ownership and ID.
    await expect(
      coordinator.call("lead", "answer_peer_question", {
        agentId: "peer",
        requestId: "question-1",
        answers: { Scope: "Keep v2" },
      }),
    ).resolves.toMatchObject({ agentId: "peer", accepted: true });
    expect(agents.get("peer")!.pendingPermissions).toEqual([]);
  });

  test("pending reports survive a plugin reload", async () => {
    const statePath = path.join(directory, "state", "relay.json");
    const before = new Relay(undefined, statePath);
    before.expectFinish("peer", "lead");
    await before.flushState();
    expect(new Relay(undefined, statePath).awaitsReport("peer", "lead")).toBe(true);
  });

  test("peer questions survive a plugin reload and are delivered once", async () => {
    const { api, agents, sent } = setup();
    const statePath = path.join(directory, "state", "relay-questions.json");
    agents.get("peer")!.pendingPermissions = [
      {
        id: "q-1",
        kind: "question",
        input: { questions: [{ header: "Q", question: "Pick one" }] },
      },
    ];
    const first = new Relay(undefined, statePath);
    await first.reconcilePeerQuestions(api);
    await first.flushState();
    expect(sent.filter((entry) => entry.to === "lead")).toHaveLength(1);
    const second = new Relay(undefined, statePath);
    await second.reconcilePeerQuestions(api);
    expect(sent.filter((entry) => entry.to === "lead")).toHaveLength(1);
  });

  test("recovers a question persisted before its notification was delivered", async () => {
    const { api, agents, sent } = setup();
    const statePath = path.join(directory, "relay-crash.json");
    agents.get("peer")!.pendingPermissions = [
      { id: "q-crash", kind: "question", input: { questions: [{ title: "Which fixture?" }] } },
    ];
    await writeFile(
      statePath,
      JSON.stringify({
        awaiting: {},
        queues: {},
        panels: [],
        questions: {
          "peer:q-crash": {
            peerId: "peer",
            leadId: "lead",
            requestId: "q-crash",
            text: "Which fixture?",
            delivered: false,
          },
        },
      }),
    );
    const restored = new Relay(undefined, statePath);
    await restored.reconcilePeerQuestions(api);
    await restored.reconcilePeerQuestions(api);
    await restored.flushState();
    expect(sent.filter((entry) => entry.to === "lead")).toHaveLength(1);
  });

  test("a failed queued notification is retained for the next turn boundary", async () => {
    const { api, agents, relay, sent } = setup();
    agents.get("lead")!.status = "running";
    await relay.deliver(api, "lead", { sourceAgentId: "peer", text: "Need a fixture" });
    agents.get("lead")!.status = "idle";
    const ref = api.agents.ref.bind(api.agents);
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("connection closed"))
      .mockImplementation((text, options) => ref("lead").send(text, options));
    vi.spyOn(api.agents, "ref").mockImplementation(((id: string) => ({
      ...ref(id),
      ...(id === "lead" ? { send } : {}),
    })) as typeof api.agents.ref);
    await expect(
      relay.onTurnEnded(api, hookAgent("lead", "overmind-lead", "sup"), { kind: "completed" }),
    ).rejects.toThrow("connection closed");
    expect(relay.pending("lead")).toBe(1);
    await relay.onTurnEnded(api, hookAgent("lead", "overmind-lead", "sup"), { kind: "completed" });
    expect(relay.pending("lead")).toBe(0);
    expect(sent.at(-1)?.text).toBe("Need a fixture");
  });

  test("a queued question is delivered to an idle Lead after reload", async () => {
    const { api, agents, sent } = setup();
    const statePath = path.join(directory, "queued-question.json");
    agents.get("lead")!.status = "running";
    const first = new Relay(undefined, statePath);
    await first.deliver(api, "lead", { sourceAgentId: "peer", text: "Need an answer" });
    await first.flushState();
    agents.get("lead")!.status = "idle";
    const restored = new Relay(undefined, statePath);
    await restored.reconcile(api);
    await restored.flushState();
    expect(sent.at(-1)?.text).toBe("Need an answer");
    expect(restored.pending("lead")).toBe(0);
  });

  test("reports delegated work and holds the notice until the requester is idle", async () => {
    const { coordinator, agents, sent, relay, api } = setup();
    await coordinator.call("lead", "send_agent_prompt", {
      agentId: "peer",
      prompt: "Check X",
    });
    sent.length = 0;
    agents.get("peer")!.timeline = [
      {
        type: "user_message",
        text: '<paseo-system version="1" kind="agent-message" source-agent-id="lead" message-id="m">\nCheck X\n</paseo-system>',
      },
      { type: "assistant_message", text: "X is fine" },
    ];
    agents.get("lead")!.status = "running";
    await relay.onTurnEnded(api, hookAgent("peer", "overmind-peer", "lead"), {
      kind: "completed",
    });
    expect(sent).toEqual([]);
    expect(relay.pending("lead")).toBe(1);
    agents.get("lead")!.status = "idle";
    await relay.onTurnEnded(api, hookAgent("lead", "overmind-lead", "sup"), {
      kind: "completed",
    });
    expect(sent).toEqual([
      expect.objectContaining({
        to: "lead",
        sourceAgentId: "peer",
        text: expect.stringContaining("X is fine"),
      }),
    ]);
    // The next Peer turn was not delegated, so nothing more is reported.
    sent.length = 0;
    await relay.onTurnEnded(api, hookAgent("peer", "overmind-peer", "lead"), {
      kind: "completed",
    });
    expect(sent).toEqual([]);
  });

  test("a parent waits for the report instead of polling the agent it dispatched", async () => {
    const { coordinator, sent, relay, api } = setup();
    const accepted = await coordinator.call("lead", "send_agent_prompt", {
      agentId: "peer",
      prompt: "Check X",
    });
    expect(accepted).toMatchObject({
      next: expect.stringContaining("End your turn"),
    });
    await expect(coordinator.call("lead", "get_agent_status", { agentId: "peer" })).rejects.toThrow(
      "OVERMIND_AWAIT_REPORT",
    );
    await expect(
      coordinator.call("lead", "get_agent_activity", { agentId: "peer" }),
    ).rejects.toThrow("OVERMIND_AWAIT_REPORT");
    await relay.onTurnEnded(api, hookAgent("peer", "overmind-peer", "lead"), {
      kind: "completed",
    });
    await expect(
      coordinator.call("lead", "get_agent_status", { agentId: "peer" }),
    ).resolves.toMatchObject({ agentId: "peer" });
    // A child archived mid-task still wakes the waiting parent.
    await coordinator.call("lead", "send_agent_prompt", {
      agentId: "peer",
      prompt: "Check Y",
    });
    sent.length = 0;
    await relay.onArchived(api, hookAgent("peer", "overmind-peer", "lead"));
    expect(sent).toEqual([
      expect.objectContaining({
        to: "lead",
        text: expect.stringContaining("was archived"),
      }),
    ]);
    expect(relay.awaitsReport("peer", "lead")).toBe(false);
  });

  test("tells the Lead when the Human briefs its Peer directly", async () => {
    const { agents, sent, relay, api } = setup();
    agents.get("peer")!.timeline = [
      { type: "user_message", text: "Also check the logout flow" },
      { type: "assistant_message", text: "Logout is broken" },
    ];
    await relay.onTurnEnded(api, hookAgent("peer", "overmind-peer", "lead"), {
      kind: "completed",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Human message:\nAlso check the logout flow");
    expect(sent[0]!.text).toContain("Logout is broken");
  });
});
