import { z } from "zod";
import type { NotebookAlertBuffer } from "../notebook-capture.js";
import {
  CausalNotebook,
  CausalObservationSchema,
  NOTEBOOK_TOOLS,
  assertNotebookSupervisor,
  type NotebookPrincipal,
} from "../modules/causal_notebook.js";

export const NotebookScopeSchema = z.object({ workspace_id: z.string().min(1) }).strict();
export const NotebookReadSchema = NotebookScopeSchema.extend({
  anti_pattern: z.string().optional(),
  keyword: z.string().optional(),
});
export const NotebookWriteSchema = CausalObservationSchema.describe(
  "Confirm a product-relevant causal anomaly. Reuse the alert's workspace_id, session_id, alert_id and triggerKey. Observation/mechanism: at most 2 sentences each; impact: 1 sentence; recommendation: at most 2 action bullets; total evidence: 300 characters / 5 lines. Protocol candidates require confirmed recurrence.",
);
export const NotebookProposeSchema = NotebookScopeSchema.extend({
  anti_pattern: z.string().min(1),
});
export const NOTEBOOK_ACTION_SCHEMAS = {
  causal_notebook_write: NotebookWriteSchema,
  causal_notebook_read: NotebookReadSchema,
  causal_notebook_propose_protocol: NotebookProposeSchema,
};

/** Learned rules apply on every notebook write; this syncs now and reports one anti-pattern's. */
export async function proposeProtocol(
  notebook: CausalNotebook,
  principal: NotebookPrincipal,
  input: z.infer<typeof NotebookProposeSchema>,
) {
  assertNotebookSupervisor(principal);
  const { path, rules } = await notebook.syncProtocol();
  const own = rules.filter((rule) => rule.antiPattern === input.anti_pattern);
  const active = own.filter((rule) => !rule.retired);
  const retired = own.filter((rule) => rule.retired);
  return {
    applied: active.length > 0,
    path,
    rules: active,
    retired,
    ...(active.length
      ? {}
      : {
          reason: retired.length
            ? "Its rules retired: the cause came back after adoption, so diagnose a different mechanism"
            : "A rule needs confirmed protocol candidates with the same causal mechanism in at least two sessions",
        }),
  };
}

/**
 * Principal and placement come from the daemon-bound MCP capability, never tool arguments.
 * The notebook is per project: workspace_id only picks the project, reads span all of it.
 */
export function createNotebookActions(
  resolveProjectRoot: (workspaceId: string) => Promise<string>,
  stateDirectory: string,
  alerts?: NotebookAlertBuffer,
) {
  return new Map(
    NOTEBOOK_TOOLS.map((name) => [
      name,
      async (principal: NotebookPrincipal, raw: unknown) => {
        assertNotebookSupervisor(principal);
        const input = NOTEBOOK_ACTION_SCHEMAS[name].parse(raw);
        const cwd = await resolveProjectRoot(input.workspace_id);
        const notebook = new CausalNotebook(cwd, stateDirectory);
        if (name === "causal_notebook_write") {
          const value = NotebookWriteSchema.parse(input);
          return alerts
            ? alerts.confirm(notebook, principal, value)
            : notebook.write(principal, value);
        }
        if (name === "causal_notebook_read") {
          const { anti_pattern, keyword } = NotebookReadSchema.parse(input);
          return notebook.read(principal, { anti_pattern, keyword });
        }
        return proposeProtocol(notebook, principal, NotebookProposeSchema.parse(input));
      },
    ]),
  );
}
