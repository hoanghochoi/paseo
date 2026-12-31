import { isAgentSkillAllowed, type AgentSkillPolicy } from "../paseo-tool-policy.js";

export function roleAllowsSkill(name: string, policy?: AgentSkillPolicy): boolean {
  return isAgentSkillAllowed(policy, name);
}

export type ProviderRole = "supervisor" | "lead" | "peer";

export function providerRole(env?: Record<string, string>): ProviderRole | undefined {
  const role = env?.OVERMIND_ROLE;
  return role === "supervisor" || role === "lead" || role === "peer" ? role : undefined;
}

/** Peer is restricted to intrinsic reasoning and workspace-local evidence. */
export function roleDisallowsWebSearch(role: ProviderRole | undefined): boolean {
  return role === "peer";
}
