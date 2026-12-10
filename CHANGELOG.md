# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

- `--deliver queue` gains the opt-in `--steer-if-gpt` (route (a)'s toolkit side). Without the flag
  every byte of every send route is unchanged. With it, a read-only send-time gate
  (`scripts/codex_ipc_steer.mjs gate`) marks the queued line
  `[ipc-steer] <T> read "<task>" and proceed` only for an active root whose one open turn T, on the
  database-designated page, runs a `gpt-` model under exactly the `openai` provider, with a `gpt-`
  next-turn model. Any other fact queues the unmarked line, envelope and `WAIT:` line and prints
  `STEER: not-eligible -- reason=<token>`. A marked task file asks for a final line
  `IPC-REPLY <dispatchId>`, and the `WAIT:` line carries the pre-enqueue boundary. The waiter's new
  `--steer-*` options report a `steer-delivery` diagnostic (`steered`, `queued`, `uncertain`,
  `not-seen` or `unknown`) and certify `done` only for the delivery's own completed turn with a
  reply that carries that line anywhere, so a trailer after it still counts. The App's
  dispatch-time steer is a separate App change.
- A queue dispatch's waiter now wakes a thread the App has not loaded. The App's queue service
  starts items only on loaded threads, so after an App start or an idle unload a queued item waited
  until someone opened the chat. With `--queue-id` and a positive budget (the printed `WAIT:` line),
  an item still queued 12 s after it was queued, with no turn carrying the dispatch, gets one run of
  the new `scripts/codex_ipc_wake.ps1`. On Windows and for an alternate intended host only, it
  starts the running App's own executable with the App's `--user-data-dir`, `--single-argument` and
  `codex://threads/wake/<uuid>` last, hidden, with `CODEX_ELECTRON_USER_DATA_PATH` and the intended
  runtime as `CODEX_CLI_PATH`; Electron's single-instance lock forwards it to the running App, which
  resumes the thread in the background when its queue is non-empty. It never uses OS protocol
  activation and never kills a process. Every guard must pass or nothing is launched: alternate host
  with an existing executable, Medium caller integrity, no Store package process, exactly one root
  App process from that executable, its `lockfile` present, and the root responding. After the
  launch it checks exit code 0, an unchanged root PID and no Store package process. The waiter
  reports `wake-skipped`, `wake-attempted`, `wake-result` and `wake-no-effect` (still queued 15 s
  after the wake) as non-terminal diagnostics; the token and exit code are unchanged, and
  `queued-not-started` still follows. `--no-wake` opts out, a single-shot wait never wakes, and a
  handoff run with `--intended-host` passes that value to the waiter. Queue mode still refuses
  `--autoload` and the foreground flags.
- The `router-absent` refusal of a proven 26.1117+ host now points to queue delivery. One
  `QUEUE-HINT:` line follows its `RESULT:` line. When the host policy resolved `intendedRuntime`,
  which queue delivery needs, it says to re-send the handoff with `--deliver queue` instead of
  pasting, for a loaded, idle target, and never to paste that pickup line afterwards, because the
  re-send writes a new envelope. Otherwise it names the runtime status (`missing`, `ambiguous` or
  `not reported`) and points to the pickup line. A host of unknown version, whose `router-absent`
  comes from the client's connect phase, gets no hint. The `RESULT:` line, exit codes and pickup
  line are unchanged.
- Live `--ipc` no longer prints "Injecting pickup line ... via IPC router..." before a send-gate
  refusal. The progress line is printed only once the gate has passed, and it now reads
  `Attempting live delivery into Desktop thread <uuid> via the IPC router...`, which also holds
  when the client then finds no router pipe.
- Added runtime queue delivery, `handoff_to_codex.sh --ipc <uuid> --deliver queue`, the
  recommended thread-bound path on Codex Desktop 26.1117+, which serves no IPC router. After the
  usual envelope, target inspection and shared send gate, the intended host's own runtime runs
  `queue --thread <uuid> --message <pickup line>` once (no shell, `--resume`, `--remote` or `-c`;
  `CODEX_IPC_QUEUE_TIMEOUT_MS`, default 30000), and the App starts the item as a user turn when the
  thread is loaded and idle. The host policy now reports that runtime as `intendedRuntime`
  (`resolved`, `missing`, `ambiguous` or `not-evaluated`), from the app-server it already proves
  under the one intended GUI, directly or through the NodeService utility child; `codex` on PATH is
  never used, so no other build touches the App's state databases. Preflight also refuses a
  `CODEX_HOME` other than the inspected home and a home without `queue_1.sqlite`. Only the
  runtime's exact `Queued message <id> for thread <target>.` is success:
  `RESULT: queued -- reason=runtime-accepted -- confirmation=pending -- queueId=<id>` plus the WAIT
  line with `--queue-id`. A refusal before the run is `queue-unavailable` with
  `confirmation=not-attempted` and the pickup line; any other outcome after the runtime ran is
  `failed-closed` with `confirmation=unknown`, no pickup and no WAIT. The queue never steers, and an
  unloaded or interrupted thread keeps the item until it is opened. Default delivery and plain
  `--ipc` are unchanged.
- The waiter takes an opt-in `--queue-id <uuid>` (and `--queue-db` / `CODEX_IPC_QUEUE_DB`). It
  reads the runtime queue store read-only, through the new `codex_ipc_queue.mjs` so the waiter
  stays free of `node:sqlite`, and prints one non-terminal `queued-not-started` diagnostic as soon
  as the item has been queued for 30 s with no turn carrying the dispatch. Tokens and exit codes are
  unchanged.
- Added an explicit, optional Windows SQLite reader for the inspector, snapshot and locator.
  `CODEX_IPC_SQLITE_READER` selects one reviewed Python/SQLite runtime by identity; Node's
  `node:sqlite` remains the default, and a selected reader never falls back. The reader runs
  fixed read-only operations, refuses missing, ownerless or invalid WAL state, and bounds its
  run time, output and failure diagnostics. Revalidation checks the selected reader and keeps
  complete inspector output.
- Host policy accepts an app-server started by the intended GUI's Electron Node utility process,
  and the `--__codex-windows-mxc` sandbox helper, as runtime children, not second Desktop hosts.
  The utility process (`node.mojom.NodeService`) must run the GUI's own executable and be
  launched directly by the GUI. It is the only GUI-named process allowed between the GUI and its
  runtime; the runtime's descendants keep the existing ancestry rules. A second GUI, an
  unreadable identity, or unproven ancestry still refuses with `other-desktop-host-running` or
  `host-inventory-incomplete`.
- The rollout reader recognizes zstd-archived pages (`*.jsonl.zst`) during discovery. They are
  never record sources or locate candidates. An archived legacy page cannot supersede the bound
  page and is skipped, as its `.jsonl` form is. An archived paginated page's header is read for
  the successor veto. An unreadable page, or a runtime without zstd, keeps the page unproven.
- The reader admits two settings-only response items found by a 2026-11-23 corpus census,
  `configuration_update` and the developer-role `additional_tools`, with exactly their observed
  payload keys. `retained_context/native_steer_ownership` and every other shape remain schema
  drift.
- Added reasoning (thinking) visibility. The inspector's default output carries
  `rollout.primary.reasoning` (thread-activity/1): the latest turn's recorded reasoning in full,
  with headlines, no per-item cap unless asked, a paging safety limit, an untrusted label and encrypted-only counts; `--turns N`, `--turn`,
  `--all-turns` and `--reasoning headline|none` change it. The reply viewer prints a labelled
  section of each dispatch's own turn after the body. Waiter, harvester, reader, completion
  certification and marker binding are unchanged; `recentItems` and `--summary` are unchanged.
- A bound rollout page that grows after a certifying read is now a stale snapshot, not lost
  authority. Same-identity growth whose old end is still a record boundary makes the page
  assessor report `stale` (`page-snapshot-stale`, `bound-page-grew`) after the successor scan.
  The waiter and the post-send observer keep polling and never certify or confirm on it; the
  harvester reports `pending`. A shrink, a rewritten end, a successor page or an identity change
  stays unproven. Previously a page appended mid-turn ended the wait as `unavailable`.
- The session inspector's own sessions-root scan skips zstd-archived pages (`*.jsonl.zst`), as
  the reader's discovery does, so an archived sibling no longer leaves the candidate set
  unresolved when no database-designated page exists. A `.zst` name the archive grammar rejects
  is still flagged.
- Live `--ipc` reports a missing Desktop router as pre-write non-admission. Codex Desktop 26.1117
  serves no `\\.\pipe\codex-ipc` (the router was removed upstream after 26.1111). The client
  lists the Windows pipe namespace before connecting and reports a missing pipe, or any other
  connect-phase failure, as a structured `phase: "connect"` result with no sent requests. The
  wrapper maps that exact structure to `gui-unowned -- reason=router-absent|router-unreachable --
  confirmation=not-attempted` and prints the pickup line; previously it reported
  `failed-closed -- reason=router-pipe-failure -- confirmation=unknown` with no pickup. The
  method-version fixture records the 26.1117.4957.0 observation.
- Added `--reply-mode file|final-message` for `--ipc` dispatches (default `file`, explicit only).
  `final-message` is for a lane that cannot write the transport root: the envelope says
  `Reply mode: final-message.`, names no reply file and asks for the full result in the final
  agent message, which the `--accept-rollout-fallback` waiter certifies and the viewer renders.
  The default envelope is byte-for-byte unchanged. The reply viewer's footer no longer counts a
  dispatch it rendered as `source=rollout-fallback` as awaiting a primary reply file; it reports
  those separately.
- Rollout-only replies can be kept beside their envelope, because Codex compresses inactive pages
  to `.jsonl.zst` and archived pages are never read as records. `codex_ipc_reply_harvest.mjs
  --materialize`, and the waiter's opt-in `--materialize-reply` (now in the printed `WAIT:` line),
  write a certified rollout-fallback body as `<dispatch>.reply.rollout.md` with
  `<dispatch>.reply.rollout.json` provenance. They never write or replace `<dispatch>.reply.md`,
  never overwrite (an exclusively created temp file is hard-linked into place), and refuse when a
  primary or a copy exists, there is no task envelope, the dispatch id is reused, or the body is
  uncertified or over 4 MiB. The viewer shows the copy as `source=rollout-materialized`, keeps its
  supersession check while the rollout is readable, and counts it as answered; the retention sweep
  treats it like a reply. The viewer and the flagless waiter still write nothing.
- A live `--ipc` send to a proven Codex Desktop 26.1117+ host is refused before the client runs,
  with zero pipe contact. These builds serve no router, so a process serving
  `\\.\pipe\codex-ipc` on such a host is not the Desktop's. The host policy now emits
  `intendedHostVersion` (from the intended GUI's `resources\owl-app.ini` `AppVersion`, else its
  Store package folder name) and `routerExpected` (`false` from 26.1117, `true` before, `null`
  when unknown). On `false` the send gate reports `gui-unowned -- reason=router-absent --
  confirmation=not-attempted` with the pickup line; a malformed expectation fails closed as
  `host-policy-invalid`, and an unknown version keeps the client's connect-phase handling. The
  docs note that on 26.1117+ the pipe's absence and the probe's `connect ENOENT` are expected.

## [0.1.14] — 2026-10-03

- Rebound release manifests to the current runtime and installed roots. Clean installs
  require no residue exceptions; retained overlay residue still requires the exact declared set.
  All three installed-root manifests must include every required runtime path.

- Preserved complete write-proof snapshots beyond the default subprocess output buffer,
  keeping the full thread hash comparison and existing snapshot timeout. Other subprocess
  captures retain their default limits; a hermetic large-population case covers both captures.
- Bound Windows gate ownership to creation identities sampled around PRE mapping reads,
  retaining start-time diagnostics without treating boot-relative ticks as identity.
  A missing POST retains earlier ownership only with matching nondefunct PS/PRE mappings
  and the same native identity in both snapshots. DEAD, remapped missing endpoints and
  unbracketed mappings remain refused; runner and enumeration-owner paths stay strict.
  Fail-closed ancestry and limits remain.
  Settled exec remaps use only bracket-certified PRE identities; old PS aliases stay uncertain.
  Cleanup acquires a retained handle before identity checks or termination. An exit
  reported by .NET during acquisition is accepted without reopening the PID; an
  access-denied kill is accepted only when that same handle confirms exit. Failure
  diagnostics name the captured identity; hermetic cases retain live/unknown refusals.
  Windows startup reuses the certified identity-pin snapshot for its diagnostic Node
  count; all later samples remain fresh and every limit is unchanged.
- Encoded standalone host-policy JSON as UTF-8 so redirected Windows output preserves
  non-ASCII descriptor paths without depending on the console code page.
- Omitted runtime protocol-registration candidate probes. Effective-handler authority remains
  unqualified and real activation still refuses; hermetic mocks retain activation decision coverage.
- Preserved an already evaluated WAIT pending result at budget expiry without a redundant
  page assessment or reply read. Required page-authority checks still refuse on deadline;
  deterministic tests distinguish that refusal from ordinary pending expiry.
- Suppressed thread-bound pickup and WAIT on early foreground-policy/Node refusals and unsafe
  target inspection. Envelopes and known-parent guidance remain available; eligible-target host
  refusal and exact no-client recovery still print one safe pickup for the intended host.
  Composed fixtures cover real multi-page observation and printed-WAIT pending correlation,
  plus Windows DryRun helper refusals after an eligible no-client send sees changed inventory.
- Passed inspector sessions-root scope alongside its designated page to observer and WAIT.
  External pages require their containing sessions root; observer flags override environment
  aliases and recursive supersession checks retain coverage across date directories.

- Required backend role and GUI ancestry evidence before exempting resource or Electron
  processes from the host inventory. Cyclic, broken, unreadable and orphan backend chains
  refuse, including lone backend claims under a package root. Plain renamed package GUIs
  remain supported; typed children of an unproven renamed GUI conservatively refuse.
- Recognized bare and JSON-quoted native `cli`, `vscode`, `exec`, and `mcp` session sources and the
  exact `agent_created_thread` root declaration. All existing parent, spawn-edge, agent-metadata,
  rollout, and database contradictions still veto root admission. Internal sources, unknown JSON
  strings/objects, other feature declarations, and encoded JSON null now refuse; SQL-null legacy
  behavior is preserved. Locator hints and hermetic full/summary classification tests agree.
- Made standalone host-policy and activation-helper calls honor the public `~/.claude/ipc`
  descriptor default when no root flag or environment override is present. Empty environment roots
  fall back consistently, explicit blank roots refuse, and the matrix now proves the early mock
  guard structurally without ever invoking the real helper outside `-DryRun`.
- Bound external native helper classification to an intended GUI's direct `app-server` runtime.
  Complete leading `-c`/`--config key=value` pairs precede the exact role; descendant `app-server`,
  `exec-server`, and `sandbox` helpers require the same runtime and proven readable, acyclic ancestry.
  Unknown prefixes, executable mismatches, broken ancestry, and nested second GUIs still refuse.
  Foreground mocks now require `-DryRun`; host-policy and
  activation refusals use the stable `gui-unowned` category; target parents and bounded host
  inventory projections remain visible without command lines. Contract and hermetic matrix tests
  pin the refusal vocabulary, revalidation projection, and known negative shapes.
- Kept continuation turns isolated from the dispatch they follow: a marker inside an already-open
  turn retains that turn's boundary, and an immediate unmarked continuation cannot replace its
  terminal or supply its missing body. Added privacy-bounded `turn-error` and `turn-model-state`
  diagnostics without adding waiter tokens or changing reply precedence.
- Added narrow local-path aliases for inspector, waiter, and observer inputs while retaining the
  harvester's existing aliases. Explicit flags win over nonempty environment values, which win
  over the unchanged defaults; the aliases do not establish page or owner authority.
- Added thread-bound manual delivery with `--ipc <uuid> --deliver manual`. It writes the ordinary
  correlated envelope, reuses the mandatory read-only target inspection, and prints pickup plus a
  bound `WAIT:` command before exiting without host policy, PowerShell, pipe, observer, or opener
  contact. Unsafe targets retain the envelope but receive a fixed refusal and no actionable pickup.
  Hermetic tests cover safe preparation, every refusal class, conflicting live-only flags, unknown
  rollout-page guidance, and sandboxed rollout fallback with live-effect tripwires.
- Bound wrapper, observer, waiter, harvester, and reply-viewer fallback to the inspector's
  database-designated physical rollout page. One shared SQLite-free assessor now detects a direct
  paginated successor and fails closed with fixed diagnostics; consumers never auto-hop or stitch
  records across pages. Hermetic multi-page fixtures cover both superseded and unproven lineage.
- Made payload goal setup explicit. Ordinary file-drop and live-wrapper payloads no longer ask the
  receiver to set `/goal`; `--request-goal` restores the former instruction for an operator who
  deliberately wants it. The committed payload example and both carrier tests cover the default
  and opt-in forms. Agent guidance now assigns Desktop host lifecycle to the operator, prohibits
  agent-opened protocol links and direct client sends, and documents manual pickup for a
  goal-driven thread without waiting for a closed-turn gap.
- Added a shared, read-only Desktop host policy for the maintained wrapper. Every initial send and
  retry now requires a complete inventory with exactly one intended GUI host and no other GUI host;
  configuration resolves per field as wrapper flag, environment, transport-root descriptor, then
  default (`autoload=off`, intended host `package`), while every present layer is still validated.
  Alternate hosts can receive an eligible explicit send but are never package-protocol activated.
  Package activation is separately opt-in and rechecked immediately before launch. The current
  real-machine package-update and effective-handler readers intentionally remain unqualified, so
  real activation refuses until positive authorities replace those unknowns; hermetic DryRun tests
  cover the decision matrix without opening the protocol or changing application state.
- Added one common read-only target inspection before the maintained wrapper's first live attempt.
  It reuses that snapshot across guarded recovery and refuses missing, archived, non-root,
  empty-model, malformed, contradictory, or ambiguous targets before host policy or pipe contact.
  Explicit sub-agent and guardian-review evidence is non-root; known parents are reported. Legacy
  null-source rows continue only as warned `legacy-root-assumed` targets when every available
  child indicator is absent. The locator marks root/non-root/legacy candidates without becoming
  send authority. Direct-client `--model` and `--effort` values now require nonempty trimmed
  text and `--ack-thread-settings-change`, because either persists as stored-thread settings.
  Hermetic inspector, wrapper, and client-argument tests cover the new refusal and acknowledgement
  paths.
- Hardened the hermetic test and release harness: top-level temporary roots now
  fail closed before derived writes, wrapper fixtures resolve only their owned
  Node/PowerShell/Codex stubs, inherited Git routing and trace variables are
  removed before fixture and outer-gate Git operations, and localhost UNC
  probes require an explicit test-only opt-in. The text gate's direct Git child
  now uses the same sanitized environment as its other Git operations.
- The public-safety structural traversal now prunes only the selected checkout's
  `.git` metadata and nested `worktrees` directory. A checkout located beneath a
  parent `worktrees` directory is therefore scanned, and the gate fails closed
  unless it enumerates both the checkout root and its own scanner file.

## [0.1.14 preparation] — 2026-09-12

v0.1.14 includes the rollout parser/correlation repair and the version-2 Codex Desktop transport repair. On 2026-09-12, one independently adjudicated wrapper dispatch from the merged primary checkout on Codex Desktop 26.908.4834.0 used autoload plus foreground switch, reached its named dispatch turn's terminal completion, and returned the dispatch-correlated reply on the first printed path. This is one recorded wrapper result on that build. A retained-file metadata census with cutoff 2026-09-12T04:36:57.599666Z covered 7,017 physical rollout files and 7,005 initial session IDs; 1,473 files declared a fork, of which 1,458 declared both an ordinal boundary and a first-record ordinal, 14 declared the ordinal without the boundary, and one declared neither. These are first-record shape counts, not producer-frequency estimates, validated lineage counts, or reader-certification results. Record-owner integrity remains enforced. The earlier dated fork findings remain historical evidence; this census does not establish why retained shapes differ. Normal installed /ipc acceptance, broad Desktop/build/model compatibility, repeatability, automatic exactly-once execution, and production-broker reliability are not established. The live capture did not preserve literal wrapper/waiter argv or exercise the requested 15-minute/two-hour polling cadence. A goal-continuation turn followed the completed dispatch turn and wrote no second reply. Propagation and normal installed-route acceptance remain separate steps.

- The generated handoff payload and its committed example under `skills/ipc/examples/` now instruct
  the receiver to finish and inspect the complete result before a separate, single reply-write
  attempt, never to combine result production with the reply write in one command, and to claim a
  denied write only from the literal error returned by that write: a calculation,
  command-construction or parse failure is reported as its actual failure, and empty or missing
  output is never evidence of a denial. `SKILL.md`'s completion-contract summary and its
  thread-settings sentence now match `references/handoff-template.md` and the version-2 override
  documentation. Prompted by the 2026-09-08 candidate check, in which a receiver that fused compute
  and reply write into one malformed command returned an unsupported denial and no result.
- Seven CLI entrypoints (`codex_ipc_client.mjs`, `codex_ipc_reply_harvest.mjs`,
  `codex_ipc_rollout_observe.mjs`, `codex_ipc_wait.mjs`, `codex_ipc_write_proof.mjs`,
  `tests/check_text_integrity.mjs`, `tests/check_docs_quality.mjs`) now decide whether they are the
  main module by comparing native physical paths (`realpathSync.native`) instead of lexical path
  spellings. Previously a launch through a directory-junction or symlink ancestor could skip the
  command body and exit 0 with no output while imports stayed inert. The repaired predicate runs the
  command from physical and aliased paths, keeps ordinary, eval and stdin imports inert, matches
  only exact eval flags (so `-expose-gc` still runs), and turns a failed path resolution into an
  explicit error exit. Latent rather than observed on the development host (no reparse points in
  the measured topology); covered by a process matrix in `tests/test_router_contract.sh` and
  regression blocks in the two checkers.
- IPC send and recovery paths now normalize UUID inputs, classify client and inspector results from
  exact structured fields, and keep ambiguous post-attempt outcomes non-retryable. Negative bounded
  inspection is diagnostic only: it cannot prove non-admission or authorize a resend.
- Rollout-derived observation and completion now bind physical owner/path identity, fork scope,
  consumed cursor bytes/state, semantic roles, dispatch marker, turn, terminal body, and schema
  integrity. Duplicate dispatch IDs, stale or conflicting reply evidence, untrusted target-to-rollout
  remaps, and unsupported pagination/alias ambiguity fail visibly instead of borrowing completion.
  Multiple distinct final records certify only when one nonempty terminal body copy matches exactly
  one final; missing or nonmatching terminal evidence remains unavailable.
- Unknown `item_completed` item classes are now inert but logged instead of poisoning their turn.
  A class outside the named set is never promoted, never exposes text/phase/role, is never retained
  for correlation, and emits an `unknown-item-class` diagnostic naming the class. Four conditions
  still fail the record closed as `schema-drift`, which now names the class in `itemType`: the item
  carries a body- or role-bearing field (`content`, `text`, `phase`, `role`); the record's outer
  identity is invalid; the item names no class at all, or names one that is not a string; or the
  class is only a case or separator variant of a named class, such as `agent_message` or
  `agentmessage` for `AgentMessage`, which is a producer mis-spelling rather than a new class.
  `FunctionCallOutput` - written whenever a thread uses the app's own thread-delegation tool - and
  `Plan` are named explicitly in the inert set. The named set is pinned to a dated corpus census
  re-derived at each release cut: 6,145 retained rollout files carrying 88,498 `item_completed`
  records in exactly thirteen classes, measured 2026-09-03T02:42:28Z. Previously any unnamed class
  made its whole turn ambiguous, so an ordinary working thread that had delegated could not be
  observed, waited on, harvested, or dispatched to, despite a real `task_complete` carrying a
  non-empty final body.
- `token_usage_record` is now a named inert envelope, and an unknown typeless envelope no longer
  poisons its turn. The producer writes `token_usage_record` as a top-level envelope with no
  `payload.type` at all, carrying per-turn and per-thread token accounting and no body; both the
  shipped and the previous candidate reader treated it as an unknown envelope/payload pair, so an
  ordinary completed turn read `ambiguous` on the producer version now in use. Generalising the
  same shape, a top-level record whose envelope type is outside the named set and which declares
  no `payload.type` is now inert but logged, emitting an `unknown-envelope-type` diagnostic naming
  the type once per occurrence. Six conditions still fail such a record closed as `schema-drift`:
  the record names no envelope type or names one that is not a string; its payload is present but
  is not a plain object; the payload declares a `type` key, which makes the record an unknown
  *pair* rather than an unknown envelope; the payload carries an `item`; the payload carries
  `content`, `text`, `message`, `last_agent_message`, `phase` or `role`; or the record's owner
  identity is invalid. The last two body keys are the ones the reader itself would read - a body
  under `message` through `textFromAllowedFields`, a terminal body under `last_agent_message`
  through the projection every normalized record carries - so an admitted envelope exposes no
  text, role, phase or final body by construction rather than by a downstream guard. The
  named envelope set is pinned to a dated corpus census re-derived at each release cut: 6,176 of
  6,188 retained rollout files (the twelve above 150 MB excluded) and 17,150,905,722 bytes,
  6,479,880 records in exactly eight envelope types, measured 2026-09-03T22:08:25Z.
  `token_usage_record` was the only unnamed typeless envelope in that census - 1,368 records
  across 42 files, first written by Codex CLI `0.147.0-alpha.6.6` on 2026-08-13 and again by
  `0.148.0-alpha.9` on 2026-08-19, then absent from every `0.149`-`0.152` rollout, and written
  again by `0.153.0-alpha.5` and `0.153.0` - so naming it and adding the forward rule changes no
  other retained rollout's verdict.
- The fork ordinal contract applies only where the producer declares it. A rollout whose first
  record carries `forked_from_id` with neither `subagent_history_start_ordinal` nor a top-level
  `ordinal` declares no ordinal stream, so that declaration is read under the unforked contract.
  Other identity, schema and lifecycle checks still apply. A first record declaring an `ordinal`
  while omitting the boundary field still fails closed; the declared-contract checks are unchanged.
  **Historical measurements:** the 2026-09-03T02:42:28Z record counted 1,200 no-boundary/no-ordinal
  forks among 1,390 fork files and 6,145 retained files, including nine files labelled
  `0.151.0-alpha.7.2` from 2026-09-01 and one labelled `0.153.0-alpha.5` from 2026-09-03. The earlier
  observer, waiter, harvest and write-proof paths reported unavailable or ambiguous on that class.
  A separate reader comparison recorded at 2026-09-03T21:14Z described seventeen inherited-owner
  regressions: eight dated 2026-04 through 2026-08 and nine dated 2026-09-01. These are preserved
  dated findings, not a current census or a measurement repeated for this release.
  **Drafting-time census, cutoff 2026-09-12T04:36:57.599666Z:** a read-only streaming scan of active
  and archived retained-session stores covered 7,017 physical files, 7,005 initial session IDs,
  and 4,910,419 timestamp-admitted records, with 51 later records excluded. There was no file-size
  exclusion and no read, JSON parse, or timestamp error. The 1,473 fork files declared these first-
  record shapes: both boundary and ordinal, 1,458; ordinal without boundary, 14; neither, one;
  boundary without ordinal, zero. The one neither-field file has initial producer label `0.144.2`
  and no explicit record-owner carrier. No file in that shape matched the earlier foreign-owner
  predicate at this cutoff. This does not establish that the old findings were false or that a
  migration or repair removed them. First-record producer labels do not identify the producer of
  every inherited record. Counts are retained-file observations, not rates or compatibility
  results. Record-owner integrity is not relaxed; the census does not certify lineage, complete
  turns, or reader verdicts.
- A turn the boundary machine did not close can no longer be projected complete or certifiable. The
  dispatch projection now applies the marker proof's own predicate: a snapshot carrying a terminal
  but not `closed` returns unavailable with the snapshot's diagnostics. Previously a malformed line
  arriving while no turn was open opened a turn whose integrity window was too narrow to see that
  parse error, so a turn-less `task_complete` could serve a body as certified while the activity
  projection of the same parse reported `ambiguous`.
- When the terminal body copy resolves several distinct final bodies to one, the resolution is now
  disclosed instead of erased: `finalMessageCount` reports the true number of distinct logical
  finals, and the certifying path emits a `terminal-copy-disambiguated` diagnostic carrying the
  terminal line, the turn id and that count, and no body text. `multiple-final-message-bodies`
  stays reserved for turns that refuse. Selection itself is unchanged.
- The wrapper's live-failure branches now print the router's own response in full instead of the
  first twenty lines of the client document. The client pretty-prints `response` after the echoed
  request, so the previous clip ended inside the request echo and never showed why a send failed.
  The echoed request, which carries the dispatch transport path and task text, is deliberately not
  printed.
- `codex_ipc_write_proof.mjs` now projects the router's structured follower-response error token
  as `send.responseError` (`null` when absent) beside `send.responseType` in the live proof
  receipt. Previously only the harness's 500-character clipped command summary reached the
  receipt, so a router error such as `no-client-found` could be unrecoverable after the fact.
  Diagnostic projection only: send, certification, polling, and no-resend behavior are unchanged.
- The Codex Desktop follower wire contract is repaired. `thread-follower-start-turn` is now sent at
  protocol version 2 with `params.turnStart = {request:{threadId,turnTrigger,input}}` - previously
  version 1 with `params.turnStartParams` - carrying no frame-level `hostId` key and no
  `turnStart.context`. `request.threadId` repeats `params.conversationId`, which the app requires.
  The shape was derived read-only from the installed Desktop bundle at build `26.901.1978.0`
  (`app.asar` SHA-256 `09c7ef96...95183d`), never guessed, and **re-verified unchanged against its
  successor build `26.901.2854.0`** (`app.asar` SHA-256 `a09cab16...34f66f`) at
  2026-09-03T22:18:50.443Z, after the Desktop updated some six hours later: the method-version
  table is identical entry for entry, the payload key, the thread-identity check and the `hostId`
  version rule are all unchanged, and the main bundle member carrying the table is byte-identical
  across the update. It was **re-verified unchanged again against the next build
  `26.901.4073.0`** (`app.asar` SHA-256 `689a59ec...90b23e`) at 2026-09-05T02:33:11.490Z, read from
  the archive of the build then both installed and running: the same four facts hold, and this time
  both members carrying them were replaced, with the facts unchanged within them.
  Read-only re-derivation on **`26.901.6511.0`** (`app.asar` SHA-256 `e75bae2b...d659e`),
  rebound to the installed and running build on 2026-09-08, preserves the examined wire behavior
  but identifies a **changed conditional admission guard**: the app's Daybreak pre-start guard
  (user-facing message "Turn off Daybreak or choose another model to continue", preserved in the
  fixture) rejects when the effective model is `gpt-6-astra` or `gpt-6-astra-wm` and the effective
  program is non-null and unequal to `standard`. Model selection uses prepared collaboration
  settings, then the prepared request model, then the conversation's latest model; the app's
  program resolver takes precedence over the request's `cyberAccessProgram`. Omission can inherit
  settings and does not force `standard`; `cyberAccessProgram` is distinct from `serviceTier`.
  A missing/null program does not trigger this particular guard, which does not prove admission.
  Calibration datum: on 2026-09-07 a `gpt-6-astra` thread at `ultra` reasoning effort on this build
  (bound by the rollout's CLI version and the install timeline, not by a dispatch-time package
  read) admitted a wrapper dispatch from the pre-repair candidate (`8f78a413`) and ran to
  `task_complete`, consistent with a null or `standard` program; whether a router-initiated
  follower start-turn traverses this composer callback at all remains undetermined.
  The fixture preserves earlier build evidence and appends archive/member identities, byte
  anchors, the changed guard and its bounded static comparison. Client wire values and runtime
  behavior are unchanged by this qualification update; it supplies no new live-acceptance proof.
  The method-version table it came from is
  checked in under `tests/fixtures/` with the archive and member digests, and
  `tests/test_router_contract.sh` now derives its expectation from that table and fails when the
  table drifts, instead of pinning the constants. The previous shape was rejected at discovery,
  before ownership was evaluated, and the router masks that and eight other distinct causes behind
  the single token `no-client-found`. Under the new payload the app actually reads
  `request.model`/`request.effort`/`request.cwd`, and model and effort rewrite the target thread's
  stored settings, so the client still omits all three unless the operator passes them; a
  `--turn-trigger` flag selects the provenance label, defaulting to the app's own literal for a
  tool delivering a message into an existing thread. **Live status, with separate evidence dates.
  (1) On 2026-09-05, a direct write-proof run from a working tree of this branch was accepted by
  Codex Desktop `26.901.4073.0`, started a real turn, and bound proof to that returned turn ID.
  (2) The wrapper run from that working tree on the same date delivered into a renderer-owned
  thread; that particular trial did not exercise autoload, foreground switch or deep linking.
  (3) On 2026-09-12, the merged-primary Step 16b wrapper trial on `26.908.4834.0` was independently
  adjudicated PASS: one authorized dispatch used autoload plus foreground switch, reached the named
  dispatch turn's terminal completion, and returned the correlated reply on the first printed path.
  This supersedes the prior statement that merged-primary Step 16b had not run, and proves only
  that single captured wrapper result on that build. It does not transfer this proof to 6511 or
  any other build, and the candidate-only 6511 trials remain separately described below.
  (4) Normal installed `/ipc` acceptance is not established. The installed version-1 attempt on
  2026-09-05 returned `gui-unowned`, `autoload-incomplete`, `confirmation=not-attempted`, with the
  sampled rollout unchanged; those observations alone did not prove non-admission or authorize
  reuse. Merging or reconciling the primary checkout does not propagate installed clients.
  Propagation and owner-initiated normal installed acceptance remain separate.**
- `codex_ipc_owner_probe.mjs` is retired and inert. It sent a version-1 follower start-turn at a
  synthetic sentinel thread and read `no-client-found` as evidence that the follower route is
  reachable from an external client. That inference never held and cannot hold now: the router
  matches the per-method protocol version exactly during client discovery, before ownership is
  evaluated, so the probe's own frame was refused on the way in, and the same token stands for at
  least nine distinct causes. Its safety also rested on the sentinel thread being unowned, which is
  a property of the host rather than of the tool. The file stays in place - the required-file
  contracts in the contract audit and the revalidator depend on it - and now explains its own
  retirement and names the read-only tools that answer real questions. It opens no pipe and sends
  nothing on any argument.
- The skill no longer claims that the router ignores a model override. That 2026-07-10 observation
  described the `turnStartParams` payload the app has stopped reading; under the version-2
  `params.turnStart` payload the app reads `request.model` and `request.effort` and writes them
  back as the thread's stored model and reasoning effort. The rule is unchanged - a dispatch never
  alters the target thread's model, reasoning, sandbox or approval settings - but it is now stated
  as what it is: enforced by omission rather than by the protocol. Neither the wrapper nor the
  write-proof harness passes those flags, and the client omits them unless an operator supplies
  them.
- The qualification described by the earlier offline-only note used sanitized hermetic tests and
  offline gates. Historical candidate live trials remain separately described. The 2026-09-12
  merged-primary wrapper evidence and its limits are stated above; it does not establish
  installed-root propagation or normal installed `/ipc` acceptance.
- Documentation and repository gates enforce the UTF-8/LF text policy and documentation
  contracts. Intentional Unicode is retained. Those documentation/gate changes did not change
  primary dispatch behavior, perform a live proof, or establish installed propagation.
- **Subsequent candidate-only live evidence on 2026-09-08 UTC.** At exact source base
  `1731a824850c1077fade0f58bdfff8d125007b53`, three wrapper invocations, each into an owner-named
  target thread, on Codex Desktop `26.901.6511.0` reached `gpt-5.6-luna` threads at medium
  reasoning. A was received and reached its terminal turn, but failed substantive-answer
  acceptance; a planned B was not run because its prerequisite, A, had failed. C's separate reply
  write returned actual `EPERM`, and the complete canonical result was recovered through the
  rollout fallback. D wrote the exact 178-byte primary reply in a writable isolated transport
  root. The wrapper does not emit successful raw router JSON, so none was captured. This is
  candidate-wrapper evidence only: it is not normal installed `/ipc` acceptance or the merged-
  primary Step 16b smoke, and it establishes neither repeatability nor model generalization.
- Current recovery documentation supersedes older dated shorthand that described a blocked reply
  as recovered through `codex_ipc_wait --accept-rollout-fallback`. The waiter certifies
  named-dispatch completion and `replySource=rollout-fallback` but intentionally emits no body;
  the existing read-only dual-source `scripts/codex_ipc_replies.sh` viewer retrieves and renders
  it. Display is capped at 4096 bytes by default; if truncation is reported, rerun with a
  sufficient `--max-bytes`. The one-attempt, no-substitute, no-resend producer protocol,
  delivery/refusal behavior, and waiter/viewer recovery-tool control flow are unchanged;
  generated payload guidance bytes intentionally change, and older release entries remain as
  historical context.
- Public-readiness hardening makes the repository safety scan fail closed, documents private
  vulnerability reporting, and runs CI with read-only permissions and commit-pinned official
  actions.
- Corrected SECURITY.md Reporting instructions for the public repository and its enabled GitHub
  Private Vulnerability Reporting route; removed the obsolete private-repository transition text.
- Before public visibility, Git object history and annotated tags were re-created to remove
  personal mailbox metadata. Release names and content intent remain unchanged, but commit and
  tag object IDs necessarily change; private rollback mappings remain outside the public repo.
- The public-safety gate now rejects shallow or empty Git history and requires syntactically valid
  GitHub no-reply formats in raw author, committer, and annotated-tag headers across every
  commit reachable from publishable local/origin branch or tag refs, plus the explicit PR head
  supplied by CI (with GitHub's service identity allowed as a committer only). Provider-generated
  synthetic merge commits are excluded. This is a privacy-format check, not account or commit
  authentication. The repository-only safeguard changes no IPC runtime behavior, supplies no
  fresh live IPC proof, and implies no installed-root propagation.

## [0.1.13] — 2026-08-05

Normal dispatch control flow and operational output did not change; effect-free --version changed to 0.1.13.

### Changed — the handoff template reports large payloads by reference (O6-A, broadened)

- The template's completion contract governed *when* a reply is written but said nothing about
  *how much* of a large result to put in it, so producers transcribed material that already
  existed on disk. The new **Reply evidence format** field generalizes the rule past replies to a
  payload of **any** kind — long evidence blocks, diffs, file dumps, command logs: report the
  path, the **base anchor** it is measured against (base commit SHA, or a pre-image hash where
  nothing is committed), the **post-image SHA-256**, and a stat/summary line, plus a byte-bounded
  inline excerpt large enough to judge the result.

- **The escape hatch stays explicit**, because the case that needs it is observed, not
  hypothetical: full inline content is still correct when the payload **is** the deliverable, or
  when no on-disk artifact exists to point at — the denied reply write, where a sandbox or
  worktree boundary blocked the write and the final agent message is the only carrier. Narrowing
  that would have converted a documented recovery path into a contract violation.

- The clause is placed as a **new field** rather than an edit to the completion contract, so the
  REQ-018 phrases the contract audit greps byte-for-byte (`Denied reply write`, `attempt to write
  the printed reply path exactly once`, `the full substantive result`) are untouched by
  construction. `codex_ipc_contract_audit.mjs` stays **19/19 evidenced** with a requirements block
  that diffs empty against the pre-change run.

### Changed — SKILL.md prefers the capped reply viewer for reply reading

- A new invariant: read replies through `scripts/codex_ipc_replies.sh`, which caps each body at
  `--max-bytes` (4096 B default) and, on truncation, prints the full reply path — so the
  escalation target is already in front of the reader. Open the raw `.reply.md` only when grading
  or verification needs byte-exact content. This changes no authority ordering: the reply file
  remains primary and the view remains a read-only derived projection.

### Fixed — two owner-verifier findings

- **F-3 (`handoff_to_codex.sh`, ambiguous-send branch).** The stderr hint prints a full inspector
  invocation, and the question was whether it should carry `--summary`. **It should not**, and the
  reason is now a comment at the call site instead of tacit. Measured with the real inspector over
  a synthetic rollout carrying the exact injected pickup line: the line is 160 chars, `--summary`
  re-truncates each tail item to 120, and the cut lands **inside the conversationId** — the
  trailing dispatch id, the only token that answers *"was it THIS envelope?"*, is dropped
  (`dispatch id present in FULL: true / in SUMMARY: false`). `--summary` also clamps the hint's
  requested 5-event tail to 3. Selection and candidate fields do survive the projection, but they
  are not what disambiguates a resend; on a short transport root the id would survive and on the
  default root it does not, and a check that is silently useful only sometimes is worse than a
  verbose one in the branch whose whole purpose is resolving ambiguity.

- **F-4 (SKILL.md, `CODEX_IPC_GIT_CONTEXT`).** The doc claimed "any unrecognized value
  soft-resolves to `bounded` **with one stderr note**". The empty string never reaches that
  branch: `${CODEX_IPC_GIT_CONTEXT:-bounded}` substitutes the default for unset **and** empty
  alike, so an empty value resolves silently. Fixed in the wording, not the code — emitting a note
  for empty would make an unset-equivalent value noisy for no gain.

### Measurement provenance and the escalation trigger

- **AC0 figures are the program's Stage-0 baseline, cited here and not re-derived by this
  release:** **32.3% / 11.6%**, with **0 of 4** diff-bearing replies read through the capped
  viewer. The derivation lives in the program record.

- **This clause is prose, and prose is not a control.** The named FUTURES trigger: if verbatim
  large payloads keep appearing in replies after this clause ships, escalate from instruction to
  **a script-enforced cap** — the same progression the git-context sections took in v0.1.11, where
  advisory wording was replaced by an actual bound. Recurrence is the trigger; a single violation
  is not.

- **Token-figure discipline is unchanged from v0.1.12:** this entry introduces no token counts,
  and any magnitude quoted anywhere in this project remains an `o200k_base` **proxy**, never a
  Claude count. Byte ratios and token ratios are not interconvertible.

## [0.1.12] — 2026-08-05

**No default-behavior change.** Unlike v0.1.11, nothing about the shipped default output moves
here: `codex_ipc_session_inspect.mjs` with no new flag emits the same bytes it emitted at
`6cd5653`. The new `--summary` flag is opt-in at the call site, and the only call site changed is
the `/ipc` preflight documented in `skills/ipc/SKILL.md`.

### Added — `codex_ipc_session_inspect.mjs --summary`, the preflight projection

- The `/ipc` preflight read the inspector's **entire** result object — a full 20-item rollout
  tail with 600-char texts per item, the session_meta item, two open-ended count maps, the
  boundary snapshot, and an **unbounded** candidate array that an ambiguous thread serializes
  **twice** (`rollout.candidates` and `rollout.ambiguousCandidates` are the same array object).
  Almost none of that is named by the SKILL.md paragraph that tells the agent what to read.

  `--summary` prints the projection instead: the fields SKILL.md actually mandates, plus a
  bounded 3-item rollout tail, a bounded 5-element candidate list, and the ambiguity/precondition
  fields (`selection.status`/`.reason`/`.authority`/`.path`/`.candidateCount`/`.aliasCount`,
  `candidatesAmbiguous`, `primary.parsedOk`). The **true** candidate total is never lost — it
  stays at `selection.candidateCount`, and the omitted count is `candidateCount − length`, so the
  cap invents no field.

- **The projection is a field SUBSET, not a second computation.** For any argv `A`, `A --summary`
  projects the same object `A` produces: every path exists at the identical path in the default
  output and every shared scalar leaf carries the identical value, with three declared bounded
  carve-outs (`recentItems` length and 5-of-7 keys; the candidate arrays' length and 3-of-6 keys;
  the tail texts' 120-char re-truncation). Two structural rules keep that honest rather than
  merely asserted: `--summary` sets exactly **one boolean** in `parseArgs`, and `projectSummary()`
  **never receives `opts`** — a function that cannot see the parsing parameters is incapable of
  shifting one. `--tail-events`, `--max-text-chars`, `--db`, `--sessions-root` and `--thread` all
  keep their meaning, `readOnly: true` is untouched, and `ok`/the exit code are computed upstream.

  The 120-char re-truncation reuses the existing `truncate()`, which normalizes whitespace and
  then slices the **original** characters, so `truncate(truncate(s, 600), 120) === truncate(s, 120)`
  — the mini-tail text equals what `--max-text-chars 120` would emit **without** `maxTextChars`
  ever changing. `tests/test_session_inspect.sh` proves that against a real
  `--max-text-chars 120` run rather than against the derivation alone.

- **Measured, not estimated** (`tests/test_session_inspect.sh` scenarios 27–28, same-run
  baselines): a 34-line rollout with mixed text sizes at `--tail-events 20` gives **2,918 B of
  16,175 B (18%)**; a 12-candidate ambiguous thread gives **3,960 B of 18,811 B (21%)**.

  The acceptance bars are **ratios (≤40% non-ambiguous, ≤50% ambiguous), not absolute byte
  counts.** That is an amendment: the design dossier originally set 4,000 B / 6,000 B bars, and a
  dual adversarial measurement audit found they were round numbers with no decision-need
  derivation sitting at 8–10% margins — margins that could have forced cuts into the two safety
  amendments (the bounded tail and the bounded candidate list) to satisfy an arbitrary number.
  A ratio is tied to the savings claim itself, is immune to fixture-size drift, and is
  tokenizer-independent. The rule that came with it: never cut a SKILL.md-mandated field, the
  mini-tail, or the bounded candidate list — a breach with those intact means re-choose the bar.

- **Token magnitudes are an `o200k_base` proxy, measured with `tiktoken`, not a Claude count.**
  On the same fixture: full 16,092 B / 3,604 tok, summary 2,875 B / 861 tok. Note that the
  **token** ratio (23.9%) is worse than the **byte** ratio (17.9%): the dropped material is
  repetitive and tokenizes densely, so a byte saving overstates the token saving. Quote the byte
  ratio, or quote the token ratio as a proxy — do not convert one into the other.

- SKILL.md's preflight fence, `skills/ipc/examples/quickstart.md` and the README quickstart now
  pass `--summary`. A flag nobody invokes saves nothing, so adoption is gated inside the same
  acceptance criterion as the flag. **Line-number note for anything citing SKILL.md:** the new
  paragraph is inserted after the field-mandate paragraph so `SKILL.md:121-139` (the field
  mandate itself, cited by the plan, the addendum and the living record) does **not** renumber.
  Everything from `### Send rule` onward shifts **+7** (`:141` → `:148`), and the new
  `## Payload git context` section adds a further +19 below it.

### Documented — `CODEX_IPC_GIT_CONTEXT` on both operator-read surfaces

- v0.1.11 made bounded git context the default and `CODEX_IPC_GIT_CONTEXT=full` its rollback, but
  documented the knob only in the README table and a source comment. It was absent from
  `skills/ipc/SKILL.md` and from `handoff_to_codex.sh --help` — the two surfaces an operator or
  agent actually reads at the moment they need it. Both now carry it: SKILL.md gains a
  `## Payload git context` section covering `bounded`/`full`/soft-resolve and the 102,400 B
  advisory, and `--help` gains a `GIT CONTEXT` block. The sole rollback switch for a
  default-behavior change should not be discoverable only by reading the source.

### Changed — test hardening (no runtime effect)

- `bound_git_section()` carries a comment stating the condition under which its ≤ `max` guarantee
  holds (`max >= reserve`, ~130 B at realistic totals) and that the three shipped caps clear
  `reserve` by roughly 30×, so the degenerate clamp branch is unreachable in production. Comment
  only; the function is byte-for-byte unchanged.

- `tests/test_git_context_bound.sh`: every fixture commit subject is now multibyte-dense, and a
  new assertion (2g) proves the recent-commits truncation boundary actually falls **between two
  non-ASCII commit subjects**. Previously the fixture's only non-ASCII lived in file paths, so in
  the one section whose content is commit subjects the UTF-8 assertion had nothing to catch. The
  suite header now states the roles explicitly and non-reversibly: **2e (whole-line) is the
  deterministic catcher, 2f (UTF-8) is a backstop that fires only when the cut lands inside a
  multibyte sequence.** A new leg (7) re-runs the bound at git's **default** `core.quotepath`,
  where `git status --short` C-escapes non-ASCII paths and the boundary lands elsewhere; the
  other legs pin `core.quotepath=false` on purpose, which is the harder input but not the
  configuration real operators run.

- `tests/test_session_inspect.sh` grows from 25 to 36 assertions (scenarios 24–30). Scenario 24
  is the one worth naming: it diffs the **default** emit against the `6cd5653` inspector across
  12 (fixture × window) pairs at `--tail-events 1/5/20`, byte for byte, under exactly **one**
  declared normalization (`generatedAt`, which is per-run by construction). That is not
  ceremony — `handoff_to_codex.sh` greps the literal pretty-printed `"ok": false` / `"ok": true`
  / `"archived": 1` out of a `--tail-events 1` inspector run, and any whitespace drift in the
  default emit turns the unowned-thread auto-load into a fail-closed refusal. Scenario 24 also
  asserts `6cd5653` **rejects** `--summary`, so "identical default" is not vacuously true.

  Output stays pretty-printed at indent 2. Compact re-serialization of the summary was measured
  (−24.9% tokens, 214 tok/invocation on the fixture above) and deliberately **not** adopted:
  indent 0 would break those three literal greps, making a future default-flip a two-file change
  with a fail-closed failure mode in the middle.

## [0.1.11] — 2026-08-05

**This release CHANGES DEFAULT BEHAVIOR.** The conservative *"No runtime behavior changes"*
framing used for v0.1.9 and v0.1.10 does not apply and must not be reused here. From this tag on,
every dispatch payload's three git-context sections are **bounded by default**. A dispatch from a
dirty tree will carry a truncated `## Uncommitted changes` / `## Files changed vs <main>` /
`## Commits on this branch` section where it previously carried the whole thing, and the file-drop
success path can now write to **stderr**, which it never did before. `CODEX_IPC_GIT_CONTEXT=full`
restores the previous payload byte-for-byte and is the supported rollback.

### Changed — git-context sections are bounded by default (`CODEX_IPC_GIT_CONTEXT`)

- The payload's `RECENT_COMMITS`, `DIFF_STAT` and `UNCOMMITTED` sections were interpolated raw,
  with no ceiling. This was **disclosed twice and deliberately deferred** — v0.1.9's notes call it
  *"dormant, not fixed"* and v0.1.10 repeats the deferral — with an in-repo measured instance of
  **230,175 B** of git context in a single dispatch, 97.16% of that session's stored envelope
  bytes. Measured against the operator's own transport corpus it was not dormant at all: it fired
  on **194 of 454** stored packets, continuously, through 2026-08-04.

  `CODEX_IPC_GIT_CONTEXT` now gates it. `bounded` (**the default**) caps each section —
  `GIT_CONTEXT_RECENT_COMMITS_MAX=4096`, `GIT_CONTEXT_DIFF_STAT_MAX=4096`,
  `GIT_CONTEXT_UNCOMMITTED_MAX=8192` bytes, notice included — and appends an in-section notice
  naming bytes kept, bytes total, lines omitted, and the **local** command that recovers the rest.
  `full` disables the cap and reproduces the pre-0.1.11 payload byte-for-byte. There is no `none`
  value: a heading that silently vanishes is exactly the failure this change exists to prevent.
  An unrecognized value **soft-resolves** to `bounded` with one stderr note and an unchanged exit
  code — the same never-refuse shape `CODEX_IPC_INCLUDE_TRANSCRIPT` already has.

  The caps are **chosen ceilings, not derived ones**. The clean-tree corpus maximum of 12,198 B is
  a whole-packet figure and was deliberately not reused as a section cap.

- **The truncation is done in-shell on an already-captured variable, and this is the whole
  engineering content of the change.** The obvious implementation — `git … | head -c N` — is a
  silent-corruption bug in this script: `set -euo pipefail` turns the SIGPIPE that a short-reading
  `head` sends git into a nonzero pipeline status, which fires the wrapper's `||` fallback chains.
  `RECENT_COMMITS` would fall through to `git log --oneline -8` (all history, not branch-only) and
  `DIFF_STAT` to `git diff --stat HEAD` (working tree, not vs the merge target): **different-but-
  plausible content no reader could distinguish from the intended output.** `UNCOMMITTED` would
  fall through to `""`, and its `${UNCOMMITTED:+…}` gate then **deletes the `## Uncommitted
  changes` heading entirely** — the packet would not show an empty section, it would show no
  evidence a dirty tree ever existed. Truncation therefore happens in `bound_git_section()`, which
  has no git process on any pipeline's write end, cuts at a **line boundary** under a byte cap
  (`local LC_ALL=C` gives `${#s}` and `${s:0:n}` byte rather than character semantics), and
  reserves the notice's own bytes so the returned section never exceeds its cap.

- **Falsifier discharged, by existence proof.** The bound is only safe if a receiving Codex session
  can re-run git at its own `WORKDIR` and recover what was trimmed. Nobody had shown that.
  Reply `~/.claude/ipc/2414bbfd-*/019f6ad7-9a72-*/1784297537-2035-da826d37908e277c.reply.md`
  reports, in its "Final Git and cleanup state" section, in-sandbox `git status` branch output and
  `git diff --check main..HEAD` executed by the receiver in its own workspace. That corpus is
  operator-private and unreachable from CI, so the citation — not a test — is the record. Note the
  exact command evidenced is `git diff --check`, not the `git diff --stat` the sections carry.

- `skills/ipc/examples/example-dispatch-payload.md` is **unchanged and correct**: bounding adds no
  heading and removes none, the notice is body text, and the example was generated against a clean
  tree. `tests/test_payload_mirror_parity.sh` now pins `CODEX_IPC_GIT_CONTEXT` explicitly in both
  renders (unset for minimal, `full` for maximal) per its own stated contract that every knob the
  payload reads is pinned, and stays green under both.

### Added — two non-fatal payload advisories (stderr only)

- A dispatch whose payload reaches **102,400 B** now prints one stderr warning naming the byte
  count, the largest git-context section, the task-text size, and **local** remedies only
  (`git commit` / `git stash`, or the `CODEX_IPC_GIT_CONTEXT` knob). It never suggests
  re-dispatching or asking the dispatcher: by the time it fires, the operator running the wrapper
  *is* the dispatcher. The threshold is not arbitrary — **0 of 454** stored packets fall between
  100 KB and 200 KB, so it produces no false positive anywhere in the observed corpus. This option
  saves **zero bytes** by construction; it routes the operator to the only remedy that actually
  moves a 200 KB mean, which no code change delivers.

- A task that embeds a **whole prior handoff** (both the `# Handoff from Claude Code -> Codex`
  title and a `## How to use this file` section) now warns as well. A task merely mentioning
  "handoff", or quoting **one** marker, does not. This is a warning and not a refusal on purpose:
  envelope-publication-before-foreground-validation is a deliberate invariant this project has
  twice chosen to keep, a refusal firing after the envelope write would save nothing, and one
  firing before it would modify that invariant.

- **Both advisories are stderr-only, non-fatal, and leave the exit code and stdout untouched** —
  asserted by `cmp` on stdout between the warning and non-warning paths. But note the real
  consequence: the file-drop success path previously wrote **nothing** to stderr, and now can. A
  consumer that treats any stderr as failure, or merges `2>&1` and parses the combined stream,
  will observe a change.

### Added — `tests/test_git_context_bound.sh` (DEFAULT_SUITES is now thirteen)

Builds an oversized dirty git fixture in `mktemp` (`HOME` and `CODEX_IPC_ROOT` both redirected into
it; file-drop only, never `--ipc`) and asserts 29 conditions: the three caps hold; the
`## Uncommitted changes` heading is present **and** its body carries real status entries; each
notice's omitted-line count matches fixture truth; every kept line is a **whole** line of the real
`git status` output; the payload is valid UTF-8 end to end; `full` reproduces both the raw sections
and — against the pre-bounding wrapper rendered from commit `2855e52` — the whole payload
byte-for-byte modulo the per-dispatch nonce and timestamp; an unrecognized env value soft-resolves;
and both advisories fire, and fail to fire, where they should.

Verified non-vacuous: forcing `UNCOMMITTED` empty after bounding (the exact shape the SIGPIPE
fallback produces) fails 6 assertions; deleting the line-boundary retreat fails the whole-line
assertion. Recorded honestly in the suite header: the UTF-8 assertion did **not** fire under that
second mutation — a raw byte cut only splits a character when the boundary lands inside one, which
is fixture-dependent. The whole-line assertion is the deterministic catcher; UTF-8 is a backstop.

### Added — cross-manifest agreement checks (`gen_release_manifest.sh cross-check`)

Each frozen manifest was verified against **one** source and never against the others, so an
asymmetric propagation, a root manifest built from a half-propagated root, or a stray file in one
root and not another passed every gate. `check-all` now also cross-checks the committed bytes:
`root-claude` ≡ `root-agents`; `root-codex`'s path set equals `final-runtime`'s modulo the
`skills/ipc/` prefix (24/24); the three roots agree on every shared path's **hash**; and
`root-claude`'s 13 extra rows are all `base-overlay` paths whose hashes match except **exactly**
the three declared CRLF fixtures, asserted in both directions so the exception set cannot rot.
Pure text over committed files, so it runs under `--no-roots` on CI too.

One correspondence is deliberately **reported and not gated**: `root-codex` hashes against
`final-runtime`. Root manifests are regenerated at *propagation* time, never at release time — repo
precedent stated verbatim in the `6ca3ae2` and `f40183d` release commits — so between a release and
its propagation the roots hold the previous release's bytes **by design**. Gating that would be red
for the whole window and switched off within a week, the same trap a "regenerate at `HEAD` and
diff" design would have set for the `final-*` pair. It prints `IN SYNC` or `PROPAGATION-PENDING`
with the differing rows. At this tag it reads PROPAGATION-PENDING for one row
(`scripts/handoff_to_codex.sh`); the three installed roots still hold v0.1.10 and are **not**
propagated by this release.

### Fixed — factual correction to the `2855e52` entry below

The v0.1.11-adjacent entry below ("Two invariants that existed only as convention are now gated on
CI") states *"46 overlay rows there against 48 at `HEAD` today"*. **The correct figure is 49, not
48** — re-derived with `gen_release_manifest.sh gen --set final-overlay --ref 2855e52`. The
historical text is left as written; this line is the correction. The point it was making (that the
`final-*` pair does not track `HEAD` between releases) is unaffected.

### Token-cost note (measured, not estimated)

Figures in this entry are bytes. Where they are converted, the measured ratio on this corpus is
**~3.5 B/token**, not the ~4 B/token rule of thumb: the 466,606 B payload class is **≈131.7k
tokens**, where bytes-over-four would have said ≈116.7k. Do not divide bytes by four for this
content.

### Deliberately not changed

- **No propagation.** The three installed roots (`~/.claude`, `~/.agents`, `~/.codex`) still hold
  v0.1.10 and are untouched by this release; propagation is a separate act under separate
  authority, after independent verification. `root-*.manifest` are therefore byte-unchanged, per
  the precedent set by `6ca3ae2` and `f40183d`.
- **No retention change**, and no change to the `--ipc` route, the reply contract, or any REQ anchor.
- At the time of this release, `v0.1.8`, `v0.1.9` and `v0.1.10` stayed exactly where they were.
  The later privacy rewrite disclosed under `[Unreleased]` necessarily re-created tag objects.

---

*Everything below this rule was staged as `[Unreleased]` before the 0.1.11 cut and ships in this
release: the two CI gates added by `2855e52`, and the uninstaller dangerous-target guards and their
sentinels. Section headings are as originally written.*

### Added

- **Two invariants that existed only as convention are now gated on CI.** Both were
  verifiable by hand and neither was ever verified by a machine, so nothing distinguished
  "still true" from "nobody looked".

  *Release-manifest integrity.* `tests/gen_release_manifest.sh check-all` re-derives the
  frozen manifests from their pinned refs and verifies `MANIFEST-SHA256SUMS.txt`. It had
  never run on CI once — the only evidence it passed was a human saying so. It now runs on
  both platforms. The obvious mechanism (regenerate at `HEAD`, `git diff --exit-code`) would
  have been **wrong**: the `final-*` pair is deliberately frozen at the commit recorded in
  `release/manifests/FINAL_REF` and does not track `HEAD` between releases (46 overlay rows
  there against 48 at `HEAD` today, by design until a release rebinds it), so that gate would
  have been red permanently and been disabled within a week. The check re-derives each
  manifest against **its own** pinned ref instead, which is red only on real drift.

  A new `check-all --no-roots` omits the three installed-root inventories, which describe
  host-local directories (`~/.claude`, `~/.agents`, `~/.codex`) that do not exist on a
  runner. Their committed bytes are still hash-verified — the `MANIFEST-SHA256SUMS.txt`
  check is unconditional and covers every manifest file. What CI gives up is the "manifest
  still matches the installed copy" claim, which only a real host can make; local
  `check-all` is unchanged and still checks all seven.

  This also required `fetch-depth: 0` on the checkout. The default depth-1 clone contains
  neither `BASE_SHA` nor `FINAL_REF`, so the step would have died `ref not found`.

  *Rendered-payload / example mirror parity.* `tests/test_payload_mirror_parity.sh` renders a
  real file-drop payload from a throwaway git fixture (`mktemp`, with `HOME` and
  `CODEX_IPC_ROOT` both redirected into it; never `--ipc`, no Codex process, no Desktop) and
  diffs its `## ` headings against `skills/ipc/examples/example-dispatch-payload.md`. That
  example claims to mirror what the wrapper emits and nothing enforced the claim; either side
  could gain, lose or rename a section silently. A minimal render must match the example
  exactly in both directions; a maximal render (dirty worktree, every optional env set) must
  be a superset whose extras are all declared in the suite's allowlist together with the
  variable that gates them — currently `## Uncommitted changes` (`UNCOMMITTED`) and
  `## Suggested reasoning effort` (`CODEX_REASONING_EFFORT`). Each declared heading is also
  asserted absent from the minimal render, so a conditional section that quietly became
  unconditional fails here rather than drifting into the docs.

  Comparison is on rendered text by construction: two headings interpolate `${MAIN_BRANCH}`,
  so grepping the wrapper for heading literals cannot decide parity. The suite is in
  `DEFAULT_SUITES` (now twelve) and on both CI legs.

### Fixed

- **CI has been red on both platforms since `46cbd9b`, and the bash sentinel was the cause.**
  `tests/test_uninstall_guard.sh` hardcoded one machine's checkout layout, so it failed 6/12 on
  `ubuntu-latest` and 1/12 on `windows-latest`. Because it gates the job, **every step after it
  was SKIPPED on every run since `46cbd9b`** — the static contract audit, the public-safety scan,
  both installer dry-runs, and the PowerShell sentinel `46cbd9b` had just added. That sentinel
  therefore never executed on CI once, which is the same class of gap it was written to close.

  Three assertion classes encoded Windows path semantics with no precondition check:
  the MSYS drive-root mount (`/c`), the admin-share UNC spellings, and the case-insensitivity
  bypass. On a case-sensitive POSIX filesystem those spellings name nothing, so `uninstall.sh`
  short-circuits at `rc=0 "Nothing to do"` on its not-present check — *before* the guard is
  reached. Fail-closed and safe, but not a refusal, and asserting one there measures the
  filesystem rather than the guard. Each now probes its own precondition and skips loudly.

  The single Windows failure was the **UNC respelling of the source tree**, and it was a defect
  in the test rather than a bypass of the guard. The target was built as `//localhost/c$` plus
  `$ROOT` with a leading `/c` stripped — correct only for a checkout under `C:`. On the runner
  (`$ROOT=/d/a/...`) the strip was a no-op and the result was a `c$`-share path naming a
  `d`-drive location, a string that exists nowhere. The UNC form is now derived from `$ROOT`'s
  own drive letter and probed for reachability, matching the treatment `6cadd4e` already applied
  to the PowerShell leg. Where the spelling resolves, the `//*/*` arm refuses it as designed;
  no guard behavior is changed by this commit and no guard gap was found.

  Skip notes print as `  (SKIP: ...)`, never `^SKIP:` at column 0, which
  `tests/run_release_gates.sh` treats as a hard gate failure outside its one allowlisted skip.
  Windows loses no coverage: 17/17 still assert on an NTFS checkout.

  Also corrected: the suite header claimed UNC behavior was "not constructible hermetically
  without elevation" alongside junctions. UNC is constructible and is now asserted; the junction
  half was separately wrong and is restated (`mklink /J` needs no elevation, so the
  ancestor-reparse arm is testable and simply is not tested yet).

- **`tests/run_release_gates.sh` mis-stated its own suite count** in two header comments
  ("currently ten", "currently 10") while `DEFAULT_SUITES` has listed eleven since
  `test_uninstall_guard.sh` was added. Comments only; no behavior change.

- **Fourth and fifth guard bypasses, and the process defect behind all of them.** The
  dangerous-target guard was bypassable in two further spellings, both live until this change:
  a **forward-slash UNC** target (`//localhost/c$/dev/.../skills/ipc`) produced a full deletion
  plan over the canonical source tree at exit 0, because the previous fix refused only targets
  whose resolved path began `\\` and `Resolve-Path` returns forward slashes for that input; and a
  **trailing dot** on the leaf or on any ancestor segment (`...\skills\ipc.`,
  `...\claude-codex-ipc.\skills\ipc`) defeated the equality and prefix arms, because Windows
  strips trailing dots when resolving while the string comparison does not.

  All four historical bypasses share one root cause: **the guard canonicalized with a weaker
  primitive than the deleter acts through.** `Resolve-Path().ProviderPath` preserves trailing
  dots and spaces and preserves forward-slash UNC form. Both PowerShell guards now canonicalize
  with `(Get-Item -LiteralPath ... -Force).FullName`, which is filesystem-backed and collapses
  every one of those spellings; all denylist arms are unchanged. Measured across the six
  confirmed hostile spellings: `Resolve-Path` catches 4/6, `Get-Item` catches 6/6. Deliberately
  **not** `[System.IO.Path]::GetFullPath`, which resolves a relative path against the process
  CWD rather than the PowerShell location. `uninstall.sh`/`install.sh` reach no deletion plan for
  any of these spellings and are unchanged — though for several of them bash *short-circuits* at
  `rc=0 "Nothing to do"` because MSYS cannot resolve the string at all, rather than *refusing* at
  `rc=1`. Fail-closed and safe, but not the same thing as a refusal, and the two shells therefore
  diverge in exit code for the same input.

  `install.ps1 -Force` had **no reparse-point arm at all** despite ending in the same
  `Remove-Item -Recurse` that `uninstall.ps1` guards; added for parity.

  **The process defect:** `tests/test_uninstall_guard.sh` existed and passed while the PowerShell
  guard was bypassable three separate times, and CI's PowerShell leg ran only a happy-path
  dry-run that cannot detect a bypass. A green bash run was never evidence about PowerShell.

### Known not closed — recorded, not implied away

These defeat every string comparison in all four scripts and are named in the guards' own
comments rather than left to be rediscovered:

- **`subst` / `net use` drive-letter aliasing** — `subst Z: C:\dev\repo` then `-Target Z:\...`.
- **A junction or symlink in an ANCESTOR directory** — the reparse arms test only the target itself.
  Note the bash suite's header claims junctions are "not constructible hermetically without
  elevation"; that is true of symlinks but false of directory junctions (`mklink /J`), so this arm
  is testable and simply is not tested yet.
- **Invoking the scripts themselves via a UNC or `\\?\` path.** This de-canonicalizes the guard's
  *source anchor* rather than its target, so a canonical `-Target` stops matching the prefix test.
  Measured: `powershell -File \\localhost\c$\dev\...\uninstall.ps1 -DryRun -Target C:\dev\...\skills\ipc`
  and the `\\?\C:\...` form both reach a deletion plan; `bash //localhost/c$/.../uninstall.sh`
  likewise. Three fix rounds hardened the target operand; the anchor was never in scope, and the
  `Get-Item` swap does not close it (it does not collapse a UNC anchor to its local form).
  A **dotted** script path (`C:\dev\repo.\uninstall.ps1`) is **not** in this set — the `Get-Item`
  swap does collapse it and the guard refuses correctly. An earlier draft of this entry listed it
  as open; that was wrong.
- **`install.sh --force` / `install.ps1 -Force` do not protect worktree copies.** Both anchor on
  `<repo>/skills/ipc` rather than the repo root, so
  `--force --target <repo>/worktrees/<wt>/skills/ipc` reaches a delete-then-replace plan while both
  *uninstallers* refuse the same path. Measured in both shells. Asymmetric and pre-existing; the
  earlier entry above claiming worktree copies are covered is accurate for the uninstallers only.

Closing these requires filesystem-identity comparison (volume serial + file id), not path
canonicalization. Judged disproportionate here: every supported install target is a local path
under the user profile, the guard protects a git-tracked and pushed tree, and reaching any of
these requires deliberately aliasing one's own machine.

- **Uninstallers no longer accept a destructive target.** `uninstall.sh` and `uninstall.ps1` guarded
  only on a `SKILL.md` containing `name: ipc`. This repository's own `skills/ipc` satisfies that
  marker, as do both worktree copies, so naming one as `--target`/`-Target` reached
  `rm -rf`/`Remove-Item -Recurse`. Both now carry a resolved-path guard, refusing before the marker
  check any target that resolves to this source tree or any descendant, to
  `$HOME`/`$env:USERPROFILE`, or to a filesystem/UNC root.

  This guard took **three attempts**; both earlier ones are recorded here rather than quietly
  amended, because each failed the same way — the guard was bypassable by respelling the path.

  *Attempt 1* was case-**sensitive**. It was modelled on the `--force` arm at `install.sh:79-91`
  (as of `f929e53`; the line range now holds the corrected block), whose `case` comparison is
  case-sensitive — but this is a Windows tool on NTFS, where `C:/DEV/...` and `C:/dev/...` are the
  same directory, and `pwd -P` normalizes the drive letter while preserving directory-name case. A
  one-character case change walked through both the guard and the marker check.
  `install.ps1:67-70` had used `OrdinalIgnoreCase` all along; the claim that the new guard
  "mirrored" it was false and is retracted.

  *Attempt 2* fixed case in both shells and added a `//*/*` UNC arm to the **bash** guards only. A
  UNC respelling of a local path (`\\localhost\c$\dev\...`) resolves to itself, so it matched
  neither the source-prefix test nor the root test and was not a reparse point — it walked the
  entire PowerShell guard and printed a deletion plan over the canonical source tree. Both
  PowerShell guards now refuse any target beginning `\\`, matching the bash arm.

  Current state, both shells: refuse before the marker check any target resolving to this source
  tree or any descendant, to `$HOME`/`$env:USERPROFILE`, to a filesystem root, or to any UNC path.
  `uninstall.ps1` additionally uses `-LiteralPath` on its existence check (a wildcard target
  previously passed the glob check then died on a null) and refuses reparse points, because
  `Resolve-Path` does not resolve junctions.

  **Known remaining gap, not fixed here:** `uninstall.ps1` tests only whether the target *itself*
  is a reparse point, so a junction in an *ancestor* directory still defeats the path comparisons
  and is stopped only by the marker check. bash is immune (`pwd -P` resolves). Also unfixed: the
  installers compute their source root as `<repo>/skills/ipc` rather than the repo root, so they
  accept a worktree copy as a `--force`/`-Force` target where the uninstallers refuse it.

### Added

- **`tests/test_uninstall_guard.ps1`** — the PowerShell half, wired into the Windows CI leg. 17
  assertions covering canonical, case, backslash UNC, forward-slash UNC, trailing dot on leaf and
  on ancestor, user profile, drive root, plus the over-block guards. Landed **red** first: it
  reported 5 failures against the then-live guards, and those are exactly the bypasses the
  primitive swap closes. Grades on **exit code plus refusal banner**, never on stdout shape —
  `install.ps1` prints its plan line before the guard runs, so output-shape grading silently
  mis-scores. One harness note preserved in the file: `$ErrorActionPreference = 'Stop'` turns a
  child's stderr into a terminating error and kills the suite on the *first successful refusal*,
  so the invocation helper scopes it to `Continue`.

- **`tests/test_uninstall_guard.sh`** — first test coverage of the uninstallers, registered in both
  `run_release_gates.sh` and `.github/workflows/test.yml` so it actually gates a PR. 17 assertions on
  a host with worktrees and installed roots present; a fresh clone runs fewer and says so, because
  sections 3 and 4 iterate whatever exists. Every invocation is `--dry-run`, so the suite itself can
  delete nothing. Covers refusal of the source tree (plain, dot-segment, trailing slash), `$HOME`,
  filesystem and drive roots, UNC respellings, both worktree copies, and — the reason it exists —
  **case variants**. It asserts against `uninstall.sh` only; the PowerShell guard is not covered by
  any suite, and that gap is what let attempt 2's UNC bypass through. Verified
  non-vacuous: disabling the fix makes 3 assertions fail, printing a deletion plan over the real
  source tree. The absence of any uninstaller test is why the case-sensitivity class was invisible.
- **`docs/COMPATIBILITY.md` autoload row** said `gui-unowned`/`failed-closed` outcomes come with a
  file-drop line. A post-autoload retry can end
  `failed-closed -- reason=retry-ambiguous-outcome -- confirmation=unknown`, where the pickup line is
  deliberately suppressed. This was an eighth surface of the same overclaim v0.1.9 and v0.1.10
  corrected elsewhere — including one already-corrected line in this same file.
- **README status line** reported `v0.1.8`; it is now `v0.1.10`.

## [0.1.10] — 2026-07-27

> Post-tag correction (record only; the tag is not moved): the "Added" note below describes the new
> assertion as covering "the pickup line". It forbids the **banner**
> (`FALLBACK -- file-drop is ready`), not the operator command on the following runtime line
> (`read "<envelope>" and proceed`). The assertion is real and was verified non-vacuous, but a
> reworded banner would let a retained operator command pass. Read it as partial coverage of the
> no-resend invariant, not full coverage. The `retry-ambiguous-outcome` branch has no test at all.



Follow-on patch to v0.1.9. Adds a goal-setting instruction to every dispatch payload, removes the
last surviving false-fallback string, and puts the release line's central invariant under test for
the first time. Cut as a new immutable tag; `v0.1.8` and `v0.1.9` are not moved.

### Added

- **Dispatch payloads now instruct the receiver to set a `/goal` before starting work.** The
  generated "How to use this file" preamble reads "Read the **Task** below, set your `/goal` to a
  concise summary of it, then complete it in the associated workspace at:". Applies to every
  wrapper-generated dispatch, file-drop and `--ipc` alike, since both consume the same payload
  heredoc. `skills/ipc/examples/example-dispatch-payload.md` carries the identical change — that
  file is manifest-covered, and letting it drift is the stale-mirror defect class v0.1.9 was cut to
  close.
- **First test coverage for the no-resend invariant.** `tests/test_router_contract.sh`'s
  `run_wrapper_case` takes an optional fifth argument naming text that must NOT appear in the
  wrapper's output; the `unknown` and `malformed` cases now assert the pickup line
  (`FALLBACK -- file-drop is ready`) is absent. Until now nothing anywhere asserted that a
  `confirmation=unknown` outcome suppresses pickup — the behavior this release line is named for.
  The assertion was verified non-vacuous: arming it on the `no-client` case, where the pickup line
  is legitimately printed, makes it fail.

### Fixed

- **The last false-fallback string.** The invalid-UUID diagnostic said the mechanism "falls back to
  file-drop on any failure" — the sole tracked survivor of the overclaim v0.1.9 removed from five
  documentation surfaces and a code comment, and doubly wrong at that exit because no envelope has
  been written yet. It now states that nothing was written for the invocation and to rerun with a
  valid conversationId or omit `--ipc`. `git grep "falls back to file-drop"` now matches only this
  changelog line, which quotes the removed phrase.
- **`handoff-template.md` preamble vs conditional field.** "Fill every field" contradicted the
  relayed-authority field v0.1.9 added, which says to omit it entirely when inapplicable. The
  preamble now reads "Fill every applicable field" and states that conditional fields are omitted.
- **`--version` and `.claude-plugin/plugin.json` are both `0.1.10`.** Nothing binds them mechanically;
  they are moved together by checklist. Noted so the next bump does not strand one.

### Deliberately not changed

- **Installed roots are still not propagated.** `~/.claude`, `~/.agents`, and `~/.codex` continue to
  hold v0.1.8 bytes. The Claude `/ipc` route loads the source checkout
  (`~/.claude/commands/ipc.md`), so it runs this release immediately; the installed copies are
  reached only by a Codex-side skill invocation, of which the session history contains none.
  Propagation is a separate owner decision — `install --force` deletes each target before copying
  the 24-file allowlist, which would remove 13 files / 193,121 bytes of test residue per root.
- Envelope-before-foreground-validation ordering, unbounded Git context enrichment (dormant, not
  fixed), zero-byte reply certification, and unbound explicit `--reply-path` all remain as disclosed
  in v0.1.9.
- `docs/TROUBLESHOOTING.md:23`, the help/version branch's lack of contract-audit coverage, and the
  wait-hint doc divergence remain open and are recorded here rather than silently carried.

## [0.1.9] — 2026-07-27

Documentation-coherence patch. **No runtime behavior changes** except one new effect-free
`-h`/`--help`/`--version` branch and one added flag in a printed hint. Cut as a new immutable tag;
the `v0.1.8` tag is not moved.

### Fixed — contradictory instruction surfaces

- **Ambiguous-send pickup guidance (5 surfaces + 1 code comment).** `README.md`,
  `docs/COMPATIBILITY.md`, `skills/ipc/SKILL.md`, `references/architecture.md`, and
  `references/troubleshooting.md` all stated that the file-drop pickup line is preserved or printed
  in *every* outcome. The runtime deliberately suppresses it after an ambiguous post-attempt result
  (`confirmation=unknown`), which is the core defect this release line is named for. An operator
  following the docs could paste the envelope after an admitted turn and duplicate execution. All
  five now distinguish the **envelope** (always preserved) from the **pickup line** (printed only on
  a proven pre-send failure). `troubleshooting.md` splits its `failed-closed` row into the
  `not-attempted` and `unknown` cases. The wrapper's own header comment, which said "Falls back to
  file-drop on failure", is corrected to match its body.
- **Stored thread policy read two ways in one file.** `SKILL.md` said stored
  `approvalMode`/`sandboxPolicy` are advisory and "MUST NOT ... be read as a reply-writability
  prediction", then later told the agent to pick a different thread when a stored `managed` sandbox
  was present. The second passage is corrected: a stored `managed` sandbox is not a reason to avoid
  a target. A blocked reply write is expected and is recovered via
  `codex_ipc_wait --accept-rollout-fallback`. "Choose another thread" is reserved for
  inspector-proven conditions — missing, archived, identity-mismatched.
- **Stale observation-budget comment.** `handoff_to_codex.sh` documented a default of `8000` ms;
  the runtime default is `20000` ms (`codex_ipc_rollout_observe.mjs`).

### Added

- **`-h` / `-?` / `--help` and `-v` / `--version`**, answered and exited before transport-root
  resolution, Git inspection, retention, or envelope publication. `guard_task` rejects only `--*`,
  so single-dash `-h`/`-v` were previously accepted as file-drop task text and published a junk
  envelope. `--help`/`--version` already failed cleanly; this makes both forms standard and
  effect-free.
- **`--status-exit-codes` in the printed `WAIT:` hint.** The flag already shipped; the hint omitted
  it, so a caller composing `node wait... && next` received exit 0 on `reply-missing` and proceeded
  as if the delegation had completed. Composed commands now fail closed.
- **Relayed-authority labeling convention** in `references/handoff-template.md` (conditional field,
  included only when a handoff forwards someone else's authorization) with a one-line pointer in
  `SKILL.md`. Forwarded owner text stays labeled relayed with its source, is not rewritten into
  first-person owner voice, and cannot override a trusted instruction the receiver already holds.
  This is a **labeling convention, not a control** — the transport cannot authenticate human intent
  or decide instruction precedence.

### Deliberately not changed

- Envelope publication still precedes foreground-policy validation. This is the documented
  file-drop-first invariant, not a defect.
- Automatic Git context enrichment is unchanged from v0.1.7/v0.1.8 and remains unbounded. Under a
  dirty repository it previously produced a measured 230,175-byte context block per dispatch
  (97.16% of stored envelope bytes in that session). Current harm is negligible on a clean tree, so
  this is **dormant, not fixed**, and re-arms on any dispatch from a dirty repo.
- Zero-byte reply files still certify `done` when the dispatch's own turn reached `task_complete`
  un-superseded, and an explicit `--reply-path` is still trusted without basename binding. Both were
  reviewed and deliberately retained this cycle.

## [0.1.8] — 2026-07-24

> Post-tag correction: the first v0.1.8 cut shipped correct runtime code but stale docs
> (still instructing the removed `--app`/`--open`/`--exec` modes and a "default 7"
> retention value), plus an octal-value validation hole, a GNU-only `ln -T`, a test seam
> that could suppress an executed dispatch, and a final-manifest bound to the wrong commit.
> An independent adversarial audit found these; all are fixed and the tag was moved to the
> corrected commit. See "Fixed after audit" below.

Identity: **No Codex CLI / No Ambiguous Resend.** Live `--ipc` GUI delivery, the
completion-wait contract, and reply harvesting are unchanged and remain the primary
path; this release removes the CLI-backed modes and closes two data-safety defects in
the daily-use wrapper. It supersedes the abandoned file-drop-only `v018-nocli` line,
which removed live delivery entirely and is not a release candidate.

### Removed
- `--app`, `--open`, and `--exec` modes and the `need_codex` helper. Each removed flag
  now exits non-zero with a replacement hint **before** any transport-root read, envelope
  write, or child launch. `--ipc` and the default file-drop path are unchanged. The
  wrapper no longer invokes the `codex` binary on any path; `codex_ipc_revalidate.mjs`
  no longer spawns `codex --version` (it reports the no-CLI invariant instead).

### Changed
- **Retention is keep-only by default.** `CODEX_IPC_RETENTION_DAYS` now defaults to
  never-delete: unset, empty, and exact `0` all mean keep-only, and pruning requires an
  explicit positive integer. Previously the default was 7, so a caller that never
  mentioned retention silently age-deleted transport envelopes — including replies
  nobody had harvested. A non-canonical value (negative, decimal, junk) is now rejected
  loudly before any envelope write instead of silently skipping the sweep. Retention is
  **not** a confidentiality control and is documented as such; plaintext persists
  indefinitely by default (SECURITY.md).
- **Create-once publication.** The envelope writer no longer publishes with `mv -f`
  (which could silently clobber a pre-existing, possibly in-flight envelope). It links
  the destination and fails loudly on collision, rejects a directory/symlink already at
  the path, distinguishes a genuine collision from an environmental link failure, and
  never reports a post-publication cleanup failure as a dispatch failure.
- **No ambiguous resend.** The follower request is written before its response is
  awaited, so a timeout, closed pipe, or protocol drift may leave a task already
  admitted. Such outcomes are now classified `confirmation=unknown` and do not print a
  pickup/resend line; the autoload retry poll retries only on an authoritative
  `no-client-found` and otherwise terminates as `retry-ambiguous-outcome`.

### Tests / CI
- `tests/test_retention_sweep.sh` is now gated in both CI and the local release runner
  (it previously ran nowhere); made hermetic against an inherited retention value; and
  asserts the keep-only default. The static contract audit is now a local release gate,
  not CI-only. A create-once collision/regression test was added. Final release
  manifests are regenerated at the tested commit and are now covered by `check-all`.

### Fixed after audit
- **Docs vs runtime:** removed every remaining `--app`/`--open`/`--exec` instruction from
  `SKILL.md`, `README.md`, `docs/{ARCHITECTURE,COMPATIBILITY,INSTALL,TROUBLESHOOTING}.md`,
  and `references/{architecture,troubleshooting}.md` (following one reached the wrapper and
  exited 64). Corrected the "default 7" retention text to keep-only in the docs that lagged.
- **Retention validation:** a leading-zero value (`08`/`09`) passed a bare `^[0-9]+$` then
  threw a Bash octal error that silently skipped the sweep while still publishing. Values
  are now `^(0|[1-9][0-9]*)$` compared in base-10; any non-canonical value exits 64 before
  any envelope write.
- **Portability:** `atomic_write` no longer uses GNU-only `ln -T`; it uses portable plain
  `ln` on BSD/macOS. A follow-on audit found that the destination pre-check alone did not
  close a raced-directory interleaving; the post-link hardening is recorded below.
- **Test seam:** `_TEST_SOURCE_ONLY` is honored only when the script is sourced and exactly
  `1`; an executed wrapper ignores it, so an inherited value cannot silently exit 0 without
  dispatching. New `test_ipc.sh` and `test_retention_sweep.sh` sections guard both fixes.
- **Manifests:** `gen_release_manifest.sh check-all` fails closed if a final manifest exists
  but `FINAL_REF` is missing; the final pair is regenerated at the tested commit and the
  release commit touches no runtime/overlay file, so `FINAL_REF` stays tag-accurate.
- **Release gate:** `scan_public_safety.sh` excludes nested `worktrees/` (separate checkouts),
  so `run_release_gates.sh` passes from a primary checkout that has sibling worktrees.

### Hardened after audit-chain review
- **Create-once post-link verification:** after a successful portable `ln`, `atomic_write`
  now verifies that the exact destination is a regular file. If a directory races into
  place and `ln` succeeds inside it, the staging and inner hard-links are removed and the
  publication fails closed instead of reporting a false success.
- **Final-ref fail-closed check:** `gen_release_manifest.sh check-all` now parses
  `FINAL_REF` with the same whitespace stripping used by manifest enumeration. Missing,
  empty, and whitespace-only markers all fail closed while final manifests exist.
- **Release-document consistency:** the README status footer now reports v0.1.8; the
  release runner's header and every usage form now describe all ten `DEFAULT_SUITES`,
  the conditional safety scan, and the always-run contract audit; its older nine-suite
  timing figure is labelled historical. The retention test's seven-day wording now
  describes an explicit opt-in contract.
- **Worktree-path test stability:** the autoload matrix now collapses PowerShell's
  host-width-dependent diagnostic whitespace before fixed-token matching. Long required
  worktree paths no longer split `must be a UUID` across lines and produce a false red;
  the exit-code and message-content checks are unchanged.

## [0.1.7] — 2026-07-12

Defect tranche superseding v0.1.6. **Known issues in v0.1.6:** v0.1.6 shipped with all four
defects fixed below, including a release-gate process bound that could pass vacuously — the
v0.1.6 RC-PASS process-bound figures are therefore unreliable. Do not install or propagate
v0.1.6; it is superseded by 0.1.7.

### Fixed
- Release-gate process-bound trust (F2/A0): the "owned Node" accounting in
  `tests/run_release_gates.sh` was a bare before/after set difference of global node PID
  snapshots — no parent-PID logic (the header claimed a descendant confirmation that did not
  exist) — and the Windows enumeration path swallowed failures, so a broken enumerator silently
  measured an owned peak/residual of 0 and the process bound passed vacuously. Ownership is now
  fail-closed descendant-of-runner PID ancestry (POSIX: PPID chains to the runner; Windows: the
  runner's MSYS descendant closure mapped to Win32 PIDs and walked through the full
  `Win32_Process` parent table, catching node-spawned node that MSYS `ps` cannot see). An
  enumeration failure aborts the run with GATE ERROR (exit 3) instead of fabricating zero, at
  startup, mid-suite sampling, and post-suite drain. Documented residual: a node process whose
  intermediate parents already exited escapes ancestry attribution. Pinned by the new hermetic
  `tests/test_gate_process_ownership.sh` fixture (not part of the pinned nine-suite battery).
- In-window schema drift on a completed turn (F1/A4): the turn-boundary accumulator applied
  schema-drift attribution only to turns still open at `finish()`, so a completed turn with
  in-window drift kept a `closed` snapshot — the inspector and the write-proof pre-send gate
  certified a turn the dispatch lifecycle projection refused over the same records
  (`unavailable`, schema-drift). Drift arriving while a turn is open now poisons that turn at
  push time: inspector `turnActivity` degrades to `ambiguous` and `codex_ipc_write_proof.mjs`
  refuses the send, not overridable by `--allow-mid-turn` (fail closed on ambiguity).
- Retention-sweep silent data loss (WS-7): the opportunistic sweep in `handoff_to_codex.sh`
  deleted transport files by age alone, so an aged UNREPLIED `*.task.md` — an outstanding
  dispatch that was never answered — was silently destroyed once it crossed the retention
  horizon. An aged task is now deleted only on positive proof that its same-dispatch
  `*.reply.md` exists (pairing decided before any reply is deleted, so aged pairs still sweep
  in one run); an unreplied task is retained regardless of age, pairing ambiguity errs toward
  retention, and a failed task deletion is reported to stderr rather than suppressed
  (reply/empty-dir deletion failures remain suppressed and err toward retention). New hermetic
  survival suite `tests/test_retention_sweep.sh`.

### Changed
- `tests/test_reply_view.sh` (F3/T23) no longer re-runs the entire `tests/test_ipc.sh`
  transport suite inside itself — the standalone gated `test_ipc.sh` run in the same battery
  already delivers that whole-suite guarantee, and the nested rerun pushed the suite past the
  legitimate 600s per-suite cap on a loaded host. T23 is now a direct wrapper→viewer
  envelope-seam contract check (the one interaction the rerun never exercised): one hermetic
  wrapper dispatch must produce the keyed on-disk envelope layout, and the viewer must
  enumerate it as awaiting-primary and render the reply once it lands at the advertised path.
  Suite runtime ~150s versus the 400–1400s observed with the nested rerun; the per-suite cap
  is NOT raised.

## [0.1.6] — 2026-07-12

### Added
- One shared turn-boundary state machine, `createTurnBoundaryAccumulator()`, in
  `codex_ipc_rollout_reader.mjs`: an I/O-free, text-free accumulator that emits immutable per-turn
  snapshots (eight boundary fields) and alone owns start/terminal/id binding, supersession, and
  parser/schema-gap attribution. `createDispatchCorrelator` (A1 dispatch correlation) and
  `summarizeThreadActivity` (A4 thread activity, consumed later) are thin projections over it.
- `codex_ipc_wait.mjs` opt-in `--accept-rollout-fallback` (D2): when the reply file is genuinely
  absent, a completed own turn whose verified rollout body matches its terminal certifies `done`
  with `replySource=rollout-fallback` (one stderr `WAIT_DIAGNOSTIC reply-source`; stdout stays one
  token; the recovered body is never emitted). Flagless v0.1.6 stays file-primary and byte-identical.
- `codex_ipc_wait.mjs` opt-in `--status-exit-codes` (A6, D4): maps the determination to a frozen
  exit code (`done=0`, `pending=2`, `aborted=3`, `superseded=4`, `reply-missing=5`, `unavailable=6`;
  usage errors stay exit 1 with no token). The token stays the sole stdout line. Flagless mode is
  unchanged and byte-identical: every determination exits 0. Documented in `SKILL.md` and both
  troubleshooting surfaces.
- Inspector `turnActivity` (A4): `codex_ipc_session_inspect.mjs` feeds the FULL rollout parse stream
  (not the clipped display tail) into the shared `createTurnBoundaryAccumulator` and adds an additive
  `activitySignals.turnActivity` (`open`/`closed`/`ambiguous`) via the pure `summarizeThreadActivity`
  projection. Summarized lifecycle items gain an additive `turnId`. `maybeMidTurn` values/fields are
  byte-compatible; the `conclusion` now derives from `turnActivity`; `terminalState` stays historical.

### Changed
- Consolidated the two duplicated correlation reducers onto the single boundary machine: removed
  `correlateDispatchWindow` (reader) and `classifyDispatch` (wait). Correlation now also allows a
  later same-`turn_id` user message (ordered fallback stays ambiguous) and rejects a non-null
  `agent_message.turn_id` that disagrees with its enclosing turn — extending the A-05 fail-closed
  class without reopening it.
- Producer denied-reply protocol (A5): the handoff scaffold, `SKILL.md`, `handoff-template.md`, and
  the example payload now state that a denied reply write is expected — self-verify, attempt the
  reply once, and on denial put the full substantive result in the final agent message (no
  retry/escalation). `codex_ipc_contract_audit.mjs` locks these bytes.
- Marker-proof completion is turn-scoped (A4, fixes A-04): the `codex_ipc_rollout_reader.mjs`
  marker proof (`pollRolloutForMarker`/`inspectRolloutMarker`) migrated onto the shared
  turn-boundary accumulator as a named consumer, so a `task_complete` certifies the agent marker
  only when it closes the SAME turn that carried it. The old pure line-order relation returned a
  cross-turn false-positive proof (agent marker in turn 1, `task_complete` in turn 2).
- Write-proof pre-send gate (A4): `codex_ipc_write_proof.mjs` now requires `turnActivity==="closed"`;
  `--allow-mid-turn` overrides an `open` turn only, never `ambiguous` (fail closed on ambiguity).
- Completion waiter on every easy path (A3): README Quickstart, `skills/ipc/examples/quickstart.md`,
  `docs/TROUBLESHOOTING.md`, `skills/ipc/references/troubleshooting.md`, and `SKILL.md` now show a
  bounded `codex_ipc_wait --accept-rollout-fallback` with all six tokens and the named-dispatch-
  completion-vs-thread-idleness distinction, and carry the verbatim OQ-4 caveat ("resuming the goal
  in a fresh, unmarked turn will NOT re-certify the original dispatch id; machine re-certification
  requires a NEW dispatch with a new marker.") on every recovery surface. The `handoff_to_codex.sh`
  wrapper prints one POSIX-escaped `WAIT:` line before the final `RESULT:` on the two accepted live
  `--ipc` success branches only (D3); file-drop/exec/failure never print it. `codex_ipc_contract_audit.mjs`
  gains REQ-019 enforcing the easy-path references and the verbatim OQ-4 caveat.
- Stored-policy preflight demoted to advisory (A2): `codex_ipc_session_inspect.mjs` now emits an
  additive `permissionProfileAdvisory` sibling of `approvalMode`/`sandboxPolicy` (names/values
  unchanged) marking the stored `threads.sandbox_policy`/`threads.approval_mode` columns as
  `source:"stored-thread-row"`, `mayDifferFromEffectiveTurn:true`, `mustNotGateDispatch:true`,
  `predictsReplyWritability:false`. The false "these predict whether an injected turn can write its
  reply file / preflight before delegating" guidance is corrected across `SKILL.md` and both
  troubleshooting surfaces (which gain a denied-reply-write row pointing to
  `codex_ipc_wait --accept-rollout-fallback`); a dated correction is appended to the
  `docs/COMPATIBILITY.md` host-identity/permission ledger without rewriting the historical rows.

### Fixed
- `tests/test_wait_contract.sh` probed only the repo layout, so from an installed skill root it
  reported `SKIP: codex_ipc_wait.mjs absent` and exited 0 while the tool sat one directory away.
  It now uses the dual-layout probe every other suite uses (landed after the v0.1.5 tag; `fc54ce1`).
- Transport-root containment (A-02) and wrong-turn reply attribution (A-05), fixed post-v0.1.5 at
  `0fbd517` and first shipped in this release. A-02: `CLAUDE_SESSION_ID` became a path segment
  under `CODEX_IPC_ROOT`, so a `../escape` id wrote the envelope outside the transport root and
  still exited 0; the wrapper now requires one safe segment and fails closed rather than sanitizing
  a rewritten id (which would silently split a session's channel in two). A-05: the shared
  correlator accepted a `user_message` whose `turn_id` disagreed with its enclosing turn, so the
  harvester/viewer could serve that turn's final answer for this dispatch; the guard that
  `codex_ipc_wait` already applied now lives in the shared correlation authority so every consumer
  refuses.

## [0.1.5] — 2026-07-10

Makes the delegation completion contract mechanically checkable, and surfaces the per-thread
settings a dispatcher needs before delegating.

### Added
- `skills/ipc/scripts/codex_ipc_wait.mjs`: the sanctioned dispatcher-side completion check.
  Correlates a dispatch to its OWN turn (task-marker `user_message`, `turn_id`-primary) and emits
  exactly one token — `done` (reply file present AND that turn reached `task_complete`
  un-superseded), `aborted` (that turn ended in `turn_aborted`, regardless of reply), `superseded`
  (a newer turn opened before its terminal — never certified by a later, unrelated terminal),
  `reply-missing`, `pending`, or `unavailable`. Single-shot by default; `--budget-ms` bounds an
  optional in-process poll. Read-only, Node built-ins only, no `node:sqlite`, no daemon.
  A reply file's existence alone was never completion — dispatchers previously hand-rolled this
  check and got it wrong.
- `tests/test_ipc_wait.sh` (unit) and `tests/test_wait_contract.sh` (black-box conformance suite
  authored independently from the contract text, with a negative self-test proving a wrong
  implementation fails it). Both wired into CI.
- `codex_ipc_session_inspect.mjs` surfaces the thread's stored `approvalMode` and `sandboxPolicy`
  (schema-tolerant, fail-visible parse), so a dispatcher can preflight whether an injected turn
  will be able to write its reply file before delegating.

### Changed
- `skills/ipc/SKILL.md` and `references/handoff-template.md` document the completion contract's
  mechanical checker, the rollout identity precondition for explicit `--rollout-path`, and the
  rules that dispatch never alters a target thread's model/reasoning/sandbox/approval and that
  subagent model+effort must be set explicitly on every spawn.

## [0.1.4] — 2026-07-10

Post-v0.1.3 hardening: adversarial-review follow-ups plus the R3 router-contract drift sentinel.

### Added
- `tests/test_router_contract.sh`: hermetic router-contract drift sentinel — snapshots the
  `initialize` / `thread-follower-start-turn` request shapes via the client's dry-run CLI and
  classifies canned `no-client-found` / acceptance / malformed responses through the wrapper's
  stubbed-transport path, so a Desktop update that drifts the private contract turns CI red
  before a live failure does. Sentineled vs excluded facets documented in the suite header.
- `tests/test_session_inspect.sh`: hermetic session-inspector suite (temp fixture state; never
  touches `~/.codex`; self-skips without `node:sqlite`).
- Reply viewer/harvester surface a visible advisory when a correlated turn's final message
  starts with `REPLY-SUPERSEDED` while a readable reply file exists (file stays primary;
  machine-consumed output shapes unchanged).

### Changed
- `CODEX_IPC_OBSERVE_BUDGET_MS` default raised `8000` → `20000` ms, informed by a read-only
  census of real dispatch→pickup latencies (auto-load recoveries dominate the tail; census is
  same-machine and mostly idle-thread — documented caveat, still a bounded one-shot cap).
- `codex_ipc_session_inspect.mjs`: `turn_aborted` now has terminal parity wherever
  `task_complete` was treated as terminal (additive output fields; existing fields unchanged);
  rollout candidate discovery canonicalizes Windows `\\?\` aliases, dedupes to physical
  identity, and surfaces genuine multi-candidate ambiguity additively instead of silently
  selecting the first candidate (DB-designated rollout remains the higher authority).
- Harvest/observe diagnostics hex-escape C0/C1/ESC bytes before reaching stderr (stdout token
  and body contracts unchanged).

### Fixed
- Session-inspector mid-turn inference no longer misreports an aborted turn as still active.

## [0.1.3] — 2026-07-09

M2 milestone: dual-source reply harvesting and bounded rollout confirmation, built and verified
by two isolated implementation lanes against the final verified spec (GO_WITH_CONDITIONS; all
gating conditions resolved at integration).

### Added
- Bounded post-acceptance rollout confirmation for both live-send success branches:
  `rollout-hit`, `rollout-pending`, or `rollout-unavailable`. Accepted sends remain
  `gui-delivered`; observation failures map to unavailable without resend.
- Hermetic rollout-reader and dual-source reply-harvest suites are syntax-checked and run on both
  CI matrix legs.

### Changed
- Reply viewing is file-primary with an exactly correlated, read-only rollout fallback when the
  primary is absent or unreadable. Source labels are explicit and fallback text remains
  stdout-only.
- Current-facing README, skill, architecture, compatibility, install, and troubleshooting guidance
  now documents M2 confirmation and dual-source reply semantics.

### Fixed
- Auto-load retry deadline/interval knobs now reject zero or malformed values, warn visibly, and
  fall back to documented positive defaults.
- Corrected the host-identity ledger's refuted universal follower-sandbox claim and the README's
  stale v0.1.1 status line.

## [0.1.2] — 2026-07-09

Host-identity compatibility patch for the 2026-07-09 Codex/ChatGPT Windows app merge: the Codex
Desktop GUI now runs as `ChatGPT.exe` under the unchanged `OpenAI.Codex` package family. Transport
surfaces (`\\.\pipe\codex-ipc`, `codex://`, router methods, `~/.codex` state, RESULT taxonomy,
exit codes) are unaffected and unchanged.

### Added
- `tests/test_autoload_matrix.sh`: hermetic behavioral matrix for `codex_ipc_autoload.ps1` —
  runs the real script under `-DryRun` with mocked foreground identity across
  legacy-Codex / merged-host / other-ChatGPT / ambiguous / unknown × defer / switch /
  restore-if-known; skips cleanly where `powershell.exe` is absent; asserts process hygiene.
  Wired into CI.
- `codex_ipc_autoload.ps1`: `-MockForegroundPath` test hook (used only when
  `-MockForegroundProcess` is supplied; inert in production).
- `docs/COMPATIBILITY.md`: "Host-identity ledger" section with the 2026-07-09 entry.

### Fixed
- **Foreground safety failed open on the merged host** (`codex_ipc_autoload.ps1`): detection was
  name-only (`^(?i)codex$`), so the ChatGPT-branded Codex GUI was classified "known non-Codex"
  and an unowned-thread handoff could fire `codex://` while the operator was in the visible app —
  under every policy. Identity is now positive: legacy `Codex` process name, or `ChatGPT` name
  with executable path under `WindowsApps\OpenAI.Codex_*` (ACL-protected, not name-spoofable).
  A `ChatGPT`-named foreground with unreadable path is ambiguous and defers (fail closed). A
  distinct ChatGPT-family app with a readable non-Codex path keeps the original
  deep-link + snapback behavior. Exit codes, action records, and policy semantics unchanged.
- **`desktopVersionHint` misattributed the Desktop after the rename**
  (`codex_ipc_revalidate.mjs`): `Get-Process -Name Codex` now matched the headless
  `resources\codex.exe` app-server child. The hint (still informational, never gating) now
  reports the `OpenAI.Codex` package identity/version and positively identifies the GUI under
  the package install location, explicitly rejecting `resources\codex.exe`, with an honest
  `guiIdentified:false` when no GUI is found.

## [0.1.1] — 2026-07-09

Post-release hardening from an exhaustive dual-lane audit, verified by a multi-agent workflow.
No breaking changes.

### Added
- CI now runs `install.ps1`/`uninstall.ps1` `-DryRun` on the Windows runner (runtime coverage,
  not just PowerShell parsing).

### Changed
- Docs reconciled with the wrapper's live-send model: `handoff_to_codex.sh --ipc <uuid>` treats
  the explicit UUID as the live-delivery acknowledgement and supplies the client's
  `--send --ack-live-write --allow-any-thread` internally; inspect-before-send is the `/ipc`
  agent's preflight step, not a wrapper gate (README, SECURITY, SKILL.md, contract audit REQ-006
  relabeled as static guidance).
- `codex_ipc_probe.mjs` now defaults to dry-run; live pipe connection requires the explicit
  `--allow-live-ipc-read` flag (`codex_ipc_revalidate.mjs` updated to pass it through).
- Clarified transcript disclosure (automatic resolution fails closed without an injected session
  id; explicit `CLAUDE_TRANSCRIPT` honored only under `CODEX_IPC_INCLUDE_TRANSCRIPT=1`) and the
  local-file threat model (same-user processes can read **and modify** envelope files).
- Contract audit REQ-016 now covers the `gui-unowned` result taxonomy; `test_ipc.sh` asserts no
  `/ipc` path invokes `codex exec` (making the REQ-017 no-headless note verifiable).

### Fixed
- **Installers refuse a destructive `--force`**: `install.sh`/`install.ps1` now reject a
  `--target` that is the source tree, `$HOME`, a filesystem/drive root, or any directory that is
  not an existing ipc-skill install — closing an `rm -rf`/`Remove-Item` data-loss footgun.
- Retention sweep in `handoff_to_codex.sh` refuses to run against a dangerous `CODEX_IPC_ROOT`
  (`$HOME`, `/`, drive root).
- Numeric CLI flags across the `.mjs` tools now reject malformed values (e.g. `10junk`) instead
  of silently truncating them.
- Public-safety scan no longer wholesale-excludes the CI workflow file, so a leak elsewhere in it
  would be caught.
- `codex_ipc_revalidate.mjs` reports the real absolute Codex state-file paths instead of
  skill-relative garbage (`codexStateFiles` diagnostics).
- `codex_ipc_owner_probe.mjs` now requires `--ack-live-write` alongside `--send`.

## [0.1.0] — 2026-07-09

First public release of the `ipc` skill as the `codex-ipc` plugin.

### Added
- **Foreground policy for `--ipc`** (experimental, Windows): default `defer` (never navigate the
  visible Codex app; explicit `codex-foreground-deferred` subreason), opt-in
  `--foreground-policy switch --ack-foreground-switch` (delivers by navigating the visible app to
  the target — disclosed residue), fail-closed `restore-if-known`. Machine-parseable results
  (`RESULT: <top> -- reason=<token> -- confirmation=<token>`), positive-proof target inspection
  before any deep link (ambiguity refuses), total autoload exit-code handling (unknown codes fail
  closed), dry-run/mock test hooks in the autoload helper, and poll timing knobs. Bounded rollout
  observation and dispatch idempotency markers are deferred to a follow-up milestone
  (`confirmation=not-checked` until then).
- Plugin-first repo layout: canonical skill source at `skills/ipc/`, plugin manifest at
  `.claude-plugin/plugin.json`, hermetic tests at `tests/`, docs, installers, and CI.
- `CODEX_IPC_INCLUDE_TRANSCRIPT=1` opt-in gate: Claude transcript paths are no longer included in
  handoff payloads by default.
- `CODEX_IPC_AUTHORIZED_TEST_THREAD` environment variable: replaces the previous built-in
  authorized test thread id; no thread id ships with the code.
- `CODEX_MODEL` environment variable for opt-in `--exec` model pinning.
- Graceful runtime error when `node:sqlite` is unavailable (inspection tools); file-drop mode
  works without it.
- Script-dir-relative sibling resolution in the orchestrating tools (`codex_ipc_revalidate.mjs`,
  `codex_ipc_write_proof.mjs`, `codex_ipc_contract_audit.mjs`) so they run from any cwd.
- QA infrastructure: hermetic transport tests extended 33→70 assertions (foreground-policy,
  inspection-ambiguity, taxonomy, transcript-opt-in coverage) with dual-layout probes so the same
  test files run in both the repo and installed-skill layouts; contract audit extended to 17
  requirements (REQ-012..017: conservative policy default, ack-gated switch,
  file-drop-before-policy-failure, positive inspection proof, parser-compatible taxonomy,
  no-headless); revalidate gained a PowerShell parser check (skip-if-absent); CI gained a
  Windows-guarded PowerShell parse step.

### Changed
- `codex_ipc_write_proof.mjs`: the DB-byte marker count (`markerIncreased`) is now diagnostics
  only, not a pass/fail conjunct — current Codex Desktop stores message text only in the rollout
  JSONL (verified live), which the harness's rollout probe already checks with strictly stronger
  evidence (agent marker acknowledgement + `task_complete`).
- `--exec` no longer defaults model/reasoning-effort pins; they are passed only when
  `CODEX_MODEL` / `CODEX_REASONING_EFFORT` are set.
- `codex_ipc_snapshot.mjs` now requires `--thread` in snapshot mode (no default id).
- `codex_ipc_contract_audit.mjs` rewritten to audit the bundled skill files (the previous version
  depended on private dev-repo artifacts).
- SKILL.md split: deep background moved to `skills/ipc/references/` (architecture, security
  model, troubleshooting).

### Security
- Removed all personal paths, private conversation/thread ids, and machine-specific defaults from
  code, docs, examples, and tests.
- Hardened the public-safety scan with structural checks (tool-state directories such as
  `.omc`/`.claude`/`.codex`, and non-synthetic UUIDs embedded in file/dir names), and converted the
  installers from a filename denylist to a source allowlist (`SKILL.md`, `scripts/`, `references/`,
  `examples/` only) so locally generated state can never be copied or shipped.
