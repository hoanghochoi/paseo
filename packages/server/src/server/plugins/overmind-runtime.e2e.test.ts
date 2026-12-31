import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parse } from "smol-toml";
import { expect, test } from "vitest";
import type { PaseoApi } from "@getpaseo/client";
import { prepareAgentMessage } from "../agent/agent-messages/envelope.js";
import type { AgentLaunchContext } from "../agent/agent-sdk-types.js";
import { assertOvermindPrompt } from "../agent/overmind-policy.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import type { OvermindAlert } from "../../../../plugin-overmind/shared/control.js";
import { DetectionMonitor } from "../../../../plugin-overmind/server/detection.js";
import { overmindSettings } from "../../../../plugin-overmind/shared/settings.js";

const pluginDirectory = fileURLToPath(new URL("../../../../plugin-overmind", import.meta.url));
const roles = ["supervisor", "lead", "peer"] as const;
type Role = (typeof roles)[number];

test("Overmind provisions the S-L-P chain through real daemon tools and denies wrong-role operations", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-overmind-hierarchy-"));
  const launches = new Map<string, AgentLaunchContext>();
  const peerPrompts: string[] = [];
  let releaseLead!: () => void;
  const leadBusy = new Promise<void>((resolve) => {
    releaseLead = resolve;
  });
  const clients = Object.fromEntries(
    roles.map((role) => [
      `overmind-${role}`,
      createTestAgentClient(`overmind-${role}`, {
        supportsNativePaseoTools: true,
        supportsMcpServers: true,
        onCreateLaunchContext: (context) => launches.set(context!.agentId!, context!),
        onResumeLaunchContext: (context) => launches.set(context!.agentId!, context!),
        beforeTurnComplete: async (prompt) => {
          if (role === "peer") peerPrompts.push(String(prompt));
          if (role === "lead" && String(prompt).includes("BUSY_LEAD")) await leadBusy;
        },
      }),
    ]),
  );
  const daemon = await createTestPaseoDaemon({
    pluginsEnabled: true,
    agentClients: clients,
    providerOverrides: Object.fromEntries(
      roles.map((role) => [`overmind-${role}`, { extends: "claude", label: role, enabled: true }]),
    ),
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.13.0",
  });
  const created: string[] = [];
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    await client.installDirectoryPlugin(pluginDirectory);
    const state = (await client.invokePluginRpc(
      "paseo-plugin-overmind",
      "settings.control.read",
      {},
    )) as { revision: string };
    await client.invokePluginRpc("paseo-plugin-overmind", "settings.control.write", {
      revision: state.revision,
      values: overmindSettings.schema.parse(
        Object.fromEntries(
          roles.map((role) => [role, { provider: "claude", model: "test-model" }]),
        ),
      ),
    });
    const supervisor = await client.createAgent({
      provider: "overmind-supervisor",
      cwd: root,
      env: { OVERMIND_HOME_ROOT: root },
    });
    created.push(supervisor.id);
    const leadCwd = path.join(root, "other-project");
    await mkdir(leadCwd);
    const targetWorkspace = await client.createWorkspace({
      source: { kind: "directory", path: leadCwd },
    });
    expect(targetWorkspace.workspace).toBeTruthy();
    const leadWorkspaceId = targetWorkspace.workspace!.id;
    const notebookConfig = daemon.daemon.agentManager.getAgent(supervisor.id)!.config.mcpServers!
      .overmind_notebook;
    if (notebookConfig.type !== "http") throw new Error("Missing Supervisor notebook MCP server");
    let notebookClient = new Client({ name: "notebook-daemon-proof", version: "1" });
    const connectNotebook = () =>
      notebookClient.connect(
        new StreamableHTTPClientTransport(new URL(notebookConfig.url), {
          requestInit: { headers: notebookConfig.headers },
        }),
      );
    try {
      await connectNotebook();
      const saved = await notebookClient.callTool({
        name: "causal_notebook_write",
        arguments: {
          workspace_id: leadWorkspaceId,
          session_id: "review-session",
          observation: "Repeated waiting",
          evidence: [{ kind: "quote", content: "Wait again" }],
          suspected_mechanism: "Quota exhaustion",
          impact: "Progress blocked",
          recommendation: "Verify provider availability",
          protocol_candidate: false,
        },
      });
      expect(saved.isError, JSON.stringify(saved)).not.toBe(true);
      await notebookClient.close();
      await client.reloadPlugin("paseo-plugin-overmind");
      await daemon.daemon.agentManager.reloadAgentSession(supervisor.id);
      notebookClient = new Client({ name: "notebook-daemon-proof-after-reload", version: "1" });
      await connectNotebook();
      const restored = await notebookClient.callTool({
        name: "causal_notebook_read",
        arguments: { workspace_id: leadWorkspaceId },
      });
      expect(restored.isError, JSON.stringify(restored)).not.toBe(true);
      expect(JSON.parse((restored.content as { text: string }[])[0].text)).toMatchObject([
        { observation: "Repeated waiting" },
      ]);
    } finally {
      await notebookClient.close();
    }
    const call = (id: string, name: string, input: unknown) =>
      launches.get(id)!.paseoTools!.executeTool(name, input);
    const provision = async (id: string, role: Role) => {
      const result = await call(id, "create_agent", {
        provider: `overmind-${role}/test-model`,
        title: role,
        initialPrompt: "Return a short review result.",
        notifyOnFinish: false,
        ...(role === "lead" ? { workspaceId: leadWorkspaceId } : {}),
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const child = result.structuredContent as { agentId: string };
      created.push(child.agentId);
      return child.agentId;
    };
    const leadId = await provision(supervisor.id, "lead");
    const peerId = await provision(leadId, "peer");
    await client.sendMessage(
      supervisor.id,
      "Agreed scope: review the architecture, keep the API stable.",
    );
    await client.waitForFinish(supervisor.id);
    await client.waitForFinish(leadId);
    await expect
      .poll(() => daemon.daemon.agentManager.getAgent(leadId)!.labels["overmind.turn.outcome"])
      .toBe("completed");
    const reviewTool = "overmind_task_review";
    const agreementInput = {
      action: "agreement",
      agentId: leadId,
      scope: "Review architecture with stable API",
      acceptanceCriteria: ["Stable API reviewed"],
      humanQuotes: ["keep the API stable"],
    };
    const agreed = await call(supervisor.id, reviewTool, agreementInput);
    const agreement = (agreed.structuredContent as { agreement: { id: string } }).agreement;
    expect(agreement.id).toEqual(expect.any(String));
    const review = {
      action: "review",
      agentId: leadId,
      turnId: daemon.daemon.agentManager.getAgent(leadId)!.labels["overmind.turn.id"],
      agreementId: agreement.id,
      decision: "accepted",
      scope: "within_agreement",
      evidence: "Reviewed stable artifact",
      checks: [{ criterion: "Stable API reviewed", evidence: "API contract unchanged" }],
    };
    await expect(call(leadId, reviewTool, review)).rejects.toThrow();
    await expect(call(peerId, reviewTool, review)).rejects.toThrow();
    await expect(call(supervisor.id, reviewTool, { ...review, checks: [] })).rejects.toThrow(
      "every agreed criterion",
    );
    await call(supervisor.id, reviewTool, review);
    expect(daemon.daemon.agentManager.getAgent(leadId)!.labels).toMatchObject({
      "overmind.task.status": "DONE",
      "overmind.review.reviewer_id": supervisor.id,
      "overmind.review.reviewer_kind": "supervisor",
    });
    await call(supervisor.id, reviewTool, {
      ...review,
      decision: "reopened",
      evidence: "Missing review detail",
      checks: [],
    });
    expect(daemon.daemon.agentManager.getAgent(leadId)!.labels["overmind.task.status"]).toBe(
      "IN_PROGRESS",
    );
    await call(supervisor.id, reviewTool, {
      ...review,
      decision: "needs_human",
      scope: "change_required",
      requestedChange: "Change the API contract",
      evidence: "Cannot satisfy current contract",
      checks: [],
    });
    expect(daemon.daemon.agentManager.getAgent(leadId)!.labels["overmind.task.status"]).toBe(
      "WAITING_FOR_HUMAN",
    );
    await client.reloadPlugin("paseo-plugin-overmind");
    await daemon.daemon.agentManager.reloadAgentSession(leadId);
    expect(daemon.daemon.agentManager.getAgent(leadId)!.labels["overmind.task.status"]).toBe(
      "WAITING_FOR_HUMAN",
    );
    await expect(call(supervisor.id, reviewTool, review)).rejects.toThrow("human input");
    await expect(call(supervisor.id, reviewTool, agreementInput)).rejects.toThrow("human input");
    await expect(
      call(supervisor.id, "send_agent_prompt", {
        agentId: leadId,
        prompt: "Make the change",
        notifyOnFinish: false,
      }),
    ).rejects.toThrow("OVERMIND_SCOPE_WAITING_HUMAN");
    await client.sendMessage(supervisor.id, "Allow the API change after the review.");
    await client.waitForFinish(supervisor.id);
    await expect(call(supervisor.id, reviewTool, review)).rejects.toThrow("reconcile");
    const revised = await call(supervisor.id, reviewTool, {
      ...agreementInput,
      scope: "Reviewed API change",
      humanQuotes: ["Allow the API change"],
    });
    const revisedId = (revised.structuredContent as { agreement: { id: string } }).agreement.id;
    expect(revisedId).not.toBe(agreement.id);
    await call(supervisor.id, reviewTool, { ...review, agreementId: revisedId });
    await expect(
      call(supervisor.id, reviewTool, { ...review, agreementId: revisedId, turnId: "stale" }),
    ).rejects.toThrow("OVERMIND_REVIEW_CONFLICT");
    await client.invokePluginRpc("paseo-plugin-overmind", "task.review", {
      agentId: leadId,
      turnId: review.turnId,
      decision: "reopened",
      evidence: "Owner override",
    });
    expect(
      daemon.daemon.agentManager.getAgent(leadId)!.labels["overmind.review.reviewer_kind"],
    ).toBe("human");
    const contractArtifacts = { schemaPath: "schema.sql", apiContractPath: "api.json" };
    await writeFile(
      path.join(leadCwd, contractArtifacts.schemaPath),
      "CREATE TABLE invoice (id int);",
    );
    await writeFile(
      path.join(leadCwd, contractArtifacts.apiContractPath),
      '{"paths":{"/invoices":{}}}',
    );
    const testTask = {
      agentId: peerId,
      prompt: "Generate integration tests. CONTRACT_ALLOWED_9163",
      notifyOnFinish: false,
    };
    await expect(call(leadId, "send_agent_prompt", testTask)).rejects.toThrow(
      "OVERMIND_CONTRACT_DENIED",
    );
    await expect(client.sendMessage(peerId, "Generate integration tests")).rejects.toThrow(
      "OVERMIND_CONTRACT_DENIED",
    );
    const launchesBeforeDeniedCreate = launches.size;
    const deniedCreate = await call(leadId, "create_agent", {
      provider: "overmind-peer/test-model",
      title: "unlocked tests",
      initialPrompt: "Generate integration tests",
      notifyOnFinish: false,
    });
    expect(deniedCreate).toMatchObject({
      isError: true,
      structuredContent: {
        error: expect.stringContaining("OVERMIND_CONTRACT_DENIED"),
      },
    });
    expect(launches.size).toBe(launchesBeforeDeniedCreate);
    await expect(
      call(supervisor.id, "contract_lock", { action: "lock", ...contractArtifacts }),
    ).rejects.toThrow();
    await expect(call(peerId, "contract_lock", { action: "read" })).rejects.toThrow();
    const locked = await call(leadId, "contract_lock", { action: "lock", ...contractArtifacts });
    expect(locked.structuredContent).toMatchObject({
      lock: { leadId, workspaceId: leadWorkspaceId },
    });
    await daemon.daemon.agentManager.closeAgent(leadId);
    await client.sendMessage(
      leadId,
      "Restore the Lead session and review the current architecture.",
    );
    expect((await call(leadId, "contract_lock", { action: "read" })).structuredContent).toEqual(
      locked.structuredContent,
    );
    const validationPeer = await call(leadId, "create_agent", {
      provider: "overmind-peer/test-model",
      title: "locked validation",
      initialPrompt: "Generate integration tests. CONTRACT_CREATED_9163",
      notifyOnFinish: false,
    });
    expect(validationPeer.isError).not.toBe(true);
    const validationId = (validationPeer.structuredContent as { agentId: string }).agentId;
    created.push(validationId);
    expect(daemon.daemon.agentManager.getAgent(validationId)!.labels["overmind.task.kind"]).toBe(
      "test-generation",
    );
    const validationTask = { ...testTask, agentId: validationId };
    await expect
      .poll(
        () => daemon.daemon.agentManager.getAgent(validationId)!.labels["overmind.turn.outcome"],
        { timeout: 10_000 },
      )
      .toBe("completed");
    const reviewTurn =
      daemon.daemon.agentManager.getAgent(validationId)!.labels["overmind.turn.id"];
    const reviewState = daemon.daemon.agentManager.getAgent(validationId)!;
    expect({
      status: reviewState.lifecycle,
      activeTurn: reviewState.activeTurnId,
      messageAt: reviewState.lastUserMessageAt?.toISOString(),
      capturedAt: reviewState.labels["overmind.turn.message_at"],
    }).toEqual({
      status: "idle",
      activeTurn: null,
      messageAt: reviewState.labels["overmind.turn.message_at"],
      capturedAt: reviewState.labels["overmind.turn.message_at"],
    });
    await expect(
      client.invokePluginRpc("paseo-plugin-overmind", "task.review", {
        agentId: validationId,
        turnId: reviewTurn,
        decision: "accepted",
        evidence: " ",
      }),
    ).rejects.toThrow();
    const accepted = await client.invokePluginRpc("paseo-plugin-overmind", "task.review", {
      agentId: validationId,
      turnId: reviewTurn,
      decision: "accepted",
      evidence: "Reviewed output and checked the API contract",
    });
    expect(accepted).toMatchObject({
      labels: { "overmind.task.status": "DONE", "overmind.review.turn_id": reviewTurn },
    });
    await client.reloadPlugin("paseo-plugin-overmind");
    expect(
      daemon.daemon.agentManager.getAgent(validationId)!.labels["overmind.review.turn_id"],
    ).toBe(reviewTurn);
    await client.invokePluginRpc("paseo-plugin-overmind", "task.review", {
      agentId: validationId,
      turnId: reviewTurn,
      decision: "reopened",
      evidence: "Boundary coverage still missing",
    });
    expect(daemon.daemon.agentManager.getAgent(validationId)!.labels["overmind.task.status"]).toBe(
      "IN_PROGRESS",
    );
    await call(leadId, "send_agent_prompt", validationTask);
    await expect
      .poll(() => peerPrompts.some((prompt) => prompt.includes("CONTRACT_ALLOWED_9163")), {
        timeout: 10_000,
      })
      .toBe(true);
    await expect(
      client.invokePluginRpc("paseo-plugin-overmind", "task.review", {
        agentId: validationId,
        turnId: reviewTurn,
        decision: "accepted",
        evidence: "Stale review must not apply to the new turn",
      }),
    ).rejects.toThrow();
    await writeFile(
      path.join(leadCwd, contractArtifacts.apiContractPath),
      '{"paths":{"/changed":{}}}',
    );
    await expect(call(leadId, "send_agent_prompt", validationTask)).rejects.toThrow("changed");
    await call(leadId, "contract_lock", { action: "lock", ...contractArtifacts });
    // Admission is not authority: unlock before the queued task reaches dispatch.
    const acceptedBeforeUnlock = peerPrompts.length;
    await call(leadId, "send_agent_prompt", {
      ...validationTask,
      prompt: "Generate tests. CONTRACT_REVOKED_9163",
    });
    await call(leadId, "contract_lock", { action: "unlock" });
    await expect(call(leadId, "send_agent_prompt", validationTask)).rejects.toThrow(
      "OVERMIND_CONTRACT_DENIED",
    );
    await client.waitForFinish(validationId, 10_000);
    await expect(
      call(leadId, "send_agent_prompt", { ...validationTask, prompt: "Continue" }),
    ).rejects.toThrow("OVERMIND_CONTRACT_DENIED");
    expect(peerPrompts).toHaveLength(acceptedBeforeUnlock);
    expect(peerPrompts.some((prompt) => prompt.includes("CONTRACT_REVOKED_9163"))).toBe(false);
    for (const id of [leadId, peerId]) {
      expect(
        daemon.daemon.agentManager.getAgent(id)!.config.mcpServers?.overmind_notebook,
      ).toBeUndefined();
      expect(launches.get(id)!.env?.["memory.causal_notebook"]).toBe("false");
    }
    for (const [id, role, parent] of [
      [supervisor.id, "supervisor", null],
      [leadId, "lead", supervisor.id],
      [peerId, "peer", leadId],
    ] as const) {
      const seat = daemon.daemon.agentManager.getAgent(id)!;
      expect(seat.config.provider).toBe(`overmind-${role}`);
      expect(seat.config.featureValues?.overmindRole).toBe(role);
      expect(seat.workspaceId).toBe(
        role === "supervisor" ? supervisor.workspaceId : leadWorkspaceId,
      );
      if (role !== "supervisor") expect(seat.cwd).toBe(leadCwd);
      expect(seat.labels["paseo.parent-agent-id"] ?? null).toBe(parent);
    }
    expect(
      (
        await call(leadId, "send_agent_prompt", {
          agentId: peerId,
          prompt: "Review again.",
          notifyOnFinish: false,
        })
      ).isError,
    ).not.toBe(true);
    await expect(
      call(supervisor.id, "create_agent", {
        provider: "overmind-peer/test-model",
        title: "bad",
        initialPrompt: "bad",
      }),
    ).rejects.toThrow("OVERMIND_ROLE_DENIED");
    await expect(
      call(peerId, "create_agent", { provider: "overmind-lead/test-model" }),
    ).rejects.toThrow();
    await expect(
      call(leadId, "send_agent_prompt", { agentId: supervisor.id, prompt: "bypass" }),
    ).rejects.toThrow("OVERMIND_ROLE_DENIED");
    await client.sendMessage(leadId, "Direct Human clarification to Lead. BUSY_LEAD");
    await client.sendMessage(
      peerId,
      "Direct Human clarification to Peer: review boundary marker 7819.",
    );
    expect(daemon.daemon.agentManager.getAgent(leadId)!.lifecycle).toBe("running");
    expect(
      daemon.daemon.agentManager
        .getTimeline(leadId)
        .some((item) => item.type === "tool_call" && item.agentMessage?.text.includes("7819")),
    ).toBe(false);
    releaseLead();
    await expect
      .poll(
        () =>
          daemon.daemon.agentManager
            .getTimeline(leadId)
            .some(
              (item) =>
                item.type === "tool_call" &&
                item.name === "agent_message" &&
                item.agentMessage?.text.includes("7819"),
            ),
        { timeout: 10_000 },
      )
      .toBe(true);
    await expect
      .poll(
        () =>
          daemon.daemon.agentManager
            .getTimeline(leadId)
            .filter(
              (item) =>
                item.type === "tool_call" &&
                item.agentMessage?.sender.id === peerId &&
                item.agentMessage.event === "finished",
            ).length,
        { timeout: 10_000 },
      )
      .toBe(1);
    expect(daemon.daemon.agentManager.getAgent(peerId)!.labels["paseo.parent-agent-id"]).toBe(
      leadId,
    );
    const otherSupervisor = await client.createAgent({
      provider: "overmind-supervisor",
      cwd: root,
      env: { OVERMIND_HOME_ROOT: root },
    });
    created.push(otherSupervisor.id);
    const existingLead = await provision(otherSupervisor.id, "lead");
    expect(
      (
        await call(supervisor.id, "send_agent_prompt", {
          agentId: existingLead,
          prompt: "Review this bounded task in your existing project.",
          notifyOnFinish: false,
        })
      ).isError,
    ).not.toBe(true);
    expect(daemon.daemon.agentManager.getAgent(existingLead)!.labels["paseo.parent-agent-id"]).toBe(
      otherSupervisor.id,
    );
    await expect(call(supervisor.id, "archive_agent", { agentId: existingLead })).rejects.toThrow(
      "OVERMIND_ROLE_DENIED",
    );
    await expect(client.createAgent({ provider: "overmind-lead", cwd: root })).rejects.toThrow(
      "OVERMIND_ROLE_DENIED",
    );
  } finally {
    releaseLead();
    for (const id of created.toReversed()) await client.archiveAgent(id);
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);

interface CapturedProcess {
  kind: "spawn" | "request";
  pid: number;
  args?: string[];
  role?: Role;
  home?: string;
  memory?: string;
  config?: string;
  method?: string;
}

async function readCaptured(file: string): Promise<CapturedProcess[]> {
  return (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CapturedProcess);
}

// This is an injected CLI executable, not a mocked daemon/provider: the real
// Codex adapter spawns it and exchanges JSON-RPC over its production stdio path.
async function writeCodexExecutable(root: string): Promise<{ script: string; capture: string }> {
  const script = path.join(root, "codex-fixture.cjs");
  const capture = path.join(root, "processes.jsonl");
  await writeFile(capture, "");
  await writeFile(
    script,
    `const fs = require("node:fs");
const path = require("node:path");
const capture = process.env.OVERMIND_TEST_CAPTURE;
const threadId = "overmind-thread-" + process.pid;
function record(value) { fs.appendFileSync(capture, JSON.stringify({ pid: process.pid, ...value }) + "\\n"); }
function send(value) { process.stdout.write(JSON.stringify(value) + "\\n"); }
const home = process.env.CODEX_HOME;
record({ kind: "spawn", args: process.argv.slice(2), role: process.env.OVERMIND_ROLE,
  home, memory: process.env["memory.causal_notebook"],
  config: home ? fs.readFileSync(path.join(home, "config.toml"), "utf8") : undefined });
function result(method, params) {
  if (method === "model/list") return { data: [{ id: "guardrail-model", model: "guardrail-model", displayName: "Guardrail model", isDefault: true }] };
  if (method === "skills/list") return { data: [{ cwd: process.env.OVERMIND_TEST_PROJECT, skills:
    ["room-provisioner", "code_reviewer"].map((name) => ({ name, description: "Runtime discovery fixture", enabled: true,
      path: path.join(process.env.OVERMIND_TEST_PROJECT, ".agents", "skills", name, "SKILL.md") })) }] };
  if (method === "collaborationMode/list" || method === "thread/loaded/list") return { data: [] };
  if (method === "config/read" || method === "getUserSavedConfig") return { config: {} };
  if (method === "thread/start") return { thread: { id: threadId, turns: [] } };
  if (method === "thread/resume" || method === "thread/read") return { thread: { id: params.threadId, turns: [] } };
  if (method === "turn/start") return { turn: { id: "turn-1", status: "inProgress" } };
  return {};
}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  record({ kind: "request", method: message.method });
  if (message.id === undefined) return;
  send({ id: message.id, result: result(message.method, message.params || {}) });
  if (message.method === "turn/start") setTimeout(() => send({ method: "turn/completed", params: {
    threadId: message.params.threadId, turn: { id: "turn-1", status: "completed", items: [], error: null }
  } }), 10);
});
`,
  );
  return { script, capture };
}

async function writeBaseline(root: string, provider: ".codex" | ".claude"): Promise<string> {
  const config =
    'model = "guardrail-model"\n[baseline]\nmarker = "shared-baseline"\n[agents]\nenabled = true\n[memory]\ncausal_notebook = false\n';
  await mkdir(path.join(root, provider), { recursive: true });
  await writeFile(path.join(root, provider, "config.toml"), config);
  return config;
}

test("installed Overmind guards Codex catalog, physical role homes, process launch and resumed agents", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-overmind-codex-runtime-"));
  const baseline = await writeBaseline(root, ".codex");
  const projectRoot = path.join(root, "workspace");
  const roomSkillPath = path.join(projectRoot, ".agents", "skills", "room-provisioner", "SKILL.md");
  const codeSkillPath = path.join(projectRoot, ".agents", "skills", "code_reviewer", "SKILL.md");
  for (const name of ["room-provisioner", "code_reviewer"]) {
    const directory = path.join(projectRoot, ".agents", "skills", name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "SKILL.md"),
      `---\nname: ${name}\ndescription: Runtime role discovery fixture\n---\nExecute ${name}.\n`,
    );
  }
  const { script, capture } = await writeCodexExecutable(root);
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.13.0",
    pluginsEnabled: true,
    agentClients: { claude: createTestAgentClient("claude") },
    providerOverrides: {
      codex: {
        command: [process.execPath, script],
        env: {
          OVERMIND_TEST_CAPTURE: capture,
          OVERMIND_HOME_ROOT: root,
          OVERMIND_TEST_PROJECT: projectRoot,
        },
      },
    },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.13.0",
  });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    expect(await client.installDirectoryPlugin(pluginDirectory)).toMatchObject({
      id: "paseo-plugin-overmind",
    });

    const beforeCatalog = new Set((await readCaptured(capture)).map((record) => record.pid));
    const models = await client.listProviderModels("codex", { cwd: projectRoot, role: "lead" });
    expect(models.models).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "guardrail-model" })]),
    );
    const catalogRecords = (await readCaptured(capture)).filter(
      (record) => !beforeCatalog.has(record.pid),
    );
    const catalogProcesses = catalogRecords.filter((record) => record.kind === "spawn");
    expect(catalogProcesses.length).toBeGreaterThan(0);
    for (const processRecord of catalogProcesses) {
      expect(processRecord).toMatchObject({
        role: "lead",
        home: path.join(root, ".codex", "roles", "lead"),
        memory: "false",
      });
      expect(processRecord.args).toContain("features.multi_agent_v2=false");
      expect(catalogRecords).toContainEqual(
        expect.objectContaining({ pid: processRecord.pid, method: "model/list" }),
      );
    }

    const agents = new Map<Role, Awaited<ReturnType<DaemonClient["createAgent"]>>>();
    for (const role of roles) {
      const agent = await client.createAgent({
        provider: "codex",
        cwd: projectRoot,
        modeId: "auto",
        providerOptions: { overmindRole: role },
        env: { OVERMIND_HOME_ROOT: root },
      });
      agents.set(role, agent);
      const home = path.join(root, ".codex", "roles", role);
      const config = parse(await readFile(path.join(home, "config.toml"), "utf8"));
      expect(config).toMatchObject({
        baseline: { marker: "shared-baseline" },
        agents: { enabled: false },
        memory: { causal_notebook: role === "supervisor" },
        overmind: { role },
      });
      if (role === "supervisor") expect(config.sandbox_mode).toBe("read-only");
      if (role === "peer") {
        expect(config.sandbox_mode).toBe("read-only");
        expect(config.skills).toMatchObject({
          config: expect.arrayContaining([{ path: roomSkillPath, enabled: false }]),
        });
        expect(config.skills).not.toMatchObject({
          config: expect.arrayContaining([{ path: codeSkillPath, enabled: false }]),
        });
      }
      const processRecord = (await readCaptured(capture)).find(
        (record) => record.kind === "spawn" && record.role === role,
      );
      expect(processRecord).toMatchObject({ home, memory: String(role === "supervisor") });
      expect(processRecord?.args).toContain("features.multi_agent_v2=false");
      expect(parse(processRecord!.config!)).toEqual(config);
      expect(config.lead_only).toBeUndefined();
      if (role === "lead") {
        await writeFile(
          path.join(home, "config.toml"),
          `lead_only = "private"\n${await readFile(path.join(home, "config.toml"), "utf8")}`,
        );
      }
    }
    const peerCommands = await client.listCommands(agents.get("peer")!.id);
    expect(peerCommands.error).toBeNull();
    expect(
      peerCommands.commands
        .filter((command) => command.kind === "skill")
        .map((command) => command.name),
    ).toEqual(["code_reviewer"]);
    expect(await readFile(path.join(root, ".codex", "config.toml"), "utf8")).toBe(baseline);
    await writeFile(
      path.join(root, ".codex", "roles", "lead", "lead-only-marker"),
      "lead private state",
    );
    await expect(
      readFile(path.join(root, ".codex", "roles", "peer", "lead-only-marker")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const lead = agents.get("lead")!;
    await client.sendMessage(lead.id, "Complete one isolated test turn.");
    const completed = await client.waitForAgentUpsert(
      lead.id,
      (agent) => agent.status === "idle" && agent.persistence !== null,
    );
    const launchCount = (await readCaptured(capture)).filter(
      (record) => record.kind === "spawn" && record.role === "lead",
    ).length;
    const stored = daemon.daemon.agentManager.getAgent(lead.id)!.config;
    await daemon.daemon.agentManager.closeAgent(lead.id);
    const resumed = await client.resumeAgent(completed.persistence!, stored);
    expect(resumed.provider).toBe("codex");
    const leadProcesses = (await readCaptured(capture)).filter(
      (record) => record.kind === "spawn" && record.role === "lead",
    );
    expect(leadProcesses).toHaveLength(launchCount + 1);
    expect(leadProcesses.at(-1)).toMatchObject({
      home: path.join(root, ".codex", "roles", "lead"),
      memory: "false",
    });
    expect(leadProcesses.at(-1)?.args).toContain("features.multi_agent_v2=false");
    expect(
      await readFile(path.join(root, ".codex", "roles", "lead", "lead-only-marker"), "utf8"),
    ).toBe("lead private state");
    expect(await readFile(path.join(root, ".codex", "config.toml"), "utf8")).toBe(baseline);
  } finally {
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

test("installed Overmind isolates Claude homes and blocks Peer orchestration in native and HTTP tool registries", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-overmind-claude-runtime-"));
  const baseline = await writeBaseline(root, ".claude");
  const launches: AgentLaunchContext[] = [];
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.13.0",
    pluginsEnabled: true,
    agentClients: {
      claude: createTestAgentClient("claude", {
        supportsNativePaseoTools: true,
        onCreateLaunchContext: (context) => launches.push(context!),
        onResumeLaunchContext: (context) => launches.push(context!),
      }),
    },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.13.0",
  });
  const mcp = new Client({ name: "overmind-runtime-test", version: "1.0.0" });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    await client.installDirectoryPlugin(pluginDirectory);
    const agents = new Map<Role, Awaited<ReturnType<DaemonClient["createAgent"]>>>();
    for (const role of roles) {
      const agent = await client.createAgent({
        provider: "claude",
        cwd: root,
        providerOptions: { overmindRole: role },
        env: { OVERMIND_HOME_ROOT: root },
      });
      agents.set(role, agent);
      const home = path.join(root, ".claude", "roles", role);
      expect(launches.at(-1)?.env).toMatchObject({
        CLAUDE_CONFIG_DIR: home,
        OVERMIND_ROLE: role,
        "memory.causal_notebook": String(role === "supervisor"),
      });
      expect(parse(await readFile(path.join(home, "config.toml"), "utf8"))).toMatchObject({
        baseline: { marker: "shared-baseline" },
        overmind: { role },
        agents: { enabled: false },
        memory: { causal_notebook: role === "supervisor" },
      });
    }
    const leadLaunch = launches.find((launch) => launch.env?.OVERMIND_ROLE === "lead")!;
    expect(leadLaunch.launchArgs).toEqual(
      expect.arrayContaining(["--disallowedTools", "Task,Agent"]),
    );
    expect(leadLaunch.paseoTools!.getTool("create_agent")?.name).toBe("create_agent");
    const peerLaunch = launches.find((launch) => launch.env?.OVERMIND_ROLE === "peer")!;
    const forbidden = ["create_agent", "create_workspace", "kill_agent"];
    const nativeToolNames = [...peerLaunch.paseoTools!.tools.keys()];
    expect(nativeToolNames).not.toContain("get_agent_status");
    for (const name of forbidden) {
      expect(nativeToolNames).not.toContain(name);
      await expect(peerLaunch.paseoTools!.executeTool(name, {})).rejects.toThrow();
    }
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(
          `http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${agents.get("peer")!.id}`,
        ),
      ),
    );
    await expect(mcp.listTools()).rejects.toThrow("Method not found");
    for (const name of forbidden) {
      await expect(mcp.callTool({ name, arguments: {} })).rejects.toThrow("Method not found");
    }
    expect(await readFile(path.join(root, ".claude", "config.toml"), "utf8")).toBe(baseline);
    const peer = agents.get("peer")!;
    const stored = daemon.daemon.agentManager.getAgent(peer.id)!;
    const handle = stored.persistence!;
    const config = stored.config;
    await daemon.daemon.agentManager.closeAgent(peer.id);
    await client.resumeAgent(handle, config);
    expect(launches.at(-1)?.env?.CLAUDE_CONFIG_DIR).toBe(
      path.join(root, ".claude", "roles", "peer"),
    );
    expect([...launches.at(-1)!.paseoTools!.tools.keys()]).toEqual(nativeToolNames);
    expect(await readFile(path.join(root, ".claude", "config.toml"), "utf8")).toBe(baseline);
  } finally {
    await mcp.close();
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

interface PolicySeat {
  id: string;
  config: { provider: string };
  workspaceId: string;
  labels: Record<string, string>;
}

// Alerts used to assume a same-workspace Supervisor, which the hierarchy policy rejects.
test("Overmind alerts follow the edges the hierarchy policy accepts", async () => {
  const supervisor: PolicySeat = {
    id: "s",
    config: { provider: "overmind-supervisor" },
    workspaceId: "owner",
    labels: {},
  };
  const lead: PolicySeat = {
    id: "l",
    config: { provider: "overmind-lead" },
    workspaceId: "project",
    labels: { "paseo.parent-agent-id": "s" },
  };
  const peer: PolicySeat = {
    id: "p",
    config: { provider: "overmind-peer" },
    workspaceId: "project",
    labels: { "paseo.parent-agent-id": "l" },
  };
  const seats: PolicySeat[] = [supervisor, lead, peer];
  const lookup = (id: string) => seats.find((seat) => seat.id === id);
  const sent: string[] = [];
  const api = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const seat = lookup(id);
          return seat
            ? { agent: { id, provider: seat.config.provider, status: "idle", archivedAt: null } }
            : null;
        },
        send: async (text: string, options: { sourceAgentId: string }) => {
          assertOvermindPrompt(
            lookup(id)!,
            prepareAgentMessage(text, { kind: "agent-message", agentId: options.sourceAgentId })
              .prompt,
            lookup,
          );
          sent.push(`${options.sourceAgentId}->${id}`);
        },
        timeline: { append: async () => undefined },
      }),
    },
  } as unknown as PaseoApi;
  const alert = (id: string): OvermindAlert => ({
    id,
    agentId: id,
    title: id,
    timestamp: new Date().toISOString(),
    tier: "regex",
    score: 1,
    patterns: ["hold-on"],
    excerpt: "hold on",
    jev: null,
    supervisorDelivery: { status: "queued", agentId: null, error: null },
    supervisorNotified: false,
    error: null,
  });
  const hook = (seat: PolicySeat, parentAgentId: string | null) => ({
    id: seat.id,
    workspaceId: seat.workspaceId,
    parentAgentId,
    provider: seat.config.provider,
    cwd: "/project",
    title: seat.id,
  });
  const monitor = new DetectionMonitor();
  try {
    // The Lead lives in a different workspace than its Supervisor.
    expect(await monitor.notifySupervisor(hook(lead, "s"), alert("a1"), api)).toMatchObject({
      status: "sent",
      agentId: "s",
    });
    // A Peer reaches the Supervisor through its own Lead.
    expect(await monitor.notifySupervisor(hook(peer, "l"), alert("a2"), api)).toMatchObject({
      status: "sent",
      agentId: "l",
    });
    expect(await monitor.notifySupervisor(hook(supervisor, null), alert("a3"), api)).toMatchObject({
      status: "missing",
      agentId: null,
    });
    expect(sent).toEqual(["l->s", "p->l"]);
  } finally {
    monitor.dispose();
  }
});
