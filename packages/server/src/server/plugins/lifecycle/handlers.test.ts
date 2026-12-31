import { expect, test } from "vitest";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PluginHookHandlers, validateBeforeRequest, describeHookAgent } from "./index.js";

const paseo = createPaseoApi(
  new DaemonClient({ url: "ws://127.0.0.1:1/ws", clientId: "lifecycle-unit" }),
);

test("lifecycle captures prompt identity from live Dates and stored timestamps", () => {
  const at = "2026-10-26T04:00:00.000Z";
  const agent = { id: "agent", provider: "codex", cwd: "/project", labels: {} };
  expect(describeHookAgent({ ...agent, lastUserMessageAt: new Date(at) }).lastUserMessageAt).toBe(
    at,
  );
  expect(describeHookAgent({ ...agent, lastUserMessageAt: at }).lastUserMessageAt).toBe(at);
  expect(describeHookAgent({ ...agent, lastUserMessageAt: null }).lastUserMessageAt).toBeNull();
  expect(describeHookAgent(agent).lastUserMessageAt).toBeUndefined();
});

test("removing an old registration twice preserves a newer registration for the same hook", async () => {
  const hooks = new PluginHookHandlers(() => {});
  const remove = hooks.before("workspace.create", ({ request }) => {
    return { ...request, title: "old" };
  });
  remove();
  hooks.before("workspace.create", ({ request }) => {
    return { ...request, title: "new" };
  });
  remove();
  const output = await hooks.invoke(
    "operation",
    "before",
    "workspace.create",
    {
      source: { kind: "directory", path: "/project" },
    },
    paseo,
  );
  expect(output).toEqual({ source: { kind: "directory", path: "/project" }, title: "new" });
});

test("before hooks compose returned requests and preserve the original input", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.before("workspace.create", ({ request }) => {
    return { ...request, title: "first" };
  });
  hooks.before("workspace.create", () => {
    return;
  });
  hooks.before("workspace.create", ({ request }) => {
    return { ...request, title: request.title + ":second" };
  });
  const input = { source: { kind: "directory", path: "/project" } };
  expect(await hooks.invoke("operation", "before", "workspace.create", input, paseo)).toEqual({
    source: { kind: "directory", path: "/project" },
    title: "first:second",
  });
  expect(input).toEqual({ source: { kind: "directory", path: "/project" } });
});

test("teardown aborts an active callback and removes its registrations", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.before("workspace.create", async (_input, context) => {
    await new Promise<void>((_resolve, reject) => {
      context.signal.addEventListener(
        "abort",
        () => {
          reject(new Error("Hook aborted"));
        },
        { once: true },
      );
    });
  });
  const invocation = hooks.invoke(
    "operation",
    "before",
    "workspace.create",
    {
      source: { kind: "directory", path: "/project" },
    },
    paseo,
  );
  hooks.close();
  await expect(invocation).rejects.toThrow("Hook aborted");
  expect(hooks.catalog()).toEqual({ events: [], before: [] });
});

test("session-open hooks reject changes to session identity instead of silently ignoring them", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.before("agent.session_open", ({ request }) => {
    return { ...request, provider: "another-provider" };
  });
  await expect(
    hooks.invoke(
      "operation",
      "before",
      "agent.session_open",
      {
        agentId: "agent",
        workspaceId: "workspace",
        provider: "claude",
        cwd: "/project",
        reason: "resume",
        purpose: "interactive",
        env: {},
      },
      paseo,
    ),
  ).rejects.toThrow("agent.session_open hooks can only change env, launchArgs, or skillPolicy");
});

test("session-open hooks carry launch guardrails while preserving persisted feature values", async () => {
  const hooks = new PluginHookHandlers(() => {});
  const input = {
    agentId: "agent",
    workspaceId: "workspace",
    provider: "codex",
    cwd: "/project",
    reason: "resume",
    purpose: "interactive",
    env: { BASELINE: "preserved" },
    featureValues: { "overmind.role": "lead" },
  };
  hooks.before("agent.session_open", ({ request }) => ({
    ...request,
    env: { ...request.env, CODEX_HOME: "/home/.codex/roles/lead" },
    launchArgs: ["-c", "features.multi_agent_v2=false"],
    skillPolicy: { allowed: ["paseo-agent-list"], denied: ["native-subagents"] },
  }));

  expect(await hooks.invoke("operation", "before", "agent.session_open", input, paseo)).toEqual({
    ...input,
    env: { BASELINE: "preserved", CODEX_HOME: "/home/.codex/roles/lead" },
    launchArgs: ["-c", "features.multi_agent_v2=false"],
    skillPolicy: { allowed: ["paseo-agent-list"], denied: ["native-subagents"] },
  });
  expect(input.env).toEqual({ BASELINE: "preserved" });
  expect(input.featureValues).toEqual({ "overmind.role": "lead" });
});

test.each([
  { launchArgs: ["-c", false] },
  { skillPolicy: { allowed: ["paseo-agent-list"] } },
  { skillPolicy: { allowed: ["paseo-agent-list"], denied: [false] } },
  { skillPolicy: { allowed: [], denied: [], arbitrary: true } },
])("session-open validation rejects malformed launch guardrails: %j", (guardrails) => {
  expect(() =>
    validateBeforeRequest("agent.session_open", {
      agentId: "agent",
      workspaceId: "workspace",
      provider: "codex",
      cwd: "/project",
      reason: "create",
      purpose: "interactive",
      env: {},
      ...guardrails,
    }),
  ).toThrow();
});

test.each([{ featureValues: { "overmind.role": "peer" } }, { overmindOrchestration: false }])(
  "session-open hooks cannot overwrite host authority: %j",
  async (override) => {
    const hooks = new PluginHookHandlers(() => {});
    hooks.before("agent.session_open", ({ request }) => ({
      ...request,
      ...override,
    }));
    await expect(
      hooks.invoke(
        "operation",
        "before",
        "agent.session_open",
        {
          agentId: "agent",
          workspaceId: null,
          provider: "codex",
          cwd: "/project",
          reason: "resume",
          purpose: "interactive",
          env: {},
          featureValues: { "overmind.role": "lead" },
          overmindOrchestration: true,
        },
        paseo,
      ),
    ).rejects.toThrow("agent.session_open hooks can only change env, launchArgs, or skillPolicy");
  },
);

test("catalog hooks receive the active role and preserve provider options", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.before("provider.catalog", ({ request }) => {
    expect(request.role).toBe("lead");
    return {
      ...request,
      providerOptions: { ...request.providerOptions, multi_agent_version: "disabled" },
    };
  });
  const input = {
    provider: "codex",
    cwd: "/project",
    role: "lead",
    providerOptions: { model: "gpt-catalog" },
  };

  expect(await hooks.invoke("operation", "before", "provider.catalog", input, paseo)).toEqual({
    ...input,
    providerOptions: { model: "gpt-catalog", multi_agent_version: "disabled" },
  });
  expect(input.providerOptions).toEqual({ model: "gpt-catalog" });
});
