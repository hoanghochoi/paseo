import type { ProviderOptions, ToolPolicy } from "@getpaseo/protocol/agent-types";
import { z } from "zod";
import type { AgentLaunchContext } from "../../agent-sdk-types.js";
import { providerRole, roleDisallowsWebSearch } from "../role-guardrails.js";

const PermissionActionSchema = z.enum(["ask", "allow", "deny"]);
const PermissionRuleSchema = z.union([
  PermissionActionSchema,
  z.record(z.string(), PermissionActionSchema),
]);

// OpenCode Config.permission, maintained against @opencode-ai/sdk 1.14.46.
export const OpenCodeProviderOptionsSchema = z
  .object({
    permission: z
      .union([
        PermissionActionSchema,
        z
          .object({
            read: PermissionRuleSchema.optional(),
            edit: PermissionRuleSchema.optional(),
            glob: PermissionRuleSchema.optional(),
            grep: PermissionRuleSchema.optional(),
            list: PermissionRuleSchema.optional(),
            bash: PermissionRuleSchema.optional(),
            task: PermissionRuleSchema.optional(),
            external_directory: PermissionRuleSchema.optional(),
            todowrite: PermissionActionSchema.optional(),
            question: PermissionActionSchema.optional(),
            webfetch: PermissionActionSchema.optional(),
            websearch: PermissionActionSchema.optional(),
            codesearch: PermissionActionSchema.optional(),
            repo_clone: PermissionRuleSchema.optional(),
            repo_overview: PermissionRuleSchema.optional(),
            lsp: PermissionRuleSchema.optional(),
            doom_loop: PermissionActionSchema.optional(),
            skill: PermissionRuleSchema.optional(),
          })
          .strict(),
      ])
      .optional(),
  })
  .strict() satisfies z.ZodType<ProviderOptions>;

export type OpenCodeProviderOptions = z.infer<typeof OpenCodeProviderOptionsSchema>;

export interface OpenCodePermissionRule {
  permission: string;
  pattern: string;
  action: "ask" | "allow" | "deny";
}

export function buildOpenCodePermissionRules(
  options: OpenCodeProviderOptions | undefined,
  toolPolicy: ToolPolicy | undefined,
  launch?: AgentLaunchContext,
): OpenCodePermissionRule[] | undefined {
  const grants =
    toolPolicy?.preapproved.map((grant) => ({
      permission: `${grant.server}_${grant.tool}`,
      pattern: "*",
      action: "allow" as const,
    })) ?? [];
  const permission = options?.permission;
  const authored =
    typeof permission === "string"
      ? [{ permission: "*", pattern: "*", action: permission }]
      : Object.entries(permission ?? {}).flatMap(([name, rule]) => {
          if (typeof rule === "string") {
            return [{ permission: name, pattern: "*", action: rule }];
          }
          if (!rule || typeof rule !== "object" || Array.isArray(rule)) return [];
          return Object.entries(rule).flatMap(([pattern, action]) =>
            typeof action === "string" ? [{ permission: name, pattern, action }] : [],
          );
        });
  const role = providerRole(launch?.env);
  const roleRules: OpenCodePermissionRule[] = role
    ? [{ permission: "task", pattern: "*", action: "deny" }]
    : [];
  if (role === "supervisor" || role === "peer") {
    roleRules.push(
      { permission: "edit", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "*", action: "deny" },
    );
  }
  if (roleDisallowsWebSearch(role)) {
    roleRules.push(
      { permission: "websearch", pattern: "*", action: "deny" },
      { permission: "webfetch", pattern: "*", action: "deny" },
    );
  }
  if (launch?.skillPolicy) {
    if (launch.skillPolicy.allowed.length > 0) {
      roleRules.push({ permission: "skill", pattern: "*", action: "deny" });
      roleRules.push(
        ...launch.skillPolicy.allowed.map((pattern) => ({
          permission: "skill",
          pattern,
          action: "allow" as const,
        })),
      );
    }
    roleRules.push(
      ...launch.skillPolicy.denied.map((pattern) => ({
        permission: "skill",
        pattern,
        action: "deny" as const,
      })),
    );
  }
  const rules = [...grants, ...authored, ...roleRules];
  return rules.length > 0 ? rules : undefined;
}
