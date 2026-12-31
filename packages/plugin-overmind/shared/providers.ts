export const OVERMIND_PROFILES = {
  supervisor: { id: "overmind-supervisor", label: "Overmind Supervisor" },
  lead: { id: "overmind-lead", label: "Overmind Lead" },
  peer: { id: "overmind-peer", label: "Overmind Peer" },
} as const;
export type ProfileRole = keyof typeof OVERMIND_PROFILES;
/**
 * Settings slots that register a profile, and the role their seats take. Peer B is a second
 * Peer on another model, so dual_seat and dual_review compare two model families.
 */
export const PROFILE_SLOTS = {
  supervisor: { ...OVERMIND_PROFILES.supervisor, role: "supervisor" },
  lead: { ...OVERMIND_PROFILES.lead, role: "lead" },
  peer: { ...OVERMIND_PROFILES.peer, role: "peer" },
  peerB: { id: "overmind-peer-b", label: "Overmind Peer B", role: "peer" },
} as const satisfies Record<string, { id: string; label: string; role: ProfileRole }>;
export type ProfileSlotKey = keyof typeof PROFILE_SLOTS;
/** Profiles of the removed Peer kinds, `overmind-peer-<kind>`: their seats stay Peers and publishing disables them. */
export const PEER_KIND_PREFIX = `${OVERMIND_PROFILES.peer.id}-`;
export function roleForProvider(provider: string): ProfileRole | null {
  if (provider.startsWith(PEER_KIND_PREFIX)) return "peer";
  for (const role of ["supervisor", "lead", "peer"] as const)
    if (OVERMIND_PROFILES[role].id === provider) return role;
  return null;
}
