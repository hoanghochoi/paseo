import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestPaseoDaemon } from "../../../../server/src/server/test-utils/paseo-daemon.js";
import { createTestAgentClient } from "../../../../server/src/server/test-utils/fake-agent-client.js";
import { DaemonClient } from "../../../../server/src/server/test-utils/daemon-client.js";
import { overmindSettings } from "../../../../plugin-overmind/shared/settings.js";
import type { AgentLaunchContext } from "../../../../server/src/server/agent/agent-sdk-types.js";

const root = await mkdtemp(path.join(tmpdir(), "paseo-overmind-ui-"));
const roles = ["supervisor", "lead", "peer"] as const;
const launches = new Map<string, AgentLaunchContext>();
const daemon = await createTestPaseoDaemon({
  pluginsEnabled: true,
  corsAllowedOrigins: [`http://localhost:${process.env.E2E_METRO_PORT}`],
  agentClients: Object.fromEntries(
    roles.map((role) => [
      `overmind-${role}`,
      createTestAgentClient(`overmind-${role}`, {
        supportsNativePaseoTools: true,
        supportsMcpServers: true,
        onCreateLaunchContext: (context) => launches.set(context!.agentId!, context!),
      }),
    ]),
  ),
  providerOverrides: Object.fromEntries(
    roles.map((role) => [`overmind-${role}`, { extends: "claude", label: role, enabled: true }]),
  ),
});
const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.13.0" });
try {
  await client.connect();
  await client.installDirectoryPlugin(
    fileURLToPath(new URL("../../../../plugin-overmind", import.meta.url)),
  );
  const settings = (await client.invokePluginRpc(
    "paseo-plugin-overmind",
    "settings.control.read",
    {},
  )) as { revision: string };
  await client.invokePluginRpc("paseo-plugin-overmind", "settings.control.write", {
    revision: settings.revision,
    values: overmindSettings.schema.parse({
      ...Object.fromEntries(
        roles.map((role) => [role, { provider: "claude", model: "test-model" }]),
      ),
      detection: { mode: "off" },
    }),
  });
  const supervisor = await client.createAgent({
    provider: "overmind-supervisor",
    cwd: root,
    title: "Review candidate",
    env: { OVERMIND_HOME_ROOT: root },
  });
  await client.sendMessage(supervisor.id, "Review the architecture and report the artifact.");
  await client.waitForFinish(supervisor.id);
  let agentId = supervisor.id;
  if (process.argv.includes("--supervisor-review")) {
    const result = await launches.get(supervisor.id)!.paseoTools!.executeTool("create_agent", {
      provider: "overmind-lead/test-model",
      title: "Implementation handback",
      initialPrompt: "Review the architecture and report the artifact.",
      notifyOnFinish: false,
    });
    if (result.isError) throw new Error(JSON.stringify(result));
    agentId = (result.structuredContent as { agentId: string }).agentId;
    await client.waitForFinish(agentId);
  }
  process.send?.({
    port: daemon.port,
    serverId: daemon.daemon.getServerId(),
    agentId,
    supervisorId: supervisor.id,
  });
  await new Promise<void>((resolve) => {
    process.on("message", (message) => {
      if (message === "close") {
        resolve();
        return;
      }
      const request = message as { type?: string; requestId?: number; input?: unknown };
      if (request.type !== "review") return;
      void launches
        .get(supervisor.id)!
        .paseoTools!.executeTool("overmind_task_review", request.input)
        .then((result) => process.send?.({ requestId: request.requestId, result }))
        .catch((error: unknown) =>
          process.send?.({
            requestId: request.requestId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    });
    process.once("disconnect", resolve);
  });
} finally {
  await client.close();
  await daemon.close();
  await rm(root, { recursive: true, force: true });
  process.disconnect?.();
}
