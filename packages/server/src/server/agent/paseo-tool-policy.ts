import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";

export interface AgentSkillPolicy {
  allowed: string[];
  denied: string[];
}

export function isAgentSkillAllowed(policy: AgentSkillPolicy | undefined, name: string): boolean {
  if (!policy) return true;
  const matches = (pattern: string) => {
    const normalizedPattern = pattern.trim().toLowerCase();
    const normalizedName = name.trim().toLowerCase();
    if (!normalizedPattern) return false;
    const star = normalizedPattern.indexOf("*");
    return star < 0
      ? normalizedPattern === normalizedName
      : normalizedName.startsWith(normalizedPattern.slice(0, star)) &&
          normalizedName.endsWith(normalizedPattern.slice(star + 1));
  };
  return !policy.denied.some(matches) && policy.allowed.some(matches);
}

interface ProviderPaseoToolSettings {
  paseoTools?: ProviderPaseoToolsPolicy;
}

export function resolvePaseoToolPolicy(
  providerId: string,
  providerSettings: Readonly<Record<string, ProviderPaseoToolSettings>> | undefined,
): ProviderPaseoToolsPolicy | undefined {
  return providerSettings?.[providerId]?.paseoTools;
}

export function isPaseoToolEnabled(
  policy: ProviderPaseoToolsPolicy | undefined,
  toolName: string,
): boolean {
  if (toolName === "speak") {
    return true;
  }
  if (!isPaseoToolPolicyEnabled(policy)) {
    return false;
  }
  return !policy?.disabledTools?.includes(toolName);
}

export function isPaseoToolPolicyEnabled(policy: ProviderPaseoToolsPolicy | undefined): boolean {
  return policy?.enabled !== false;
}
