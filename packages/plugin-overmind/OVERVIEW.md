# Overmind Command

Overmind routes Human → `overmind-supervisor` → `overmind-lead` → `overmind-peer`.
Use the Supervisor conversation for normal tasks and owner decisions. The Human can
also message Lead or Peer directly. A direct Human message to a Peer queues a notice
and its completion result to that Peer's actual Lead, without steering a busy Lead.
Parent identity and workspace ownership do not change. Leads coordinate the
assigned project and Peers implement bounded tasks or review them; Overmind reports
delegated work back to its requester at the first turn that ends with nothing of the
child's own still out: a Lead that dispatched a Peer and ended its turn reports to its
Supervisor only after the Peer's result came back and the Lead finished with it. Parents
wait idle for these reports, so pending reports and queued notices persist in
`~/.overmind/paseo-plugin/relay.json` across plugin reloads.
A Lead that needs a Supervisor decision mid-task calls `ask_supervisor`: the question goes
up at once (queued while the Supervisor is busy), the Lead waits idle with a `HỎI SUP`
chip, and its task report stays held until the Supervisor answers with
`send_agent_prompt` or the Human answers the Lead directly.

For a deferred governance check, the Supervisor can call `create_supervisor_wake`
with `cron` and an optional IANA `timezone` (default UTC), then end its turn.
Only the next matching time runs: the backend fixes `maxRuns: 1` and the target
to that authenticated Supervisor's current agent ID. The prompt resumes governance
of existing work; the action accepts no target, provider, model, or custom prompt.
Lead and Peer cannot call it, and raw Paseo scheduler tools remain disabled.
Wakes expire after 24 hours. A next occurrence outside that window is paused
and reported as an error, including a date-specific cron whose time has passed.
The host's Paseo CLI must be available through `PASEO_CLI` (Desktop sets it) or
`PATH`; it uses the daemon's `PASEO_HOME`, or the default `~/.paseo`.
Paseo 0.14 also injects a dedicated `overmind_wake` MCP server when a Supervisor
opens or refreshes. This endpoint exposes only `create_supervisor_wake`, so an
existing Codex conversation can use it without replacing its saved MCP allowlist.
The agent ID, provider/model and read-only policy stay intact.

The Human's product intent lives per project in `~/.overmind/paseo-plugin/intent.json`,
outside any one task. The Supervisor registers questions with `product_intent` action
`ask` (its card shows `HỎI ĐẠI CA · n`), asks them in its own reply, and records the answers
with `record`, which refuses quotes that are not in the Human's messages to it. Supervisor
and Lead read it before framing work, so a recorded answer is not asked again. The diagram exposes the actual agent/provider/parent links.
`create_agent` titles each child `<Name> - <Role> - <task>`, with the name drawn at random from
20 great minds not carried by a live agent (`server/names.ts`). A new Lead also titles its
workspace; Paseo cannot retitle an agent, so a later `task` on `send_agent_prompt` retitles only
the Lead's workspace.

Supervisor and Lead use `featureValues.multi_agent_version = "paseo"`; Peer stays
`"disabled"` because it cannot create children. These are Overmind policy values,
not Codex provider options. Native provider sub-agents remain disabled so all children
have the configured role provider and a real parent. Supervisor can provision or
coordinate Leads across local workspaces and projects; existing Leads keep their
parent and workspace. Archive requires ownership. A Peer stays in its Lead's workspace. Each role
keeps its physical provider home. Supervisor launches read-only. Peer launches with
workspace write and network access; only web search is denied to it. A permission mode
chosen in Settings still replaces these defaults.

A role home's config is rebuilt from the owner's provider config (`~/.codex/config.toml`)
on every seat open, three-way: the owner's config last written there is kept in
`<role home>/.overmind/owner-config.toml`, anything the role file sets differently is
role-local and stays, and a key the owner removed leaves the role too. Before that
snapshot existed the role file overrode the owner's, so a removed key such as
`model_catalog_json` lingered in every role; a home without the snapshot keeps only its
`projects` trust on the next open.

## Released Paseo hosts

The plugin runs on released Paseo (0.13.2) without a custom daemon build. It owns
its authority instead of relying on host policy:

- Overmind profiles publish `paseoTools.enabled=false`, so seats cannot reach the
  raw Paseo tools. Supervisor and Lead coordinate through the plugin's local
  `overmind` MCP server, which checks the caller's live role, ownership and
  workspace on every call. Their provider tool policy preapproves exactly those
  tools; the daemon accepts a preapproval only for a server shipped in the same
  request, which is why the raw `paseo` server is never preapproved.
- `agent.create` cannot see the requested parent, so creating `overmind-lead` or
  `overmind-peer` needs a one-time ticket. The Overmind tools issue it for the
  next role; nothing else can create a Lead or Peer.
- Plugins can only set agent labels at creation. Turn, review, agreement and
  contract state live in `~/.overmind/paseo-plugin/seats.json`, and the
  Command screen overlays them on agent labels through `seat.labels`. `paseo ls`
  does not show them.
- The plugin queues agent notices until the recipient is idle and reports a
  delegated turn's result to whoever dispatched it.

What the plugin cannot enforce on a released host: a Human's direct prompt to a
Peer is not gated by the contract lock (its Lead is still told, with the result);
ordinary agents that keep the Paseo tools can still message, archive or create
Overmind seats; there is no `cancel_agent`.

Existing seats created before this design hold stale MCP endpoints. Recreate them
after reloading the plugin, then run Settings → sync so the profiles carry
`paseoTools.enabled=false`. Provider selection and authentication remain
host-owned; role-home authentication must be provisioned on the host.

Open Settings from the Overmind Command header to select providers, models, thinking levels and, for Supervisor, Lead, Peer and Peer B, a permission mode from the provider's own modes. The mode applies when Overmind creates the seat; an empty choice keeps the provider default. Provider model pickers support search and scrolling. Profile publishing currently supports Claude, Codex, OpenCode and Pi; Scout and Preview accept other available providers, including Antigravity, but their dedicated execution workflows are not connected yet. Settings apply to new agents.

Peers come from `overmind-peer`. The optional Peer B slot registers `overmind-peer-b`, a second Peer profile for `dual_seat` and `dual_review`; pick a different model family from Peer, since two reviewers that share a model miss the same things. The Lead passes an `effort` to `create_agent` or `dual_seat`; it must be a thinking level the profile's model offers. Profiles left from the removed Peer kinds (`overmind-peer-<kind>`) are disabled on the next registration, except `overmind-peer-b`; their live seats are still Peers.

Paseo builds a profile's client only from built-in provider factories (checked through 0.18), so a plugin provider such as `antigravity` cannot back a seat. An ACP provider can: one whose command is `agy-acp` is treated as the Antigravity driver. Antigravity is accepted for Peers only, through either provider id, since AGY has no read-only mode or sub-agent switch for a Supervisor or Lead; Settings names the right fix for each case.

Role limits per provider: Codex takes them from the role's `config.toml`, Claude from the profile's `disallowedTools`. OpenCode keeps the owner's config, since a config dir would drop its providers and models, and gets the limits merged on top through `OPENCODE_CONFIG_CONTENT`: `task` denied for every role, edit and bash for the Supervisor, `websearch`/`codesearch`/`webfetch` for the Peer, plus the role's denied skills and, outside the Lead, MCP servers beyond the allowlist. An Antigravity Peer runs with its role home as HOME, where Overmind writes a primary agent `overmind-peer` whose tool list leaves out web search and sub-agents and includes `generate_image`; `AGY_EXTRA_ARGS` makes agy-acp select it. Headless AGY cannot ask for permission, so that variable also passes `--dangerously-skip-permissions`. A `PreToolUse` hook in the same home denies `search_web`, `read_url_content`, `define_subagent` and `manage_subagents` as a second line. In print mode AGY can end the turn before its built-in image-generator sub-agent finishes, which is why the Peer calls `generate_image` itself.

The anomaly sensor watches Lead and Peer output; a Supervisor has no Overmind role above it to receive alerts. Every signal names a workflow anti-pattern: loss of momentum, repeated local patches, moving scope, weak verification, authority gradient, framing capture, attention dilution, or workflow hazard. Regex rules name statements that work is stuck or off course (blocked, cannot proceed, repeated failure, giving up, scope collision, explicit stop, and Vietnamese equivalents); they never match bare connectives such as "but". In the default regex + semantic mode a regex hit is only a candidate: the matched sentences are scored against the reference sentences, and only a score at or above the threshold becomes an alert. Each built-in reference belongs to an anti-pattern, so a semantic-only alert names the closest one. Weak verification is also detected structurally: a turn that claims the work is fixed, done or passing while running no test, type check, lint or build. A Lead turn is measured structurally as well (`lead-overreach`, reported as a workflow hazard): its edit and write tool calls are summed per turn, each edit counting the larger of lines removed and added without context and each write counting every line, and the turn is flagged when it goes past `LEAD_EDIT_LIMIT` or when any of its Peers is still working at turn end, including one the Lead started in that turn. File writes through a shell command are not seen. The sensor reads the last 200 timeline items of a Lead turn and is off when detection mode is off. JEV, when enabled, runs on confirmed alerts only. If the semantic model is unavailable, a regex hit still alerts and says it was not scored. Regex-only mode alerts on any rule match; semantic-only mode skips regex. Alerts are written to the source timeline and sent up one level through a turn-boundary mailbox: a Lead's alert goes to its Supervisor, a Peer's alert goes to its Lead, and a busy recipient keeps the alert queued until it is idle. An alert asks the recipient to decide whether to intervene; it never steers or stops a running agent.

## Repetition without progress

Overmind counts unresolved anti-patterns per stable `overmind.task.lane`, workspace and role, so replacing an agent or candidate does not reset the budget. Legacy agents without a lane keep the per-agent consecutive-turn behavior. On the third failed attempt the owning role is told to change direction, with evidence from each attempt, and a stalled Peer is also reported to the Supervisor. Until the Supervisor states a different `newApproach` and supplies `recoveryEvidence`, the Overmind tools reject another dispatch or replacement in that lane. A Supervisor can first send `recoveryOnly: true` with `newApproach` to the existing Lead for bounded diagnostics; the budget stays exhausted and that Lead cannot dispatch Peers. In that turn the Lead writes `.overmind/recovery.json` in its workspace. A Supervisor is read-only and cannot write it, so every refusal names this call; before it did, a Supervisor asked the Human to create the file by hand. The path is Overmind's own git-ignored directory, so a project agreed to be read-only needs no exception. The evidence is a JSON file inside the target workspace containing the successful reproduction `command` and `exitCode: 0`; reuse of its previous SHA256 is refused. This verifies the artifact and declared result, not that an agent actually ran the command. Exact repetition of the previous approach is rejected; interpreting the evidence and whether it represents a real recovery remains the Supervisor's responsibility. A successful Supervisor review clears the lane budget. Escalations survive plugin reloads in seat state. Preserve the lane label across replacements; renaming it creates a separate budget. A Human prompt is not gated. The plugin never stops or cancels the agent itself.

A turn that failed on the provider side (model at capacity, rate limit, 429/5xx, dropped stream or transport error; `server/provider-retry.ts`) counts toward no budget and raises no alert: it says nothing about the seat's approach. Overmind resumes the seat instead and holds its report, so the parent keeps waiting rather than reacting to a busy model. The first three retries come 10 seconds apart, then one per minute without end; a completed or canceled turn, a new prompt, archive or close stops them. Overmind turns off Codex's own provider retries so this one policy applies to every driver. Pending retries live in memory: a plugin reload drops them.

An owner can undo an archive: `send_agent_prompt` to an archived Lead or Peer it owns restores the agent with its context, since Paseo unarchives on send. Paseo accepts the prompt before it restores the agent and logs a failed restore only to the daemon log, so the tool waits up to 30 s for the agent to come back and fails with `OVERMIND_RESTORE_FAILED` otherwise. Every other tool needs a live target. The Human can also press Unarchive on the agent.

Codex profiles carry the role's `CODEX_HOME` in their profile env as well as the launch env: Paseo archives and restores a Codex thread through an app-server it starts from profile settings alone, and without the role home that server looks in `~/.codex` and fails with `no archived rollout found`.

Every candidate, including those the semantic check rejected, is appended to `~/.overmind/paseo-plugin/detections.jsonl` (the last 2,000 entries are kept). There is no review UI: when the owner asks, the Supervisor reads it with the read-only `sensor_log` tool (per-rule hit and confirmation counts, recent candidates, filters by agent, rule or confirmation) and recommends rule or threshold changes.

## Contract locks

Before delegating test generation, the owning Lead calls the Overmind `contract_lock`
tool with `action: "lock"`, `schemaPath` and `apiContractPath`. Both paths must name
nonempty files inside that Lead's runtime workspace directory; symlinks cannot
escape it. The plugin hashes their actual bytes and stores the lock for the Lead,
bound to its agent and workspace identities. A lock from another Lead is unusable.
The owner is still responsible for choosing the correct contract artifacts.

`action: "read"` returns the stored snapshot; `action: "unlock"` revokes it. A changed
or missing file requires a new lock. Creation, prompt admission and actual dispatch
check the current artifacts through the Overmind tools. The lock survives session
and plugin reloads in the plugin's seat state.

Recognized validation work marks its Peer `overmind.task.kind=test-generation`.
For briefs whose intent is implicit, set that label explicitly at creation.
Every later dispatch to that Peer requires the lock, including
briefs and attachments that omit test wording. Unlabelled briefs use a conservative
English/Vietnamese test-generation/TDD detector. This is not universal semantic
enforcement: implicit intentions or other languages need the explicit task label.
Running or reviewing existing checks alone on a review Peer does not require a lock.
Keep validation Peers scoped to that task; use a separate review Peer after revocation.

## Peer briefs

Implementation belongs to Peers. A Lead may change workspace files itself only up to
`LEAD_EDIT_LIMIT` per turn (`shared/detection.ts`: 1 file, 20 lines) and only while none of
its Peers is working; edits under `.overmind/` do not count. A free choice between doing
small work itself and delegating did not hold: Leads judged almost every task small and
stopped calling Peers. A read-only Lead was tried next and dropped, since trivial fixes then
cost a whole Peer. The Lead keeps its write tools and the sensor measures each turn instead
(see the anomaly sensor below). The Lead alone decides how to split the rest and sets each
Peer's `effort` by difficulty. The Supervisor states the outcome, not the staffing: a
Supervisor-set solo mode was removed after Supervisors kept switching it on for large
tasks, leaving the Lead to carry everything.

A Lead creates a Peer only with a structured `brief`: `role` (explore, write, review or
verify), `goal`, `hardConstraints` carried as given, `designChoices` open to challenge,
`owns` (required for write) and `doneWhen` with `correctness`, optional `architecture`,
one `output` and a countable `budget`. Overmind renders it as the Peer's first message;
`prompt` adds optional context. Explore, review and verify Peers are read-only by brief,
so the contract-lock test-generation check skips them. Follow-ups through
`send_agent_prompt` stay free text: a new task gets a new Peer.

## Dual-seat

A Lead facing a hard decision calls `dual_seat` with the question, two directions and
optional criteria. Overmind creates one Peer per direction, each briefed only on its own
direction, so neither anchors on the other. The research Peers may read and prototype
in a temporary directory but must not change the workspace: they run in parallel on one
checkout, and the chosen direction goes to an implementing Peer afterwards. This rule is
in the brief only; the Peer sandbox stays writable. The Relay holds the first result
until every direction has reported (an archived Peer counts as reported, without a
result), then sends the Lead one report asking it to converge on a decision. The Lead
card shows `DUAL · chờ n/2` while it waits. Direction B runs on Peer B when it is
configured; otherwise both run on Peer and the tool result says so.

## Dual review

Before calling a large change done, a Lead calls `dual_review` with the goal the work
serves. Overmind writes the working tree's diff against `base` (default `HEAD`, untracked
files included) to a new temporary directory, so writers can go on while both reviewers
read the same snapshot. One read-only Peer on Peer and one on Peer B get the same prompt:
the goal and the diff path, never how the work was built. The tool refuses when Peer B is
missing or runs the same model, or when there is no change. Both reviews come back in one
report with the merge rule: a finding both raise is accepted, a finding one raises is
checked against the code, a contradiction is settled with evidence. Read-only is in the
brief only, so the report asks the Lead to confirm `git status` afterwards.

## Task acceptance

A completed turn becomes `READY_FOR_REVIEW`; failed, canceled, or explicit `BLOCKED`/`NO-GO`
handbacks become `BLOCKED`. The Supervisor accepts its assigned Lead's stable handback against
scope and acceptance criteria already agreed in Human brainstorming. It gathers
missing evidence or reopens unmet work within that scope without asking for
repeat Human approval. Lead and Peer cannot self-accept through the review tool;
Peer evidence returns through the Lead's handback.

The Supervisor's `overmind_task_review` Overmind tool has three actions:

- `context`: read its existing Human messages, the Lead's agreement and turn ID.
- `agreement`: record `scope`, `acceptanceCriteria` and exact `humanQuotes` from
  that conversation, including the latest substantive Human input. Routine status
  questions and requests to continue do not invalidate the agreement. Recording consolidates
  existing agreement; it does not ask the Human to confirm it again.
- `review`: bind `agreementId`, `turnId`, `evidence` and a decision. `accepted`
  requires `scope=within_agreement` and one evidence-backed check for each exact
  criterion. `reopened` sends unmet work back within the same agreement.

Only a necessary change beyond the agreement uses `decision=needs_human`,
`scope=change_required` and `requestedChange`. The task becomes
`WAITING_FOR_HUMAN`; further Lead/Peer task dispatch is blocked until the Human
responds and the Supervisor reconciles that decision into the agreement. Agent
messages and completion notifications cannot stand in for Human input. A new
Human question alone is not approval to change scope; the Supervisor must read
and honor the actual decision, and retain the original scope if a change is denied.
Scope or criteria cannot be rewritten under the same Human conversation snapshot.

Reviews and agreements survive reload and bind the Supervisor, Lead, workspace,
completed turn and prompt identity. New task input invalidates old acceptance;
new substantive Human input must be reconciled before the next Supervisor review. The plugin
validates identity, quoted source messages and criterion coverage. Semantic
interpretation of the discussion and the quality of evidence remain the
Supervisor's responsibility; the tool does not prove those judgments correct.

The Human retains the task-card Nghiệm thu/Mở lại override with required evidence;
review cards identify Human or Supervisor and show pending scope changes.
Legacy DONE labels without evidence await review. Missing captured turn/prompt
identity requires updating the host and rerunning the task. Compact layouts omit
empty columns; schema-lock/TDD-proof chips stay hidden without corresponding proof.

Every Lead and Peer task is also written to `<project root>/.overmind/tasks.json`
at each turn boundary, review and archive. The project root is the workspace's
`projectRootPath`, so a task created in a worktree lands in the main checkout and
outlives both the agent and the worktree. The Command screen reads it for every
project Paseo lists and keeps archived tasks on the board, read-only and marked
`Đã archive · <project>`. The plugin writes `.overmind/.gitignore` (`*`) the first time
it creates the directory, so `.overmind/` stays out of git without editing the project's
own `.gitignore`. Delete that file if you want to commit the history.

## Workspace protocol

Each project's protocol is `<project root>/.overmind/WORKSPACE_PROTOCOL.md`. The plugin
creates it when a Supervisor creates a Lead and appends its absolute path to the Lead's
brief: a Lead in a worktree resolves its own root, which does not hold the main checkout's
ignored files. A hand-written root `WORKSPACE_PROTOCOL.md` seeds the new file once and is
never touched; edit the `.overmind` copy afterwards.

The file has two owners. `## Project rules` starts as a placeholder that the first Lead
replaces from repository evidence (verification commands, files agents must not change,
release steps) and later Leads correct. The block between the `overmind:learned` markers
is rewritten by the plugin from the Causal Notebook after every notebook write: one rule
per anti-pattern and mechanism whose Supervisor-confirmed protocol candidates span at
least two sessions. Each rule states the signal it must remove: that cause appearing in a
new session. When the cause comes back in two new sessions after adoption, the rule
retires and leaves the file, because the diagnosed mechanism did not stop it;
`causal_notebook_propose_protocol` lists retired rules so the Supervisor diagnoses a
different mechanism. A session counts as new when its notebook entry was created after
adoption, so a session already running at adoption can count. Edits inside the block are
lost; edits outside it survive. The plugin
writes nothing to the project until it has a Lead to brief or a rule to record.

Lead and Peer can still edit the whole file, since they keep file tools in the project.
The learned block recovers on the next notebook write; the project rules do not.

## Causal Notebook

The canonical key is `memory.causal_notebook`: `true` for Supervisor and `false`
for Lead/Peer. TOML uses `[memory] causal_notebook = true`; Codex config flags use
`-c memory.causal_notebook=true`; plugin environment uses that exact dotted key.
The old environment alias `MEMORY_CAUSAL_NOTEBOOK` is not read. The Supervisor
provider remains `overmind-supervisor`, independent of the selected model harness.

Supervisor receives a local `overmind_notebook` MCP server with three actions:

| Action                             | Purpose                                                                                                                                                                                               |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `causal_notebook_write`            | Record the target `workspace_id`, `session_id`, observation, structured evidence, suspected mechanism, impact, recommendation and `protocol_candidate`. `anti_pattern` supports exact type filtering. |
| `causal_notebook_read`             | Search the project of `workspace_id` by `anti_pattern` or case-insensitive `keyword`.                                                                                                                 |
| `causal_notebook_propose_protocol` | Sync the [workspace protocol](#workspace-protocol) now and list the learned rules for one `anti_pattern`. Rules also apply on every write; the name predates that.                                    |

Each project's notebook is a versioned Markdown/JSON snapshot at
`notebooks/<sha256 of the project root>.md` in the plugin state directory, not in
the project. Lead and Peer keep file tools in the project and no tool rule stops
`cat`, so a file there would be readable and editable by them. A pre-move
`<project>/.overmind/notebook.md` is imported on first read and deleted after the
next write. Moving the project root starts a new notebook; the old file stays in
place. `workspace_id` only picks the project, so a Supervisor anywhere can write to
any project it coordinates. Writes serialize, fsync and atomically replace the
file. Malformed files fail closed and retain their contents. Nothing is uploaded by the notebook.
The `src/modules/causal_notebook.ts` and `src/actions/notebook.ts` entries re-export
the server implementations because Paseo loads runtime modules from `server/`,
`shared/` and `client/` only.

The MCP capability is bound at session-open and rechecks the live Supervisor
provider on every request. Lead/Peer receive no notebook server and their skill
deny rules include `causal_notebook_*`, even with wildcard grants. Capability
bindings and the local port survive reload in
`~/.overmind/paseo-plugin/capabilities.json`; do not share that file. Stop another
runtime using the same state directory before starting a replacement. The state
directory is the trust boundary: an agent that reads it can impersonate any seat.

The `OVERMIND_EVENT_ALERT` sensor event sends raw signals to an ephemeral buffer while
Lead/Supervisor notices continue immediately. Only known causal anti-patterns qualify;
semantic/hybrid scores must meet both 0.80 and the configured sensor threshold. Encoder
fallbacks, routine transitions and provider/transport failures do not auto-write the Notebook.
The buffer holds at most 200 triggers, expires inactive items after 30 minutes, and coalesces
recurring signals in fixed 30-second windows. Single occurrences remain ephemeral unless
the Supervisor confirms them. Qualified pending recurrences flush on plugin shutdown.

Entries aggregate within a workspace/session by `triggerKey`; Supervisor writes can also
match a causal mechanism. Repeated delivery of one alert does not increase `occurrence_count`.
Each entry keeps the latest 20 occurrence IDs/timestamps; the live buffer remembers 200
delivery IDs per trigger. Very old replays outside those windows may count again. The
Supervisor confirms through `causal_notebook_write` using the source workspace/session,
`alert_id` and `triggerKey` from the notice's Notebook review context. Its diagnosis survives
later automatic updates. A protocol candidate requires two occurrences and explicit
Supervisor causal review; protocol proposals still require two distinct sessions.

New writes allow at most two sentences/600 characters each for observation and mechanism,
one sentence/300 characters for impact, two action bullets/400 characters for recommendation,
and 300 characters across five lines of evidence. Metadata is capped at 2,000 characters;
use source references instead of transcripts. Oversized manual writes are rejected, and
automatic evidence is truncated. Existing snapshots remain readable without migration or cleanup.

The Overmind Command screen has a read-only notebook list for every project, so
the owner can review entries without running a Supervisor session or any live seat. It reads the same file the MCP actions write, bypassing the Supervisor
check: that check keeps Lead and Peer agents out, not the person running the
daemon.

Each learned rule cites its source entry UUIDs. Reload the plugin, then recreate/reload
Supervisor sessions to receive the tools; existing notebook files remain available
across session resets.

The default semantic model is all-MiniLM-L6-v2 int8 on the host CPU. On first startup the plugin downloads its pinned model files from Hugging Face and verifies an embedding before reporting ready. Model weights are about 23 MB; the ONNX runtime and other dependencies use additional disk space. Files are cached under the user's `.cache/overmind-models` directory and retained across plugin updates. This small model is intended primarily for English output. Alternatively, use Ollama, list models installed on the host, select one and test embedding support.

JEV is a structured evaluator, separate from coding providers: TypeSafe, Gemini Decision 1, or SubQ Snap (`subq-snap-latest` on `api.subq.ai`, the same Decisions API as TypeSafe, with its own key). Test verifies the API key and evaluates a synthetic sample. Automatic JEV review is off by default. Enabling it sends the latest objective, bounded agent output and detected signals to the chosen evaluator when a candidate alert is found. Confidence and choice probability have independent thresholds. API keys stay in host-scoped plugin settings and are masked in the form.

Requires Paseo 0.13.2 or newer with plugins enabled. Plugins run as trusted code on the host. The plugin uses the provider accounts already configured in Paseo.
