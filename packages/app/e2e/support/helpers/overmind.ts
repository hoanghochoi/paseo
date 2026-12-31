import path from "node:path";
import { once } from "node:events";
import type { DaemonClient } from "../../../../server/src/server/test-utils/daemon-client";
import { spawnTsx, killProcessTree } from "./spawn-node";
import { connectDaemonClient } from "./daemon-client-loader";
import { buildSeededHost } from "./daemon-registry";
import { gotoAppShell } from "./app";
import { expect, type Page } from "../fixtures";

/** Real app and plugin RPCs; the coding provider is an explicit local test adapter. */
export async function openOvermindReview(page: Page, supervisorReview = false) {
  const child = spawnTsx(
    path.resolve(__dirname, "overmind-runner.mts"),
    supervisorReview ? ["--supervisor-review"] : [],
    {
      cwd: path.resolve(__dirname, "../../../../../"),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let output = "";
  child.stdout?.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    output += String(chunk);
  });
  let client: DaemonClient | undefined;
  const close = async () => {
    await client?.close();
    if (child.connected) child.send("close");
    await Promise.race([
      once(child, "exit"),
      new Promise((resolve) => setTimeout(resolve, 10_000)),
    ]);
    await killProcessTree(child);
  };
  try {
    const ready = await new Promise<{
      port: number;
      serverId: string;
      agentId: string;
      supervisorId: string;
    }>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Overmind fixture startup timed out: ${output}`)),
        120_000,
      );
      child.once("message", (message) => {
        clearTimeout(timer);
        resolve(
          message as { port: number; serverId: string; agentId: string; supervisorId: string },
        );
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Overmind fixture exited ${code}: ${output}`));
      });
    });
    client = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "overmind-ui",
      port: ready.port,
    });
    await expect
      .poll(
        async () =>
          (await client!.fetchAgent(ready.agentId))?.agent.labels["overmind.turn.outcome"],
        { timeout: 15_000 },
      )
      .toBe("completed");
    const host = buildSeededHost({
      serverId: ready.serverId,
      endpoint: `127.0.0.1:${ready.port}`,
      nowIso: new Date().toISOString(),
    });
    let holdUpdates = false;
    await page.routeWebSocket(new RegExp(`:${ready.port}/ws`), (socket) => {
      const remote = socket.connectToServer();
      socket.onMessage((message) => remote.send(message));
      remote.onMessage((message) => {
        const frame = JSON.parse(String(message));
        const response = frame.message ?? frame;
        if (!holdUpdates || response.requestId || response.payload?.requestId) socket.send(message);
      });
    });
    await page.addInitScript(
      (seed) => localStorage.setItem("@paseo:daemon-registry", JSON.stringify([seed])),
      host,
    );
    await gotoAppShell(page);
    if ((page.viewportSize()?.width ?? 1280) < 768)
      await page.getByRole("button", { name: "Open menu", exact: true }).first().click();
    await page
      .locator('[data-testid="plugin-sidebar-paseo-plugin-overmind-overmind-command"]:visible')
      .first()
      .click();
    await expect(page.getByText("DYNAMIC TASK MATRIX", { exact: true })).toBeVisible();
    let requestId = 0;
    return {
      client,
      agentId: ready.agentId,
      supervisorId: ready.supervisorId,
      supervisorTool: (input: unknown) =>
        new Promise<unknown>((resolve, reject) => {
          const id = ++requestId;
          const timer = setTimeout(() => {
            child.off("message", receive);
            reject(new Error("Supervisor tool timed out"));
          }, 30_000);
          function receive(raw: unknown) {
            const response = raw as {
              requestId: number;
              error?: string;
              result?: { structuredContent?: unknown };
            };
            if (response.requestId !== id) return;
            clearTimeout(timer);
            child.off("message", receive);
            if (response.error) reject(new Error(response.error));
            else resolve(response.result?.structuredContent);
          }
          child.on("message", receive);
          child.send({ type: "review", requestId: id, input });
        }),
      close,
      holdUpdates: (hold: boolean) => {
        holdUpdates = hold;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
