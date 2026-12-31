# 🧠 PASEO-PLUGIN-OVERMIND: ENGINE SPECIFICATION (V3.0)

**Plugin Name**: `paseo-plugin-overmind` (Short Name: **Overmind**)  
**Type**: Native Paseo Plugin / Extension  
**Target Architecture**: SLP (Supervisor - Lead - Peer) Federated Agent-Governance Graph  
**Target Repository**: Forked `paseo` core workspace  
**Supported CLI Drivers**: `codex`, `claude`, `opencode`, `pi`, `agy`, and any Paseo Driver via `GenericCliAdapter`  
**Status**: Canonical Production Specification for Plugin Implementation

---

## I. EXECUTIVE SUMMARY & PLUGIN VISION

### 1.1 What is Overmind?

`paseo-plugin-overmind` (**Overmind**) is the official Federated Agent-Governance Extension for the Paseo Ecosystem. It converts Paseo from a multi-agent orchestration framework into a fully autonomous, self-healing governance engine.

Instead of requiring manual configuration files or external scripts, **Overmind** encapsulates the entire **SLP (Supervisor-Lead-Peer)** architecture (`SPEC-v3`) into a single, plug-and-play plugin native to the `paseo` codebase.

### 1.2 Core Architectural Objectives

1. **Zero-Config Topology Provisioning**: Automatically provisions Supervisor ($S$), Lead ($L$), and Peer ($P$) runtime seats across any supported CLI driver (`codex`, `claude`, `opencode`, `pi`, `agy`, or generic CLI).
2. **Steering Guard & Mailbox Middleware**: Eliminates mid-thought prompt injection (**Steering Hazard**) by buffering messages during active agent thinking phases and releasing them cleanly at turn boundaries.
3. **Event-Driven Semantic Sensor**: Replaces token-wasting polling loops with an embedded 2-tier sensor (Regex + Micro-Encoder) to trigger Supervisor interventions in real-time.
4. **Universal Driver Adapter Protocol (`ICliDriverAdapter`)**: Translates Paseo governance commands into provider-native CLI flags, environment variables, and POSIX fallbacks.
5. **Role-Based Custom Skill Isolation**: Dynamically maps, isolates, and enforces custom local MCP/CLI skills across Supervisor, Lead, and Peer roles (`allowed_skills` / `denied_skills`).
6. **Exhaustive Anti-Pattern Coverage Matrix**: Enforces automated safeguards against all 17 core and 35+ domain anti-patterns identified in SLP research.

---

## II. PLUGIN MANIFEST & PASEO INTEGRATION HOOKS

### 2.1 Plugin Manifest (`manifest.json`)

```json
{
  "id": "paseo-plugin-overmind",
  "name": "Overmind Governance Engine",
  "version": "0.1.0",
  "description": "Federated SLP Agent-Governance Engine for Paseo with Steering Guard, Semantic Sensors, Role-Isolated Skill System, and Universal Driver Support",
  "author": "Overmind Core Team",
  "main": "dist/index.js",
  "capabilities": [
    "workspace:provision",
    "transport:middleware",
    "agent:overlay",
    "sensor:stream",
    "action:register",
    "skill:filter"
  ],
  "supported_drivers": ["codex", "claude", "opencode", "pi", "agy", "generic"],
  "default_config": {
    "mailbox_enabled": true,
    "semantic_sensor_enabled": true,
    "similarity_threshold": 0.7,
    "skill_isolation_enabled": true
  }
}
```

### 2.2 Paseo Extension Hooks API

Overmind hooks directly into the Paseo Core Event Lifecycle:

| Hook Name                                 | Lifecycle Point                              | Overmind Responsibility                                                                          |
| ----------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `agent.create`                            | Agent creation before the provider starts    | Attaches the role prompt, role-home environment, and `multi_agent_version = "disabled"` metadata |
| `agent.session_open`                      | Provider session launch before process spawn | Applies provider spawn arguments, role-home environment, and the filtered skill policy           |
| `provider.catalog`                        | Live provider model-catalog request          | Applies role-specific catalog options, including the Lead native sub-agent boundary              |
| `agent.turn_started` / `agent.turn_ended` | Turn lifecycle                               | Marks the Overmind runtime active or idle so mailbox delivery can respect turn boundaries        |
| `agent.closed`                            | Agent shutdown                               | Clears runtime turn and mailbox state for the closed agent                                       |

Mailbox, semantic-sensor, and dual-seat modules expose their own APIs and tests; they are not
invented Paseo lifecycle hook names. A future native hook may connect them only after the SDK
contract exists.

### 2.3 Inter-Role Communication Boundary

Any message exchanged between Supervisor, Lead, and Peer MUST carry only the objective, evidence,
contracts, decisions, risks, and acceptance criteria. Role messages MUST NOT mention people,
user intent, or relay upstream prompt wording (for example, attributing work to what somebody
"wants" or "asked"). If intent is unclear, the sender records `UNKNOWN` and requests evidence
through the role protocol. Adapter notification guards fail closed before delivery when a message
contains person-attributed intent.

---

## III. UNIVERSAL CLI DRIVER ADAPTER ARCHITECTURE

Overmind provides a unified abstraction layer (`ICliDriverAdapter`) mapping SLP governance parameters into driver-specific CLI invocations.

### 3.1 Driver Adapter Interface (`src/adapters/interface.ts`)

```typescript
export interface RoleOptions {
  reasoningEffort: "low" | "medium" | "high" | "xhigh";
  fullAccess: boolean;
  compactThreshold: number;
  allowedSkills: string[];
  deniedSkills: string[];
}

export interface ICliDriverAdapter {
  readonly driverName: string;

  /** Translate SLP Role Overlay into CLI invocation arguments & env vars */
  buildSpawnArgs(role: "supervisor" | "lead" | "peer", options: RoleOptions): string[];

  /** Inject flags to disable model-native sub-agent spawning */
  getDisableNativeSubAgentFlags(): string[];

  /** Normalize thought stream chunks into a standard format for the Semantic Sensor */
  extractThoughtStream(rawOutput: string): string;

  /** Issue a direct interrupt signal to a running session */
  sendInterrupt(
    sessionId: string,
    payload: { reason: string; notification: string },
  ): Promise<void>;
}
```

### 3.2 Dynamic Driver Registry & Generic Fallback (`src/adapters/registry.ts`)

```typescript
export class DriverRegistry {
  private static adapters = new Map<string, ICliDriverAdapter>();
  private static genericAdapter = new GenericCliAdapter();

  public static register(driverName: string, adapter: ICliDriverAdapter): void {
    this.adapters.set(driverName.toLowerCase(), adapter);
  }

  public static getAdapter(driverName: string): ICliDriverAdapter {
    const adapter = this.adapters.get(driverName.toLowerCase());
    if (!adapter) {
      console.warn(
        `[Overmind] Driver '${driverName}' not explicitly registered. Falling back to GenericCliAdapter.`,
      );
      return this.genericAdapter;
    }
    return adapter;
  }
}
```

---

## IV. ROLE-BASED CUSTOM LOCAL SKILL ISOLATION MATRIX

Overmind allows developers to install and assign custom local skills (MCP tools, local scripts, custom CLI utilities) separately for Supervisor, Lead, and Peer roles.

### 4.1 Skill Isolation Configuration (`skills.toml` / Role Overlays)

```toml
# Supervisor Custom Skill Configuration (Strict Clean Context)
[role.supervisor.skills]
allowed_skills = [
  "sensor:*",
  "jev_evaluator",
  "causal_notebook",
  "causal_notebook_*",
  "custom_arch_checker",
  "github_repo_inspector" # Read-only inspection
]
denied_skills = [
  "file_writer",
  "code_editor",
  "git_commit",
  "terminal_exec",
  "native_subagent_spawn"
] # STRICT: Supervisor MUST NOT write code or spawn provider-native sub-agents

# Lead Custom Skill Configuration (Framing, Scope & Convergence)
[role.lead.skills]
allowed_skills = [
  "workspace:*",
  "contract_lock",
  "dual_seat",
  "compact",
  "hand_off",
  "custom_jira_sync",
  "custom_architecture_diagrammer"
]
denied_skills = [
  "heavy_code_writer",
  "causal_notebook",
  "causal_notebook_*",
  "native_subagent_spawn"
] # STRICT: Lead writes at most LEAD_EDIT_LIMIT per turn (1 file, 20 lines) with no Peer working; the sensor reports a breach to the Supervisor

# Peer Custom Skill Configuration (Bounded Technical Execution)
[role.peer.skills]
allowed_skills = [
  "code_writer",
  "test_runner",
  "linter",
  "git_worktree",
  "custom_db_migration_tool",
  "custom_docker_runner",
  "my_local_custom_tool" # Any local custom skill
]
denied_skills = [
  "agent_manager",
  "room_provisioner",
  "supervisor_interrupt",
  "causal_notebook",
  "causal_notebook_*",
  "native_subagent_spawn",
  "websearch",
  "web_search",
  "webfetch",
  "web_fetch",
  "browser_search",
  "browser:webfetch",
  "search:web",
  "internet_search",
  "internet:*",
  "external-search:*",
  "external_search:*"
] # STRICT: Peer CANNOT manage agents, spawn sub-agents, or bypass Lead
```

### 4.2 Runtime Skill Filtering Engine (`src/modules/skill_filter.ts`)

When spawning any agent seat, Overmind intercepts Paseo's local skill discovery registry, applies wildcards (`*`), filters out `denied_skills`, and exposes ONLY `allowed_skills` to the CLI driver.

---

## V. EXHAUSTIVE ANTI-PATTERN COVERAGE & ENFORCEMENT MATRIX

Overmind provides programmatic, automated safeguards against all 17 core and 35+ domain anti-patterns identified in SLP engineering research:

| Anti-Pattern Category | Specific Anti-Pattern                               | Overmind Automated Safeguard                                                                           |
| --------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **Architecture**      | **Bicycle Parachute** (Pre-solving)                 | Enforces **Overmind Law #1** (5 diagnostic questions) & Peer **Pushback Protocol** (Option C).         |
|                       | **Architecture Fog** (Wrapper explosion)            | Lead **Contract Lock** requires concrete state ownership before code generation.                       |
|                       | **Architecture Lock-in**                            | Dual-Seat Seat 1 (Opus/Sol xhigh) audits structural debt at review gates.                              |
|                       | **Phase Inflation** (Excessive transitional phases) | Lead enforces single-phase clean refactoring without temporary adapters.                               |
| **Delegation**        | **Authority Gradient / Sheep** (Sycophancy)         | Peer bootstrap prompt contains mandatory **Pushback Protocol** to reject bad Lead framing.             |
|                       | **Markdown Implementation**                         | Plan validation hook blocks line-by-line implementation locking in markdown plans.                     |
|                       | **Pre-Solving Trap**                                | Lead briefs forbidden from specifying exact solution code in task prompts.                             |
| **Test & Proof**      | **Minting API & Over-Specifying**                   | **Strict Anti-Minting Rule**: Blocks Peer unit test creation until DB Schema/API Contract is locked.   |
|                       | **Test-Shaped Proof**                               | Proof Auditor disposition verifies tests protect actual business requirements, not just existing code. |
|                       | **Self-Acceptance / Self-Benchmark**                | Same agent prohibited from self-accepting PRs; requires **Dual-Seat Adjudication**.                    |
| **Review**            | **Review-Fix-Review Loop**                          | **Agy Review Gates**: Prohibits continuous per-commit review; allows review only at stable handbacks.  |
|                       | **Ceremony Capture**                                | Replaces bloated multi-member councils with streamlined 2-seat adjudication.                           |
|                       | **Non-Converging Findings**                         | Overmind Lead cross-routes conflicting findings for direct evidence-based rebuttal.                    |
| **Multi-Agent**       | **Steering Hazard** (Mid-thought interruption)      | **Mailbox Queue Middleware**: Buffers inbound messages during `Thinking` phase until `Turn Boundary`.  |
|                       | **Moving-Scope Collision**                          | Enforces **One Writer Per Scope** using isolated `git worktree` instances.                             |
|                       | **Polling & Loop Waste**                            | Replaces 15-min heartbeat polling with **Event-Driven Hybrid Semantic Sensor**.                        |
|                       | **Sub-Agent Explosion**                             | Every S/L/P overlay explicitly sets `multi_agent_version = "disabled"`.                                |
| **Harness & Context** | **Context Fan-Out / Bloat**                         | Lead triggers `Compact` at 45% context or `Hand-off` sub-tasks to isolated sub-leads.                  |
|                       | **Secret Command Chain**                            | Supervisor direct intervention MUST issue a **Durable Notification** to sync Lead's mailbox.           |

---

## VI. DIRECTORY STRUCTURE & IMPLEMENTATION PLAN

```text
paseo/
├── packages/
│   └── plugin-overmind/                 # Native Overmind Plugin Package
│       ├── manifest.json
│       ├── package.json
│       ├── tsconfig.json
│       ├── src/
│       │   ├── index.ts                 # Main Plugin Entrypoint
│       │   ├── adapters/                # Universal CLI Adapters
│       │   │   ├── interface.ts         # ICliDriverAdapter Contract
│       │   │   ├── registry.ts          # Dynamic Driver Registry
│       │   │   ├── generic.ts           # Universal Fallback Adapter
│       │   │   ├── codex.ts
│       │   │   ├── claude.ts
│       │   │   ├── opencode.ts
│       │   │   ├── pi.ts
│       │   │   └── agy.ts
│       │   ├── modules/                 # Core Governance Modules
│       │   │   ├── provisioner.ts       # SLP Seat Provisioning
│       │   │   ├── skill_filter.ts      # Role Custom Skill Filtering Engine
│       │   │   ├── mailbox.ts           # Mailbox & Steering Guard
│       │   │   ├── sensor.ts            # Hybrid Semantic Sensor
│       │   │   └── dual_seat.ts         # Dual-Seat Adjudication Engine
│       │   ├── prompts/                 # Embedded Role Profiles
│       │   │   ├── supervisor.ts
│       │   │   ├── lead.ts
│       │   │   └── peer.ts
│       │   └── utils/
│       │       └── jev_evaluator.ts     # JEV Integration Utility
│       └── tests/
│           ├── skill_filter.test.ts
│           ├── mailbox.test.ts
│           ├── sensor.test.ts
│           └── adapters.test.ts
```

---

## VII. BOOTSTRAP PROMPT FOR CODING AGENT DEVELOPMENT

When assigning the implementation of Overmind v3.0 to a Coding Agent in the `paseo` repository, use the following bootstrap prompt:

```markdown
### OVERMIND PLUGIN IMPLEMENTATION BOOTSTRAP PROMPT (V3.0)

Repository Context: Forked `paseo` codebase
Target Package: packages/plugin-overmind (paseo-plugin-overmind)
Specification: PLUGIN_SPEC-v3.md (Overmind Engine v3.0)

Task Scope:

1. Initialize package structure under `packages/plugin-overmind` with manifest.json and tsconfig.json.
2. Implement ICliDriverAdapter interface, GenericCliAdapter fallback, and DriverRegistry supporting `codex`, `claude`, `opencode`, `pi`, `agy`, and dynamic drivers.
3. Implement SkillFilteringEngine (`src/modules/skill_filter.ts`) to isolate local custom skills per role (Supervisor, Lead, Peer) using `allowed_skills` and `denied_skills`.
4. Implement Mailbox Queue Middleware (`src/modules/mailbox.ts`) to buffer mid-thought messages until turn boundary (`Idle` state).
5. Implement HybridSemanticSensor (`src/modules/sensor.ts`) with Tier-1 Regex and Tier-2 Cosine Similarity embeddings.
6. Implement Dual-Seat Adjudication Action (`src/modules/dual_seat.ts`) registered to `/overmind dual-seat`.
7. Enforce complete Anti-Pattern Coverage Matrix (Anti-Minting API rule, Bicycle Parachute Law, Pushback Protocol, Durable Notifications).

Acknowledge readiness by verifying the Paseo core plugin SDK hooks and listing the package build targets.
```

---

_Specification approved for native Paseo plugin development._

---

## VIII. OVERMIND LAW REGISTER

This register is normative for the current implementation. It is the single place to decide
whether a rule is actually enforced:

- **ENFORCED** means the rule has a deterministic implementation and a focused test or runtime
  assertion.
- **PARTIAL** means the rule is enforced at the Overmind boundary but depends on provider support
  for the final runtime effect.
- **FAIL-CLOSED** means Overmind rejects a launch when it cannot prove the required guarantee.
- **PROMPT-ONLY** means the rule is expressed to an agent but is not a machine-enforced boundary.
- **DECLARED** means the specification records the desired governance behavior and the current
  code does not yet enforce it completely.

### Law 0 — Documentation, contract, code, and test alignment

Documentation explains **Why and What**. Docstrings explain the **Contract** at a boundary. Code
shows **How**. Tests verify **Correctness**. No blanket docstring is required for every function,
and documentation must not repeat implementation detail that belongs in code. A documentation
change must not claim behavior that the current code and tests do not support. When the contract
changes, update the owning documentation and the focused correctness test together. This law is a
review rule; it does not require docstrings or documentation for trivial implementation details.

### Current laws

| ID  | Law                                                                                                                                                                                                                                                                                                                | Current enforcement and evidence                                                                                                                                                                                                                                                                                                                                                                                | Status                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| L1  | **Evidence before refactoring (Bicycle Parachute / Overmind Law #1).** A refactor requires an observed need, current-behavior evidence, the smallest viable change, acceptance evidence, and a rollback or stop condition.                                                                                         | `OvermindLaw1Guard` blocks incomplete evidence; `skills_engine.test.ts` and the dual-seat tests cover the gate.                                                                                                                                                                                                                                                                                                 | **ENFORCED**                               |
| L2  | **Anti-Minting API rule.** Peer tests may not be generated until the Lead has explicitly locked the database schema and API contract.                                                                                                                                                                              | [Lead-owned artifact locks](packages/plugin-overmind/OVERVIEW.md#contract-locks) persist in daemon agent storage and revalidate SHA-256 at creation, admission and dispatch. Explicit `overmind.task.kind=test-generation` Peers always require a lock; unlabelled task intent uses an English/Vietnamese heuristic. Dual-seat cannot authorize a new Lead with an in-memory lock.                              | **PARTIAL**                                |
| L3  | **Pushback protocol.** A Peer independently checks the Lead framing and returns accept, bounded correction, or rejection with evidence and acceptance criteria when a premise fails.                                                                                                                               | `PEER_PUSHBACK_PROTOCOL`, the Peer prompt, and dual-seat briefs carry the rule. No parser currently enforces the response shape.                                                                                                                                                                                                                                                                                | **PROMPT-ONLY**                            |
| L4  | **Evidence-only inter-role communication.** Role messages contain objectives, evidence, contracts, decisions, risks, and acceptance criteria; they do not attribute intent to a person. Ambiguous intent is `UNKNOWN`.                                                                                             | `assertInterRoleMessage()` fails closed before notification or interrupt delivery; `inter_role.test.ts` covers blocked and allowed messages.                                                                                                                                                                                                                                                                    | **ENFORCED**                               |
| L5  | **Canonical roles.** `S`, `L`, and `P` resolve only to `supervisor`, `lead`, and `peer`; unknown roles fail closed.                                                                                                                                                                                                | Role normalization in the skill engine and environment layer; role prompt and adapter tests cover the aliases.                                                                                                                                                                                                                                                                                                  | **ENFORCED**                               |
| L6  | **Physical role-home isolation.** Every role receives a dedicated provider home/config directory and role-specific environment variables. A role process must not inherit another role's provider home.                                                                                                            | `roleEnvironment()` and `prepareRoleEnvironment()` create the role path and inject `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `OPENCODE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, or the provider equivalent; the Overmind runtime E2E verifies Codex and Claude homes.                                                                                                                                                       | **PARTIAL**                                |
| L7  | **Baseline plus mandatory overlay.** A role starts from the provider baseline and role-local config, then mandatory Overmind values are applied last. A baseline cannot widen a role's guardrails, and unrelated role-local values survive regeneration.                                                           | TOML merge and atomic role-config write in `role-environment.ts`; adapter tests verify preservation and precedence.                                                                                                                                                                                                                                                                                             | **ENFORCED**                               |
| L8  | **Role sandbox boundary.** Supervisor uses `read-only`; Peer uses `workspace-write`; Lead uses the provider's supported default unless a provider adapter defines a stricter mode.                                                                                                                                 | Role environment overlays and Codex/Claude native launch flags implement the boundary; adapter tests cover the S/L/P values.                                                                                                                                                                                                                                                                                    | **PARTIAL** across providers               |
| L9  | **Causal Notebook.** Supervisor owns durable causal governance; Lead/Peer cannot call notebook actions.                                                                                                                                                                                                            | [Notebook storage, canonical configuration, role boundary and evidence capture](packages/plugin-overmind/OVERVIEW.md#causal-notebook); `causal_notebook.test.ts` and daemon reload integration. The Command screen reads the same file for the owner through a plugin RPC, which agents cannot call.                                                                                                            | **ENFORCED** at the plugin action boundary |
| L10 | **Native sub-agents are disabled for S/L/P.** The role overlay always sets `multi_agent_version = "disabled"`, disables the provider feature where supported, and denies `native_subagent_spawn` even under wildcard skill grants.                                                                                 | `SkillFilteringEngine`, provider catalog options, prompts, and tests enforce the policy. Provider adapters that cannot guarantee the native behavior must reject launch.                                                                                                                                                                                                                                        | **PARTIAL**                                |
| L11 | **Skill deny precedence.** A denied skill always wins over an allow or wildcard grant. Peer may not discover or invoke orchestration, room-management, agent-management, or native-subagent skills.                                                                                                                | `SkillFilteringEngine.isAllowed()` and role overlays; adapter tests and the daemon Overmind E2E verify catalog/tool filtering.                                                                                                                                                                                                                                                                                  | **ENFORCED**                               |
| L12 | **Lead catalog boundary.** Every Lead catalog request carries `multi_agent_version = "disabled"`, `agents.enabled = false`, and the provider feature disablement when the provider exposes it.                                                                                                                     | `roleModelCatalogOptions()` and the `provider.catalog` lifecycle hook; catalog/runtime tests cover the boundary.                                                                                                                                                                                                                                                                                                | **ENFORCED** at the Overmind boundary      |
| L13 | **Runtime hook wiring.** Role policy is applied at agent creation, session opening, and provider catalog refresh; turn start/end/close update the Overmind runtime state.                                                                                                                                          | `packages/plugin-overmind/server/index.ts` registers the lifecycle hooks; `overmind-runtime.e2e.test.ts` exercises creation, launch, catalog, and resume.                                                                                                                                                                                                                                                       | **ENFORCED**                               |
| L14 | **Adapter registry is explicit.** Registered providers use their native adapter. Unknown providers use the provider-neutral generic adapter; registry names are normalized and empty names are rejected.                                                                                                           | `DriverRegistry` and `adapters.test.ts`.                                                                                                                                                                                                                                                                                                                                                                        | **ENFORCED**                               |
| L15 | **Unsupported launch guarantees fail closed.** A generic or provider adapter that cannot enforce native sub-agent isolation must reject role launch rather than claim compliance.                                                                                                                                  | `GenericCliAdapter` and `AgyCliAdapter` throw before spawn; adapter tests assert the rejection.                                                                                                                                                                                                                                                                                                                 | **ENFORCED**                               |
| L16 | **Provider-neutral role prompts.** Canonical S/L/P prompts do not hard-code a provider name and carry only role policy and governance instructions.                                                                                                                                                                | Prompt constants, `rolePrompt()`, and `prompts.test.ts`.                                                                                                                                                                                                                                                                                                                                                        | **ENFORCED**                               |
| L17 | **Steering safety.** Inbound messages are delivered only in an explicit `IDLE` state. Unknown or provider-specific active states are held, queued FIFO, and released at an explicit turn boundary.                                                                                                                 | `MailboxMiddleware` and `mailbox.test.ts`; `OvermindRuntime` marks turns active and releases at turn end.                                                                                                                                                                                                                                                                                                       | **ENFORCED**                               |
| L18 | **Event-driven sensing.** Tier 1 regex runs over the live timeline, including the reasoning stream where a provider publishes it, and never waits for an encoder. Tier 2 runs cosine similarity once at the turn boundary and emits a typed alert.                                                                 | `DetectionMonitor` in `server/detection.ts` owns both tiers over the real timeline subscription; `control-server.test.ts` covers the live reasoning alert and the end-of-turn encoder path, `hybrid_sensor.test.ts` covers the similarity math. Paseo publishes no per-token EventBus hook, so Tier 2 stays at the boundary.                                                                                    | **ENFORCED**                               |
| L19 | **Dual-seat blindness.** Seat 1 and Seat 2 receive separate briefs and must not infer or consume the other seat's private brief or output.                                                                                                                                                                         | `buildDualSeatPrompts()` creates independent prompts; `dual_seat.test.ts` verifies separation.                                                                                                                                                                                                                                                                                                                  | **ENFORCED** for prompt construction       |
| L20 | **Live catalog model selection.** Dual-seat model IDs are resolved from the current provider catalog; guessed IDs, unavailable models, and missing thinking options are rejected.                                                                                                                                  | `resolveModel()` in `shared/actions/dual_seat.ts` and its catalog contract.                                                                                                                                                                                                                                                                                                                                     | **ENFORCED**                               |
| L21 | **One writer, bounded scope.** A Lead gives one writer one moving scope and preserves unrelated changes.                                                                                                                                                                                                           | Role prompts and the declared anti-pattern matrix express the rule; the current runtime does not track ownership conflicts.                                                                                                                                                                                                                                                                                     | **PROMPT-ONLY**                            |
| L22 | **Stable handback review.** Review happens against an actual stable artifact with proportionate verification; unresolved premises produce `REOPEN_REQUEST`, `DEPENDENCY_REQUEST`, or `BLOCKED`.                                                                                                                    | Lead/Peer prompts carry the contract and the dual-seat briefs request evidence. There is no universal runtime disposition parser.                                                                                                                                                                                                                                                                               | **PROMPT-ONLY**                            |
| L23 | **Durable intervention notification.** A Supervisor intervention must carry an evidence-only reason and notification through the configured interrupt bridge.                                                                                                                                                      | `sendInterrupt()` validates both fields and delegates to the configured bridge; automatic Supervisor dispatch is not implemented by the plugin runtime.                                                                                                                                                                                                                                                         | **PARTIAL**                                |
| L24 | **No self-acceptance and scoped Supervisor adjudication.** The Supervisor accepts assigned Lead handbacks within Human-agreed scope; only required changes beyond that agreement return to the Human.                                                                                                              | [Task acceptance](packages/plugin-overmind/OVERVIEW.md#task-acceptance): native caller-bound tool, persisted quoted Human agreement, evidence per criterion, turn/prompt guard and WAITING_FOR_HUMAN dispatch gate. Human override remains. Semantic interpretation and evidence quality still depend on the Supervisor; dual-seat provisions independent review but does not parse its judgment automatically. | **PARTIAL**                                |
| L25 | **Anti-pattern coverage is evidence-backed.** The architecture, delegation, test/proof, review, multi-agent, and context anti-patterns in this specification are hypotheses until a focused implementation and test demonstrate each safeguard.                                                                    | The register now distinguishes implementation evidence from prompt/spec intent; unsupported claims remain `PROMPT-ONLY`, `PARTIAL`, or `DECLARED`.                                                                                                                                                                                                                                                              | **ENFORCED as a documentation rule**       |
| L26 | **Agent identity and execution scale.** S/L/P seats are agents, not humans: they may use available model and runtime capacity continuously while actionable work remains. Plans and reports must use dependencies, evidence, gates, and resource limits rather than human calendar estimates or simulated fatigue. | `OVERMIND_LAW_2`, all role overlays, and dual-seat briefs carry the rule; prompt tests verify its presence.                                                                                                                                                                                                                                                                                                     | **PROMPT-ONLY**                            |
| L27 | **Peer intrinsic-capability boundary.** A Peer may use model reasoning and assigned workspace-local evidence, but must not invoke web search, browser research, internet search, or external-search skills. Deny precedence applies to wildcard custom policies.                                                   | `OVERMIND_LAW_3`, the Peer prompt, `SkillFilteringEngine` deny precedence, role environment flag, and Codex/Claude/OpenCode provider guardrails enforce the boundary; focused tests cover skill and native-provider paths.                                                                                                                                                                                      | **ENFORCED**                               |

When a code change invalidates a law, the implementation, the focused test, and this register must
be updated in the same change. A law may move from `DECLARED` to `ENFORCED` only after the code
and test evidence exists. A provider-specific limitation must remain `PARTIAL` or `FAIL-CLOSED`
until the provider contract proves the stronger behavior.
