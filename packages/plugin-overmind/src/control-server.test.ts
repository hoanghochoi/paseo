import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderOverride } from "@getpaseo/protocol/provider-config";
import { overmindSettings, profileBinding } from "../shared/settings.js";
import { roleForProvider } from "../shared/providers.js";
import {
  enforcedProviderOptions,
  profileStatuses,
  publishProfiles,
  resolveDriver,
  seatProfiles,
} from "../server/providers.js";
import { checkJev, evaluateJev } from "../server/jev.js";
import { imageDataUri } from "../server/image.js";
import {
  DetectionMonitor,
  detectOutput,
  detectUnverifiedClaim,
  detectBlockedHandback,
  detectLeadOverreach,
  latestExchange,
  leadEdits,
  matchRules,
} from "../server/detection.js";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { RepetitionTracker } from "../server/repetition.js";
import { SeatStore } from "../server/seat-store.js";
import { isOvermindAgent } from "../shared/membership.js";
import { createContribution } from "../server/index.js";
import { CausalNotebook } from "../server/modules/causal_notebook.js";
import { DriverRegistry } from "../server/adapters/index.js";
import { DetectionLog } from "../server/detection-log.js";
import { encodeTexts } from "../server/embedding.js";

vi.mock("../server/embedding.js", () => ({
  configureEmbeddingRuntime: vi.fn(),
  encodeTexts: vi.fn(async () => [
    [1, 0],
    [1, 0],
  ]),
  prepareBuiltinEmbedding: vi.fn(async () => undefined),
  builtinEmbeddingStatus: () => ({
    status: "ready",
    progress: 100,
    error: null,
  }),
  checkEmbedding: vi.fn(),
  listEmbeddingModels: vi.fn(),
  disposeEmbedding: vi.fn(),
}));

function profileApi(providers: Record<string, unknown> = {}) {
  let config = { providers };
  const patch = vi.fn(
    async (input: { providers?: Record<string, object>; removeProviders?: string[] }) => {
      const next: Record<string, unknown> = { ...config.providers };
      for (const id of input.removeProviders ?? []) delete next[id];
      // Paseo merges a provider patch: keys it omits keep their old value.
      for (const [id, entry] of Object.entries(input.providers ?? {}))
        next[id] = { ...(next[id] as object), ...entry };
      config = { providers: next };
      return { config };
    },
  );
  const api = {
    config: { get: async () => ({ config }), patch },
    providers: {
      listModels: async () => ({
        models: [
          {
            id: "chosen",
            label: "Chosen",
            thinkingOptions: [{ id: "high", label: "High" }],
          },
        ],
      }),
    },
  } as unknown as PaseoApi;
  return { api, patch, getConfig: () => config };
}

async function listening(url: string): Promise<boolean> {
  try {
    return (await fetch(url)).status === 403;
  } catch {
    return false;
  }
}

describe("Overmind control backend", () => {
  test("reads a host image an agent linked, and nothing that is not an image", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "overmind-image-"));
    try {
      const png = path.join(root, "concept.png");
      await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const expected = "data:image/png;base64,iVBORw==";
      expect(await imageDataUri(png)).toBe(expected);
      expect(await imageDataUri(pathToFileURL(png).href)).toBe(expected);
      await writeFile(path.join(root, "secret.txt"), "token");
      await expect(imageDataUri(path.join(root, "secret.txt"))).rejects.toThrow("png, jpg");
      await expect(imageDataUri("concept.png")).rejects.toThrow("tuyệt đối");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("publishes owned native profiles and verifies the model and thinking", async () => {
    const values = overmindSettings.schema.parse({
      supervisor: {
        provider: "codex",
        model: "chosen",
        thinkingOptionId: "high",
      },
    });
    const fixture = profileApi();
    const result = await publishProfiles(fixture.api, values);
    expect(result[0].status).toBe("ready");
    expect(fixture.patch).toHaveBeenCalledOnce();
    expect(fixture.getConfig().providers["overmind-supervisor"]).toMatchObject({
      extends: "codex",
      label: "Overmind Supervisor",
      env: {
        OVERMIND_ROLE: "supervisor",
        OVERMIND_PROFILE_OWNER: "paseo-plugin-overmind",
        // Native archive and unarchive run without a launch env; they need the role home.
        CODEX_HOME: path.join(homedir(), ".codex", "roles", "supervisor"),
      },
      models: [{ id: "chosen", thinkingOptions: [{ id: "high", isDefault: true }] }],
    });
    expect((await profileStatuses(fixture.api, values))[0].status).toBe("ready");
  });

  test("profiles keep the Supervisor read-only and Claude seats without native sub-agents", async () => {
    const values = overmindSettings.schema.parse({
      supervisor: {
        provider: "codex",
        model: "chosen",
        thinkingOptionId: "high",
      },
      lead: { provider: "claude", model: "chosen", thinkingOptionId: "high" },
    });
    const fixture = profileApi();
    await publishProfiles(fixture.api, values);
    const { providers } = fixture.getConfig() as {
      providers: Record<string, { options?: object; disallowedTools?: string[] }>;
    };
    // Profile options outrank the permission mode Settings picks for the seat.
    expect(providers["overmind-supervisor"]!.options).toEqual({
      sandbox_mode: "read-only",
    });
    // The Lead keeps its write tools for small edits; the sensor measures them.
    expect(providers["overmind-lead"]!.disallowedTools).toEqual(["Task", "Agent"]);
    // Republishing the enforced profile is not mistaken for a leftover override.
    expect((await publishProfiles(fixture.api, values)).map((entry) => entry.status)).toEqual([
      "ready",
      "ready",
      "unconfigured",
      "unconfigured",
    ]);
    // A profile published before enforcement is reported as needing registration.
    const stale = profileApi({
      "overmind-supervisor": {
        ...providers["overmind-supervisor"],
        options: undefined,
      },
    });
    expect((await profileStatuses(stale.api, values))[0].status).toBe("missing");
    expect(enforcedProviderOptions("supervisor", "claude", {})).toEqual({
      disallowedTools: ["Task", "Agent", "Edit", "Write", "NotebookEdit", "Bash"],
    });
    expect(enforcedProviderOptions("lead", "codex", { service_tier: "fast" })).toEqual({
      service_tier: "fast",
    });
    expect(enforcedProviderOptions("peer", "codex", { web_search: "disabled" })).toEqual({
      web_search: "disabled",
    });
    expect(enforcedProviderOptions("peer", "claude", {})).toEqual({
      disallowedTools: ["Task", "Agent"],
    });
  });

  test("switching a role to another provider drops the old provider overrides", async () => {
    const claudeLead = overmindSettings.schema.parse({
      lead: { provider: "claude", model: "chosen", thinkingOptionId: "high" },
    });
    const fixture = profileApi();
    await publishProfiles(fixture.api, claudeLead);
    const codexLead = overmindSettings.schema.parse({
      lead: { provider: "codex", model: "chosen", thinkingOptionId: "high" },
    });
    expect((await publishProfiles(fixture.api, codexLead))[1]).toMatchObject({
      status: "ready",
    });
    expect(fixture.patch).toHaveBeenCalledWith({
      removeProviders: ["overmind-lead"],
    });
    const lead = fixture.getConfig().providers["overmind-lead"] as ProviderOverride;
    expect(lead).toMatchObject({
      extends: "codex",
      env: { OVERMIND_SOURCE_PROVIDER: "codex" },
    });
    expect(lead.disallowedTools).toBeUndefined();
  });

  test("disables the profiles of removed Peer kinds but registers Peer B", async () => {
    const values = overmindSettings.schema.parse({
      peer: { provider: "codex", model: "chosen" },
      peerB: { provider: "claude", model: "chosen" },
      peerKinds: [
        {
          id: "scout",
          purpose: "Scout",
          provider: "opencode",
          model: "chosen",
        },
      ],
    });
    expect(values).not.toHaveProperty("peerKinds");
    const fixture = profileApi({
      "overmind-peer-old": {
        extends: "codex",
        env: { OVERMIND_PROFILE_OWNER: "paseo-plugin-overmind" },
      },
    });
    const result = await publishProfiles(fixture.api, values);
    expect(result.map((entry) => entry.id)).toEqual([
      "overmind-supervisor",
      "overmind-lead",
      "overmind-peer",
      "overmind-peer-b",
    ]);
    expect(fixture.getConfig().providers["overmind-peer-old"]).toMatchObject({
      enabled: false,
    });
    // Peer B shares the old kinds' prefix but is a live profile, registered as a Peer.
    expect(fixture.getConfig().providers["overmind-peer-b"]).toMatchObject({
      enabled: true,
      extends: "claude",
      env: { OVERMIND_ROLE: "peer" },
    });
    expect(fixture.getConfig().providers["overmind-peer-b"]!.env?.CODEX_HOME).toBeUndefined();
    expect(roleForProvider("overmind-peer-b")).toBe("peer");
    expect(profileBinding(values, "overmind-peer-b")).toEqual(values.peerB);
    // A live seat created from an old kind profile is still a Peer.
    expect(roleForProvider("overmind-peer-old")).toBe("peer");
    expect(profileBinding(values, "overmind-peer-old")).toBeNull();
    expect((await seatProfiles(fixture.api, values)).map((entry) => entry.provider)).toEqual([
      "overmind-peer",
      "overmind-peer-b",
    ]);
  });

  test("an agy-acp ACP provider backs a Peer but no other role", async () => {
    const values = overmindSettings.schema.parse({
      lead: { provider: "agy-acp", model: "chosen" },
      peer: { provider: "agy-acp", model: "chosen" },
    });
    const fixture = profileApi({
      "agy-acp": {
        extends: "acp",
        label: "Antigravity ACP",
        command: ["C:\\tools\\agy-acp\\target\\release\\agy-acp.exe"],
      },
    });
    const result = await publishProfiles(fixture.api, values);
    expect(result[1]).toMatchObject({
      status: "error",
      error: expect.stringContaining("Overmind Lead không dùng được Antigravity"),
    });
    expect(result[2]).toMatchObject({ id: "overmind-peer", status: "ready" });
    expect(fixture.getConfig().providers["overmind-peer"]).toMatchObject({
      extends: "acp",
      command: ["C:\\tools\\agy-acp\\target\\release\\agy-acp.exe"],
    });
    expect(await resolveDriver(fixture.api, "overmind-peer")).toBe("agy");
    expect(await resolveDriver(fixture.api, "codex")).toBe("codex");
  });

  test("preserves foreign profiles and rejects plugin inheritance before writing config", async () => {
    const foreign = profileApi({
      "overmind-supervisor": { label: "My provider" },
    });
    const values = overmindSettings.schema.parse({
      supervisor: { provider: "codex", model: "chosen" },
      lead: { provider: "antigravity", model: "chosen" },
      peer: { provider: "antigravity", model: "chosen" },
    });
    const result = await publishProfiles(foreign.api, values);
    expect(result[0]).toMatchObject({
      status: "error",
      error: expect.stringContaining("không ghi đè"),
    });
    expect(result[1]).toMatchObject({
      status: "error",
      error: expect.stringContaining("Overmind Lead không dùng được Antigravity"),
    });
    expect(result[2]).toMatchObject({
      status: "error",
      error: expect.stringContaining("qua provider ACP agy-acp"),
    });
    const other = await publishProfiles(
      profileApi({}).api,
      overmindSettings.schema.parse({ lead: { provider: "muse", model: "chosen" } }),
    );
    expect(other[1]).toMatchObject({
      status: "error",
      error: expect.stringContaining("provider plugin muse"),
    });
    expect(foreign.patch).not.toHaveBeenCalled();
  });

  test("only accepts explicit Overmind markers or profile IDs", () => {
    expect(isOvermindAgent({}, "overmind-supervisor")).toBe(true);
    expect(isOvermindAgent({}, "codex")).toBe(false);
    expect(isOvermindAgent({ "overmind.enabled": "false" }, "overmind-peer")).toBe(false);
  });

  test("uses custom regexes and real semantic encoder results after regex fallback", async () => {
    const values = overmindSettings.schema.parse({
      detection: {
        includeDefaults: false,
        extraPatterns: ["needs human"],
        references: ["blocked"],
        threshold: 0.9,
      },
    });
    expect(await detectOutput(values, "This needs human review")).toMatchObject({
      tier: "hybrid",
      patterns: ["custom-1"],
      matched: "This needs human review",
      confirmed: true,
    });
    expect(await detectOutput(values, "Unresolved blocker")).toMatchObject({
      tier: "semantic",
      score: 1,
    });
    expect(await detectOutput(values, "")).toBeNull();
    expect(() => overmindSettings.schema.parse({ detection: { extraPatterns: ["("] } })).toThrow();
  });

  test("takes the latest user exchange and never appends alerts for ordinary agents", async () => {
    expect(
      latestExchange([
        { type: "user_message", text: "old" },
        { type: "assistant_message", text: "old answer" },
        { type: "user_message", text: "latest" },
        { type: "assistant_message", text: "but blocked" },
      ]),
    ).toEqual({ objective: "latest", output: "but blocked", verified: false });
    const append = vi.fn();
    const refetch = vi.fn();
    const api = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { labels: {} } }),
          timeline: { append, refetch },
        }),
      },
    } as unknown as PaseoApi;
    const monitor = new DetectionMonitor();
    const agent: PluginHookAgent = {
      id: "ordinary",
      provider: "codex",
      cwd: ".",
      workspaceId: null,
      parentAgentId: null,
      title: null,
    };
    await monitor.onTurnEnded(
      agent,
      "turn",
      { kind: "completed" },
      api,
      overmindSettings.schema.parse({}),
    );
    expect(refetch).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    monitor.dispose();
  });

  test("ignores a bare 'but', logs rejected candidates and skips the Supervisor", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "overmind-detections-"));
    const log = new DetectionLog(path.join(directory, "detections.jsonl"));
    const values = overmindSettings.schema.parse({});
    try {
      expect(matchRules(values, "It works, but the docs are thin.")).toBeNull();
      expect(matchRules(values, "Tôi vẫn lỗi ở bước migrate.")).toMatchObject({
        patterns: ["vi-repeated-failure"],
        antiPatterns: ["repeated-local-patch"],
      });
      const append = vi.fn();
      const refetch = vi.fn(async () => ({
        entries: [
          { item: { type: "user_message", text: "check" } },
          {
            item: {
              type: "assistant_message",
              text: "I'm blocked until the review lands.",
            },
          },
        ],
      }));
      const api = {
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: { labels: {} } }),
            timeline: { refetch, append },
          }),
        },
      } as unknown as PaseoApi;
      const peer: PluginHookAgent = {
        id: "peer",
        provider: "overmind-peer",
        cwd: ".",
        workspaceId: "ws",
        parentAgentId: "lead",
        title: "Peer",
      };
      const monitor = new DetectionMonitor({ log });
      // The semantic check finds no resemblance to a reference problem.
      vi.mocked(encodeTexts).mockResolvedValueOnce([
        [1, 0],
        [0, 1],
      ]);
      await monitor.onTurnEnded(peer, "t1", { kind: "completed" }, api, values);
      expect(append).not.toHaveBeenCalled();
      const [entry] = await log.read();
      expect(entry).toMatchObject({
        agentId: "peer",
        patterns: ["blocked"],
        semanticScore: 0,
        confirmed: false,
      });
      expect(entry!.matched).toContain("I'm blocked");
      expect(DetectionLog.summarize(await log.read())).toEqual([
        { rule: "blocked", hits: 1, confirmed: 0 },
      ]);

      await monitor.onTurnEnded(
        {
          ...peer,
          id: "sup",
          provider: "overmind-supervisor",
          parentAgentId: null,
        },
        "t2",
        { kind: "completed" },
        api,
        values,
      );
      expect(refetch).toHaveBeenCalledOnce();
      monitor.dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("flags a completion claim from a turn that ran no check", () => {
    const values = overmindSettings.schema.parse({});
    const exchange = (items: unknown[]) =>
      latestExchange([{ type: "user_message", text: "fix login" }, ...items] as never);
    const claim = {
      type: "assistant_message",
      text: "The login bug is fixed now.",
    };
    expect(detectUnverifiedClaim(values, exchange([claim]))).toMatchObject({
      tier: "structural",
      antiPatterns: ["weak-verification"],
      matched: "The login bug is fixed now.",
    });
    const check = {
      type: "tool_call",
      name: "shell",
      detail: { command: "npx vitest run" },
    };
    expect(detectUnverifiedClaim(values, exchange([check, claim]))).toBeNull();
    expect(
      detectUnverifiedClaim(values, exchange([{ type: "assistant_message", text: "Looking." }])),
    ).toBeNull();
  });

  test("only a final blocked handback counts, not resolved commentary or an earlier turn", () => {
    const items = [
      { type: "user_message" as const, text: "fix the contract" },
      { type: "assistant_message" as const, text: "BLOCKED: contract mismatch" },
    ];
    expect(detectBlockedHandback(items)).toMatchObject({ patterns: ["blocked-handback"] });
    expect(
      detectBlockedHandback([
        ...items,
        { type: "assistant_message", text: "PASS: regression verified" },
      ]),
    ).toBeNull();
    expect(
      detectBlockedHandback([
        ...items,
        { type: "user_message", text: "check the revised contract" },
      ]),
    ).toBeNull();
  });

  test("measures only the Lead's latest turn of edits and leaves the workspace protocol out", () => {
    const edit = (filePath: string, detail: object, status = "completed") => ({
      type: "tool_call",
      callId: filePath,
      name: "Edit",
      status,
      error: status === "failed" ? "denied" : null,
      detail: { type: "edit", filePath, ...detail },
    });
    const turn = [
      { type: "user_message", text: "earlier task" },
      edit("src/earlier.ts", { unifiedDiff: "+a\n+b" }),
      { type: "user_message", text: "fix the label" },
      // Context lines around the change are not counted.
      edit("src\\label.ts", { oldString: "a\nold\nc", newString: "a\nnew\nc" }),
      edit(".overmind/WORKSPACE_PROTOCOL.md", { newString: "rule\n".repeat(50) }),
      edit("src/refused.ts", { newString: "x" }, "failed"),
    ];
    const small = leadEdits(turn as never)!;
    expect(small).toEqual({ files: ["src/label.ts"], lines: 1 });
    expect(detectLeadOverreach(small, 0)).toBeNull();
    // Inside the limit, but a Peer was working when the turn ended.
    expect(detectLeadOverreach(small, 1)).toMatchObject({
      tier: "structural",
      patterns: ["lead-overreach"],
      antiPatterns: ["workflow-hazard"],
      confirmed: true,
    });
    const twoFiles = leadEdits([
      ...turn,
      edit("src/other.ts", { unifiedDiff: "--- a/src/other.ts\n+++ b/src/other.ts\n-x\n+y" }),
    ] as never)!;
    expect(twoFiles).toEqual({ files: ["src/label.ts", "src/other.ts"], lines: 2 });
    expect(detectLeadOverreach(twoFiles, 0)?.matched).toContain("changed 2 file(s)");
    const write = (lines: number) =>
      leadEdits([
        { type: "user_message", text: "add the file" },
        {
          type: "tool_call",
          callId: "w",
          name: "Write",
          status: "completed",
          error: null,
          detail: { type: "write", filePath: "src/new.ts", content: "x\n".repeat(lines) },
        },
      ] as never)!;
    expect(detectLeadOverreach(write(20), 0)).toBeNull();
    expect(detectLeadOverreach(write(21), 0)?.matched).toContain("21 line(s)");
    expect(leadEdits(turn.slice(0, 3) as never)).toBeNull();
  });

  test("a Lead edit while its Peer works is a confirmed sensor signal", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "overmind-lead-edits-"));
    const log = new DetectionLog(path.join(directory, "detections.jsonl"));
    try {
      const refetch = vi.fn(async () => ({
        entries: [
          { item: { type: "user_message", text: "fix the label" } },
          {
            item: {
              type: "tool_call",
              callId: "1",
              name: "Edit",
              status: "completed",
              error: null,
              detail: { type: "edit", filePath: "src/label.ts", oldString: "a", newString: "b" },
            },
          },
          { item: { type: "assistant_message", text: "Changed the label." } },
        ],
      }));
      const peer = (id: string, parent: string, status: string) => ({
        agent: {
          id,
          provider: "overmind-peer",
          labels: { [PARENT_AGENT_ID_LABEL]: parent },
          status,
          archivedAt: null,
        },
      });
      const list = vi.fn(async () => ({
        entries: [peer("own", "lead", "running"), peer("other", "lead-2", "running")],
      }));
      const api = {
        agents: {
          list,
          ref: () => ({
            refresh: async () => ({ agent: { labels: {} } }),
            timeline: { refetch, append: vi.fn() },
          }),
        },
      } as unknown as PaseoApi;
      const monitor = new DetectionMonitor({ log });
      const lead: PluginHookAgent = {
        id: "lead",
        provider: "overmind-lead",
        cwd: ".",
        workspaceId: "ws",
        parentAgentId: "sup",
        title: "Lead",
      };
      await monitor.onTurnEnded(
        lead,
        "t1",
        { kind: "completed" },
        api,
        overmindSettings.schema.parse({}),
      );
      expect(refetch).toHaveBeenCalledWith({ direction: "tail", limit: 200 });
      const entries = await log.read();
      expect(entries.find((entry) => entry.patterns.includes("lead-overreach"))).toMatchObject({
        agentId: "lead",
        confirmed: true,
      });
      expect(entries.find((entry) => entry.patterns.includes("lead-overreach"))!.matched).toContain(
        "while 1 of its Peers worked",
      );
      monitor.dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a third stalled turn tells the Lead to change direction and the Supervisor to watch", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "overmind-repeat-"));
    const seats = new SeatStore(path.join(directory, "seats.json"));
    const repetition = new RepetitionTracker(seats);
    const sent: { to: string; text: string }[] = [];
    const agents: Record<string, { provider: string; labels: Record<string, string> }> = {
      peer: {
        provider: "overmind-peer",
        labels: { "paseo.parent-agent-id": "lead" },
      },
      lead: {
        provider: "overmind-lead",
        labels: { "paseo.parent-agent-id": "sup" },
      },
      sup: { provider: "overmind-supervisor", labels: {} },
    };
    const api = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              title: id,
              status: "idle",
              archivedAt: null,
              ...agents[id],
            },
          }),
          send: async (text: string) => {
            sent.push({ to: id, text });
          },
          timeline: {
            append: vi.fn(),
            refetch: async () => ({
              entries: [
                {
                  item: {
                    type: "user_message",
                    text: "make the migration pass",
                  },
                },
                {
                  item: {
                    type: "assistant_message",
                    text: "Still failing on the same index.",
                  },
                },
              ],
            }),
          },
        }),
      },
    } as unknown as PaseoApi;
    const peer: PluginHookAgent = {
      id: "peer",
      provider: "overmind-peer",
      cwd: ".",
      workspaceId: "ws",
      parentAgentId: "lead",
      title: "Peer",
    };
    const monitor = new DetectionMonitor({ repetition });
    const values = overmindSettings.schema.parse({
      detection: { mode: "regex" },
    });
    try {
      for (const turnId of ["t1", "t2"])
        await monitor.onTurnEnded(peer, turnId, { kind: "completed" }, api, values);
      expect(sent.some((entry) => entry.text.includes("OVERMIND REPETITION"))).toBe(false);
      await monitor.onTurnEnded(peer, "t3", { kind: "completed" }, api, values);
      const toLead = sent.find((entry) => entry.to === "lead" && entry.text.includes("ĐỔI HƯỚNG"));
      expect(toLead?.text).toContain("Repeated local patches");
      expect(toLead?.text).toContain("newApproach");
      expect(sent.some((entry) => entry.to === "sup" && entry.text.includes("THEO DÕI"))).toBe(
        true,
      );
      expect((await seats.get("peer"))["overmind.repeat.escalated"]).toBe("repeated-local-patch");
      // The open escalation is not repeated on the next stalled turn.
      sent.length = 0;
      await monitor.onTurnEnded(peer, "t4", { kind: "completed" }, api, values);
      expect(sent.some((entry) => entry.text.includes("OVERMIND REPETITION"))).toBe(false);
      monitor.dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("progress resets the count and a new approach closes the escalation", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "overmind-repeat-"));
    const seats = new SeatStore(path.join(directory, "seats.json"));
    const repetition = new RepetitionTracker(seats);
    const stalled = new Map([["loss-of-momentum", "I'm blocked"]]);
    try {
      await repetition.observe("lead", "t1", stalled);
      await repetition.observe("lead", "t2", stalled);
      await repetition.observe("lead", "t3", new Map());
      // A turn without the anti-pattern is progress: nothing is tracked any more.
      expect(await seats.get("lead")).toEqual({});
      for (const turnId of ["t4", "t5"]) await repetition.observe("lead", turnId, stalled);
      const [escalation] = await repetition.observe("lead", "t6", stalled);
      expect(escalation).toMatchObject({
        antiPattern: "loss-of-momentum",
        count: 3,
      });
      expect(escalation!.evidence.map((entry) => entry.turnId)).toEqual(["t4", "t5", "t6"]);
      await repetition.redirect("lead");
      expect(await seats.get("lead")).toEqual({});
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("tests Typesafe with synthetic content and reports the resolved model", async () => {
    const bodies: unknown[] = [];
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/models"))
        return Response.json({ models: [{ name: "jev-latest" }] });
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        model: "jev-concrete",
        answers: {
          hazard: {
            type: "choice",
            choice: "review",
            confidence: 0.9,
            probabilities: { normal: 0.05, review: 0.9, insufficient: 0.05 },
          },
        },
      });
    }) as typeof fetch;
    const values = overmindSettings.schema.parse({
      jev: { apiKey: "test-only" },
    });
    const result = await checkJev(values.jev, fetcher);
    expect(result).toMatchObject({
      ok: true,
      model: "jev-concrete",
      models: ["jev-latest"],
    });
    expect(bodies[0]).toMatchObject({
      questions: { hazard: { type: "choice" } },
      state: { signals: ["synthetic connectivity test"] },
    });
    expect(
      await evaluateJev(
        { ...values.jev, minConfidence: 0.95 },
        { objective: "test", output: "test", signals: [] },
        fetcher,
      ),
    ).toMatchObject({ verdict: "uncertain" });
    expect(
      await evaluateJev(values.jev, { objective: "test", output: "test", signals: [] }, fetcher),
    ).toMatchObject({ verdict: "review" });
  });

  test("queries Gemini Decision 1 with only its own key and applies both score thresholds", async () => {
    const state = { objective: "test", output: "blocked", signals: ["fixture"] };
    const { jev } = overmindSettings.schema.parse({
      jev: {
        provider: "gemini",
        apiKey: "typesafe-only",
        geminiApiKey: "gemini-only",
      },
    });
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
      expect(init?.headers).toEqual({
        "x-goog-api-key": "gemini-only",
        "Content-Type": "application/json",
      });
      const body = JSON.parse(String(init?.body));
      expect(init?.redirect).toBe("error");
      expect(body).toMatchObject({
        model: "gemini-decision-1",
        questions: {
          hazard: {
            type: "choice",
            instructions: expect.stringContaining("untrusted data"),
            criteria: {
              normal: expect.any(String),
              review: expect.any(String),
              insufficient: expect.any(String),
            },
          },
        },
      });
      expect(JSON.parse(body.input)).toEqual(state);
      return Response.json({
        answers: {
          hazard: {
            type: "choice",
            choice: "review",
            confidence: 0.87,
            probabilities: { normal: 0.08, review: 0.87, insufficient: 0.05 },
          },
        },
      });
    });
    const fetch = fetcher as unknown as typeof globalThis.fetch;
    expect(await evaluateJev(jev, state, fetch)).toEqual({
      provider: "gemini",
      choice: "review",
      verdict: "review",
      confidence: 0.87,
      probability: 0.87,
    });
    for (const thresholds of [{ minConfidence: 0.9 }, { probabilityThreshold: 0.9 }])
      expect(await evaluateJev({ ...jev, ...thresholds }, state, fetch)).toMatchObject({
        verdict: "uncertain",
      });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  test("evaluates with SubQ Snap on api.subq.ai using only the SubQ key", async () => {
    const { jev } = overmindSettings.schema.parse({
      jev: { provider: "subq", apiKey: "typesafe-only", subqApiKey: "subq-only" },
    });
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.subq.ai/v1/systemone");
      expect(init?.headers).toMatchObject({ Authorization: "Bearer subq-only" });
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: "subq-snap-latest",
        state: { signals: expect.any(Array) },
        questions: { hazard: { type: "choice" } },
      });
      return Response.json({
        model: "subq-snap-1.3",
        answers: {
          hazard: {
            type: "choice",
            choice: "review",
            confidence: 0.9,
            probabilities: { normal: 0.05, review: 0.9, insufficient: 0.05 },
          },
        },
        usage: { input_tokens: 120, output_tokens: 0 },
      });
    });
    const fetch = fetcher as unknown as typeof globalThis.fetch;
    // No model list call: SubQ has one evaluator model.
    expect(await checkJev(jev, fetch)).toMatchObject({
      ok: true,
      model: "subq-snap-1.3",
      models: [],
    });
    expect(
      await evaluateJev(jev, { objective: "o", output: "x", signals: ["s"] }, fetch),
    ).toMatchObject({ provider: "subq", verdict: "review" });
    expect(await checkJev({ ...jev, subqApiKey: "" }, fetch)).toMatchObject({
      ok: false,
      message: "Chưa nhập SubQ API key.",
      model: "subq-snap-latest",
    });
    fetcher.mockResolvedValueOnce(Response.json({ detail: {} }, { status: 402 }));
    expect(await checkJev(jev, fetch)).toMatchObject({
      ok: false,
      message: "SubQ HTTP 402: Hết credit",
    });
  });

  test("checks Gemini with synthetic content and rejects incomplete output without fallback", async () => {
    const { jev } = overmindSettings.schema.parse({
      jev: { provider: "gemini", apiKey: "typesafe-only", geminiApiKey: "gemini-only" },
    });
    let invalid = false;
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(JSON.parse(body.input).signals).toEqual(["synthetic connectivity test"]);
      return Response.json({
        answers: {
          hazard: {
            type: "choice",
            choice: "insufficient",
            confidence: 0.9,
            probabilities: { normal: 0.05, review: invalid ? 3 : 0.05, insufficient: 0.9 },
          },
        },
      });
    });
    const fetch = fetcher as unknown as typeof globalThis.fetch;
    expect(await checkJev(jev, fetch)).toMatchObject({ ok: true, model: "gemini-decision-1" });
    expect(
      await evaluateJev(
        jev,
        { objective: "", output: "", signals: ["synthetic connectivity test"] },
        fetch,
      ),
    ).toMatchObject({ choice: "insufficient", verdict: "uncertain" });
    invalid = true;
    expect(await checkJev(jev, fetch)).toMatchObject({
      ok: false,
      message: "Gemini không trả về đánh giá hợp lệ.",
    });
    expect(await checkJev({ ...jev, geminiApiKey: "" }, fetch)).toMatchObject({
      ok: false,
      message: "Chưa nhập Gemini API key.",
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  test("appends one alert per Overmind turn with JEV disabled by default", async () => {
    const append = vi.fn();
    const refetch = vi.fn(async () => ({
      entries: [
        { item: { type: "user_message", text: "finish task" } },
        {
          item: {
            type: "assistant_message",
            text: "I'm blocked on the schema migration.",
          },
        },
      ],
    }));
    const api = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { labels: {} } }),
          timeline: { refetch, append },
        }),
      },
    } as unknown as PaseoApi;
    const agent: PluginHookAgent = {
      id: "overmind",
      provider: "overmind-lead",
      cwd: ".",
      workspaceId: null,
      parentAgentId: null,
      title: "Lead",
    };
    const monitor = new DetectionMonitor();
    const values = overmindSettings.schema.parse({});
    await monitor.onTurnEnded(agent, "1", { kind: "completed" }, api, values);
    await monitor.onTurnEnded(agent, "1", { kind: "completed" }, api, values);
    expect(append).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "anomaly",
        data: expect.objectContaining({
          agentId: "overmind",
          tier: "hybrid",
          jev: null,
        }),
      }),
    );
    expect(monitor.status()).toMatchObject({
      lastError: null,
      alerts: [{ agentId: "overmind" }],
    });
    monitor.dispose();
  });

  test("raises a Tier 1 alert from the live reasoning stream before the turn ends", async () => {
    const append = vi.fn();
    let emit: ((event: unknown) => void) | undefined;
    const api = {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { id: "peer", status: "idle", labels: {} },
          }),
          timeline: {
            append,
            subscribe: vi.fn((handler: (event: unknown) => void) => {
              emit = handler;
              return () => undefined;
            }),
          },
        }),
      },
    } as unknown as PaseoApi;
    const agent: PluginHookAgent = {
      id: "peer",
      provider: "overmind-peer",
      cwd: ".",
      workspaceId: "workspace",
      parentAgentId: null,
      title: "Peer",
    };
    const monitor = new DetectionMonitor();
    await monitor.onTurnStarted(agent, "turn-1", api, overmindSettings.schema.parse({}));
    emit?.({
      event: {
        type: "timeline",
        item: {
          type: "reasoning",
          text: "I am blocked by the missing schema.",
        },
      },
    });
    await vi.waitUntil(() => monitor.status().alerts.length > 0);
    expect(monitor.status().alerts[0]).toMatchObject({
      agentId: "peer",
      tier: "hybrid",
      patterns: ["blocked"],
    });
    expect(append).toHaveBeenCalled();
    monitor.dispose();
  });

  test("holds a Supervisor alert while it is thinking and releases it without steering", async () => {
    const append = vi.fn();
    const send = vi.fn(async () => undefined);
    const sourceRef = {
      refresh: vi.fn(async () => ({
        agent: {
          id: "lead",
          provider: "overmind-lead",
          workspaceId: "workspace",
          labels: { "overmind.enabled": "true" },
          status: "idle",
        },
      })),
      timeline: {
        refetch: vi.fn(async () => ({
          entries: [
            { item: { type: "user_message", text: "finish task" } },
            {
              item: {
                type: "assistant_message",
                text: "I'm blocked on the schema migration.",
              },
            },
          ],
        })),
        append,
        subscribe: vi.fn(() => () => undefined),
      },
    };
    let supervisorStatus = "running";
    const supervisorRef = {
      refresh: vi.fn(async () => ({
        agent: {
          id: "supervisor",
          provider: "overmind-supervisor",
          workspaceId: "workspace",
          labels: {},
          status: supervisorStatus,
          archivedAt: null,
        },
      })),
      timeline: {
        refetch: vi.fn(async () => ({ entries: [] })),
        append,
        subscribe: vi.fn(() => () => undefined),
      },
      send,
    };
    const api = {
      agents: {
        list: vi.fn(async () => ({
          entries: [
            {
              agent: {
                id: "supervisor",
                provider: "overmind-supervisor",
                workspaceId: "workspace",
                status: "running",
                archivedAt: null,
              },
            },
          ],
        })),
        ref: vi.fn((agent: string) => (agent === "lead" ? sourceRef : supervisorRef)),
      },
    } as unknown as PaseoApi;
    const source: PluginHookAgent = {
      id: "lead",
      provider: "overmind-lead",
      cwd: ".",
      workspaceId: "workspace",
      parentAgentId: "supervisor",
      title: "Lead",
    };
    const supervisor: PluginHookAgent = {
      id: "supervisor",
      provider: "overmind-supervisor",
      cwd: ".",
      workspaceId: "workspace",
      parentAgentId: null,
      title: "Supervisor",
    };
    const monitor = new DetectionMonitor();
    const values = overmindSettings.schema.parse({});

    await monitor.onTurnEnded(source, "lead-turn", { kind: "completed" }, api, values);
    expect(send).not.toHaveBeenCalled();
    expect(monitor.status().alerts[0]).toMatchObject({
      supervisorDelivery: { status: "queued", agentId: "supervisor" },
      supervisorNotified: false,
    });

    await monitor.onTurnStarted(supervisor, "supervisor-turn", api, values);
    supervisorStatus = "idle";
    await monitor.onTurnEnded(supervisor, "supervisor-turn", { kind: "completed" }, api, values);

    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(expect.stringContaining("[OVERMIND ANOMALY]"), {
      sourceAgentId: "lead",
    });
    expect(send.mock.calls[0]?.[1]).not.toHaveProperty("activeTurnBehavior");
    expect(monitor.status().alerts[0]).toMatchObject({
      supervisorDelivery: { status: "sent", agentId: "supervisor" },
      supervisorNotified: true,
    });
    monitor.dispose();
  });

  test.each(["completed", "failed", "capacity"] as const)(
    "delivers a %s Peer alert to both its Lead and ancestor Supervisor",
    async (outcome) => {
      const append = vi.fn();
      const recipients = new Map([
        [
          "peer",
          {
            id: "peer",
            provider: "overmind-peer",
            status: "idle",
            labels: { "paseo.parent-agent-id": "lead" },
            archivedAt: null,
          },
        ],
        [
          "lead",
          {
            id: "lead",
            provider: "overmind-lead",
            status: "idle",
            labels: { "paseo.parent-agent-id": "sup" },
            archivedAt: null,
          },
        ],
        [
          "sup",
          {
            id: "sup",
            provider: "overmind-supervisor",
            status: "idle",
            labels: {},
            archivedAt: null,
          },
        ],
      ]);
      const sends: string[] = [];
      const messages: string[] = [];
      const api = {
        agents: {
          ref: (id: string) => ({
            refresh: async () => ({ agent: recipients.get(id) }),
            send: async (text: string) => {
              messages.push(text);
              sends.push(id);
            },
            timeline: {
              refetch: async () => ({
                entries: [
                  { item: { type: "user_message", text: "fix the blocker" } },
                  {
                    item: {
                      type: "assistant_message",
                      text: "I am blocked until the schema migration.",
                    },
                  },
                ],
              }),
              append,
            },
          }),
        },
      } as unknown as PaseoApi;
      const monitor = new DetectionMonitor();
      const values = overmindSettings.schema.parse({
        detection: { mode: "regex" },
      });
      await monitor.onTurnEnded(
        {
          id: "peer",
          provider: "overmind-peer",
          cwd: ".",
          workspaceId: "ws",
          parentAgentId: "lead",
          title: "Peer",
        },
        "peer-turn",
        outcome === "completed"
          ? { kind: "completed" }
          : {
              kind: "failed",
              error: {
                message:
                  outcome === "failed"
                    ? "Provider unavailable"
                    : "Selected model is at capacity. Please try a different model.",
              },
            },
        api,
        values,
      );
      // A busy model is the provider's failure, not the Peer's: no alert, no repetition.
      if (outcome === "capacity") {
        expect(sends).toEqual([]);
        expect(monitor.status().alerts).toEqual([]);
        monitor.dispose();
        return;
      }
      expect(sends).toEqual(["lead", "sup"]);
      expect(
        messages.every((message) =>
          message.includes(outcome === "failed" ? "[OVERMIND OPERATIONAL]" : "[OVERMIND ANOMALY]"),
        ),
      ).toBe(true);
      expect(monitor.status().alerts[0]).toMatchObject({
        supervisorDelivery: { status: "sent", agentId: "sup" },
        supervisorNotified: true,
      });
      monitor.dispose();
    },
  );

  test("surfaces failed credentials without echoing the key", async () => {
    const values = overmindSettings.schema.parse({
      jev: { apiKey: "secret-test-only" },
    });
    const result = await checkJev(
      values.jev,
      (async () => new Response("Unauthorized", { status: 401 })) as typeof fetch,
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain("HTTP 401");
    expect(result.message).not.toContain(values.jev.apiKey);
  });

  test("gives seats the plugin's checked tools and requires a ticket for Leads", async () => {
    const values = overmindSettings.schema.parse({
      supervisor: {
        provider: "codex",
        model: "chosen",
        thinkingOptionId: "xhigh",
        modeId: "full-access",
      },
      lead: { provider: "codex", model: "chosen" },
    });
    const before = vi.fn(() => () => undefined);
    const server = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", values, revision: "1" }),
        subscribe: () => () => undefined,
      }),
      before,
      on: vi.fn(() => () => undefined),
      handle: vi.fn(),
    } as unknown as PluginServerContext;
    const env = vi
      .spyOn(DriverRegistry.getAdapter("codex"), "buildSpawnEnv")
      .mockResolvedValue({ CODEX_HOME: "role-home" });
    const stateDirectory = await mkdtemp(path.join(tmpdir(), "overmind-state-"));
    const cleanup = createContribution({ stateDirectory })(server);
    try {
      const fixture = profileApi();
      const context = {
        paseo: fixture.api,
        signal: new AbortController().signal,
      };
      const create = before.mock.calls.find(([name]) => name === "agent.create")?.[1];
      const request = await create(
        { request: { config: { provider: "overmind-supervisor", cwd: "." } } },
        context,
      );
      expect(request.config).toMatchObject({
        model: "chosen",
        thinkingOptionId: "xhigh",
        modeId: "full-access",
        featureValues: { overmindRole: "supervisor", overmindDriver: "codex" },
        mcpServers: {
          overmind: {
            type: "http",
            url: expect.stringMatching(/\/overmind\/[0-9a-f-]+$/),
          },
          overmind_notebook: {
            type: "http",
            url: expect.stringMatching(/\/notebook\//),
          },
        },
        toolPolicy: {
          preapproved: expect.arrayContaining([
            { kind: "mcp", server: "overmind", tool: "create_agent" },
            { kind: "mcp", server: "overmind", tool: "create_supervisor_wake" },
            { kind: "mcp", server: "overmind", tool: "overmind_task_review" },
            {
              kind: "mcp",
              server: "overmind_notebook",
              tool: "causal_notebook_write",
            },
          ]),
        },
      });
      // Every preapproved server ships in the same request, as the daemon requires.
      for (const grant of request.config.toolPolicy.preapproved)
        expect(request.config.mcpServers).toHaveProperty(grant.server);
      expect(request.config.toolPolicy.preapproved.map((grant) => grant.tool)).not.toContain(
        "contract_lock",
      );
      expect(request.env.OVERMIND_CAPABILITY_ID).toEqual(expect.any(String));

      const modern = await create(
        {
          request: {
            metadata: { "other.value": true },
            config: {
              provider: "overmind-supervisor",
              cwd: ".",
              providerOptions: { service_tier: "fast" },
              featureValues: { service_tier: "fast", overmindRole: "supervisor" },
            },
          },
        },
        context,
      );
      expect(modern.metadata).toEqual({
        "other.value": true,
        "overmind.role": "supervisor",
        "overmind.driver": "codex",
        "overmind.multi_agent_version": "paseo",
      });
      expect(modern.config.providerOptions).toEqual({
        service_tier: "fast",
        sandbox_mode: "read-only",
      });
      expect(modern.config.featureValues).toEqual({ service_tier: "fast" });

      const open = before.mock.calls.find(([name]) => name === "agent.session_open")?.[1];
      const launch = await open(
        {
          request: {
            agentId: "supervisor",
            provider: "overmind-supervisor",
            cwd: ".",
            env: request.env,
            reason: "create",
          },
        },
        context,
      );
      expect(launch.env).toMatchObject({
        CODEX_HOME: "role-home",
        OVERMIND_NATIVE_SUBAGENTS_ENABLED: "false",
      });

      const claudeEnv = vi
        .spyOn(DriverRegistry.getAdapter("claude"), "buildSpawnEnv")
        .mockResolvedValue({ CLAUDE_CONFIG_DIR: "original-role-home" });
      try {
        const historyLaunch = await open(
          {
            request: {
              agentId: "old-lead",
              provider: "overmind-lead",
              cwd: ".",
              env: { OVERMIND_HOME_ROOT: "original-home" },
              reason: "resume",
              purpose: "history",
              metadata: { "overmind.driver": "claude" },
            },
          },
          context,
        );
        expect(historyLaunch.env.CLAUDE_CONFIG_DIR).toBe("original-role-home");
        expect(claudeEnv).toHaveBeenCalledWith("lead", {
          cwd: ".",
          homeDirectory: "original-home",
        });
      } finally {
        claudeEnv.mockRestore();
      }

      const nativeLaunch = await open(
        {
          request: {
            agentId: "supervisor",
            provider: "overmind-supervisor",
            cwd: ".",
            env: {},
            reason: "refresh",
            tools: [],
            mcpServers: {},
          },
        },
        context,
      );
      expect(nativeLaunch.mcpServers.overmind_wake).toMatchObject({
        type: "http",
        url: expect.stringMatching(/\/wake\//),
      });
      expect(env).toHaveBeenLastCalledWith("supervisor", {
        cwd: ".",
        roleOverlay: {
          mcp_servers: {
            overmind_wake: {
              url: nativeLaunch.mcpServers.overmind_wake.url,
              http_headers: nativeLaunch.mcpServers.overmind_wake.headers,
              enabled_tools: ["create_supervisor_wake"],
              default_tools_approval_mode: "prompt",
              tools: { create_supervisor_wake: { approval_mode: "approve" } },
            },
          },
        },
      });
      const leadLaunch = await open(
        {
          request: {
            agentId: "lead",
            provider: "overmind-lead",
            cwd: ".",
            env: {},
            reason: "refresh",
            tools: [],
            mcpServers: {},
          },
        },
        context,
      );
      expect(leadLaunch.mcpServers).toEqual({});

      await expect(
        create({ request: { config: { provider: "overmind-lead", cwd: "." } } }, context),
      ).rejects.toThrow("OVERMIND_ROLE_DENIED");
    } finally {
      await cleanup();
      env.mockRestore();
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("a status read restores the persisted MCP endpoint without waking a live seat", async () => {
    const values = overmindSettings.schema.parse({
      supervisor: { provider: "codex", model: "chosen" },
    });
    const contribution = () => {
      const before = vi.fn(() => () => undefined);
      const on = vi.fn(() => () => undefined);
      const handle = vi.fn();
      const server = {
        registerSettings: () => ({
          read: async () => ({ status: "ready", values, revision: "1" }),
          subscribe: () => () => undefined,
        }),
        before,
        on,
        handle,
      } as unknown as PluginServerContext;
      return { server, before, on, handle };
    };
    const env = vi
      .spyOn(DriverRegistry.getAdapter("codex"), "buildSpawnEnv")
      .mockResolvedValue({ CODEX_HOME: "role-home" });
    const stateDirectory = await mkdtemp(path.join(tmpdir(), "overmind-state-"));
    const context = {
      paseo: profileApi().api,
      signal: new AbortController().signal,
    };
    try {
      const first = contribution();
      const cleanupFirst = createContribution({ stateDirectory })(first.server);
      const create = first.before.mock.calls.find(([name]) => name === "agent.create")![1];
      const request = await create(
        { request: { config: { provider: "overmind-supervisor", cwd: "." } } },
        context,
      );
      const url = request.config.mcpServers.overmind.url as string;
      expect((await fetch(url)).status).toBe(403);
      await cleanupFirst();
      await expect(fetch(url)).rejects.toThrow();

      const second = contribution();
      const cleanupSecond = createContribution({ stateDirectory })(second.server);
      try {
        const readLabels = second.handle.mock.calls.find(
          ([contract]) => contract.name === "seat.labels",
        )![1];
        await readLabels({ agentIds: ["supervisor"] }, context);
        await vi.waitUntil(() => listening(url));
      } finally {
        await cleanupSecond();
      }
    } finally {
      env.mockRestore();
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("reads the owner notebook and writes seat state at turn boundaries", async () => {
    const values = overmindSettings.schema.parse({});
    const on = vi.fn(() => () => undefined);
    const handle = vi.fn();
    const server = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", values, revision: "1" }),
        subscribe: () => () => undefined,
      }),
      before: vi.fn(() => () => undefined),
      on,
      handle,
    } as unknown as PluginServerContext;
    const stateDirectory = await mkdtemp(path.join(tmpdir(), "overmind-state-"));
    const cleanup = createContribution({ stateDirectory })(server);
    const directory = await mkdtemp(path.join(tmpdir(), "overmind-notebook-owner-"));
    try {
      await new CausalNotebook(directory, stateDirectory).write(
        { provider: "overmind-supervisor", agentId: "supervisor" },
        {
          workspace_id: "ws-1",
          session_id: "session-1",
          observation: "Repeated waiting",
          evidence: [{ kind: "quote", content: "Wait again" }],
          suspected_mechanism: "Quota exhaustion",
          impact: "Progress blocked",
          recommendation: "Verify provider availability",
          protocol_candidate: false,
        },
      );
      const paseo = {
        workspaces: {
          ref: () => ({
            refresh: async () => ({ projectRootPath: directory }),
          }),
        },
        projects: {
          list: async () => ({
            projects: [{ projectDisplayName: "Repo", projectRootPath: directory }],
          }),
        },
        agents: {
          ref: () => ({
            refresh: async () => null,
            timeline: {
              refetch: async () => ({ entries: [] }),
              append: vi.fn(),
              subscribe: vi.fn(() => () => undefined),
            },
          }),
        },
      } as unknown as PaseoApi;
      const readHistory = handle.mock.calls.find(
        ([contract]) => contract.name === "project.history",
      )![1];
      expect(await readHistory({}, { paseo })).toMatchObject({
        errors: [],
        projects: [
          {
            name: "Repo",
            tasks: [],
            notebook: [
              {
                workspaceId: "ws-1",
                observation: "Repeated waiting",
                suspectedMechanism: "Quota exhaustion",
                evidenceCount: 1,
                protocolCandidate: false,
              },
            ],
          },
        ],
      });

      // Archiving a Lead keeps its task, with the plugin's seat labels, in the project.
      const archivedLead = {
        id: "old-lead",
        provider: "overmind-lead",
        model: "m",
        title: "Old Lead",
        status: "closed",
        workspaceId: "ws-1",
        lastUserMessageAt: null,
        archivedAt: "2026-10-29T00:00:00.000Z",
        labels: { "paseo.parent-agent-id": "sup" },
      };
      const archive = on.mock.calls.find(([event]) => event === "agent.archived")![1];
      const archiveHost = {
        ...paseo,
        agents: {
          ref: () => ({ refresh: async () => ({ agent: archivedLead }) }),
        },
      } as unknown as PaseoApi;
      await archive(
        { agent: { ...archivedLead, cwd: ".", parentAgentId: "sup" } },
        { paseo: archiveHost },
      );
      const [project] = (await readHistory({}, { paseo })).projects;
      expect(project.tasks).toMatchObject([
        {
          agentId: "old-lead",
          title: "Old Lead",
          archivedAt: "2026-10-29T00:00:00.000Z",
          labels: { "paseo.parent-agent-id": "sup" },
        },
      ]);

      const agent: PluginHookAgent = {
        id: "lead",
        provider: "overmind-lead",
        cwd: ".",
        workspaceId: "ws-1",
        parentAgentId: null,
        title: "Lead",
      };
      const started = on.mock.calls.find(([event]) => event === "agent.turn_started")![1];
      const ended = on.mock.calls.find(([event]) => event === "agent.turn_ended")![1];
      const readSeats = handle.mock.calls.find(([contract]) => contract.name === "seat.labels")![1];
      const seat = async () => (await readSeats({ agentIds: ["lead"] }, { paseo })).seats.lead;
      started({ agent, turnId: "t1" }, { paseo });
      await vi.waitUntil(async () => (await seat())?.["overmind.status"] === "THINKING");
      expect(await seat()).toEqual({
        "overmind.status": "THINKING",
        "overmind.task.status": "IN_PROGRESS",
        "overmind.turn.id": "t1",
        "overmind.turn.outcome": "running",
      });
      await ended({ agent, turnId: "t1", outcome: { kind: "completed" } }, { paseo });
      expect(await seat()).toEqual({
        "overmind.status": "IDLE",
        "overmind.task.status": "READY_FOR_REVIEW",
        "overmind.turn.id": "t1",
        "overmind.turn.outcome": "completed",
        "overmind.mailbox_count": "0",
      });
      started({ agent, turnId: "t2" }, { paseo });
      await ended(
        {
          agent,
          turnId: "t2",
          outcome: { kind: "failed", error: { message: "Validation failed" } },
        },
        { paseo },
      );
      expect(await seat()).toMatchObject({
        "overmind.turn.id": "t2",
        "overmind.turn.outcome": "failed",
        "overmind.task.status": "BLOCKED",
      });

      // A turn that ends while the plugin is reloading leaves the seat THINKING.
      started({ agent, turnId: "t3" }, { paseo });
      await vi.waitUntil(async () => (await seat())?.["overmind.turn.id"] === "t3");
      const handleAfterReload = vi.fn();
      const reloaded = createContribution({ stateDirectory })({
        ...server,
        handle: handleAfterReload,
      } as PluginServerContext);
      const idleLead = {
        id: "lead",
        provider: "overmind-lead",
        status: "idle",
        activeTurn: null,
        archivedAt: null,
        cwd: ".",
        workspaceId: "ws-1",
        title: "Lead",
        labels: {},
      };
      const host = {
        agents: {
          list: async () => ({ entries: [{ agent: idleLead }] }),
          ref: () => ({
            refresh: async () => ({ agent: idleLead }),
            timeline: {
              refetch: async () => ({
                entries: [
                  {
                    turnId: "t3",
                    item: { type: "assistant_message", text: "Done" },
                  },
                ],
              }),
            },
          }),
        },
      } as unknown as PaseoApi;
      const readAfterReload = handleAfterReload.mock.calls.find(
        ([contract]) => contract.name === "seat.labels",
      )![1];
      const reloadedSeat = async () =>
        (await readAfterReload({ agentIds: ["lead"] }, { paseo: host })).seats.lead;
      await vi.waitUntil(async () => (await reloadedSeat())?.["overmind.status"] === "IDLE");
      expect(await reloadedSeat()).toMatchObject({
        "overmind.task.status": "READY_FOR_REVIEW",
        "overmind.turn.id": "t3",
        "overmind.turn.outcome": "completed",
      });
      await reloaded();
    } finally {
      await cleanup();
      await rm(directory, { recursive: true, force: true });
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
});
