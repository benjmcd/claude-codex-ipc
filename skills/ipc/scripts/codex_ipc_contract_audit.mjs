#!/usr/bin/env node
// Static/read-only requirement audit for the Claude Code -> Codex IPC skill.
//
// This emits a requirement matrix from the bundled skill files (SKILL.md and
// scripts/), anchored to this script's own directory, so it works from any cwd
// in both the plugin/repo layout and a standalone ~/.claude/skills/ipc install.
// It does not connect to the IPC pipe, does not inspect SQLite, does not send
// prompts, and does not write artifacts. Use codex_ipc_revalidate.mjs for
// runtime/presence checks.

import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.dirname(SCRIPT_DIR);

const REQUIRED_FILES = [
  "scripts/codex_ipc_db_read.py",
  "scripts/codex_ipc_db_read.mjs",
  "SKILL.md",
  "scripts/handoff_to_codex.sh",
  "scripts/codex_ipc_replies.sh",
  "scripts/codex_ipc_client.mjs",
  "scripts/codex_ipc_owner_probe.mjs",
  "scripts/codex_ipc_probe.mjs",
  "scripts/codex_ipc_queue.mjs",
  "scripts/codex_ipc_autoload.ps1",
  "scripts/codex_ipc_host_policy.ps1",
  "scripts/codex_ipc_wake.ps1",
  "scripts/codex_ipc_revalidate.mjs",
  "scripts/codex_ipc_reply_harvest.mjs",
  "scripts/codex_ipc_rollout_observe.mjs",
  "scripts/codex_ipc_rollout_reader.mjs",
  "scripts/codex_ipc_session_inspect.mjs",
  "scripts/codex_ipc_snapshot.mjs",
  "scripts/codex_ipc_steer.mjs",
  "scripts/codex_ipc_thread_locator.mjs",
  "scripts/codex_ipc_wait.mjs",
  "scripts/codex_ipc_write_proof.mjs",
  "examples/quickstart.md",
  "references/architecture.md",
  "references/handoff-template.md",
  "references/security-model.md",
  "references/troubleshooting.md",
];

function usage() {
  return `Usage:
  node scripts/codex_ipc_contract_audit.mjs

Safety:
  Static/read-only audit only. Reads the bundled skill files and emits JSON. It
  does not connect to IPC, inspect SQLite, send prompts, or write artifacts.`;
}

function skillPath(relPath) {
  return path.join(SKILL_ROOT, ...relPath.split("/"));
}

function readText(relPath) {
  return readFileSync(skillPath(relPath), "utf8");
}

function fileInfo(relPath) {
  const filePath = skillPath(relPath);
  if (!existsSync(filePath)) {
    return { ok: false, path: relPath, exists: false };
  }
  const stat = statSync(filePath);
  return {
    ok: stat.isFile(),
    path: relPath,
    exists: true,
    isFile: stat.isFile(),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

function contains(relPath, pattern) {
  if (!existsSync(skillPath(relPath))) {
    return false;
  }
  const text = readText(relPath);
  if (pattern instanceof RegExp) {
    return pattern.test(text);
  }
  return text.includes(pattern);
}

function matchCount(relPath, pattern) {
  if (!existsSync(skillPath(relPath))) {
    return 0;
  }
  return [...readText(relPath).matchAll(pattern)].length;
}

function check(id, requirement, evidenceChecks, residualRisk = null) {
  const evidence = evidenceChecks.map((item) => ({
    label: item.label,
    file: item.file || null,
    ok: Boolean(item.ok),
  }));
  return {
    id,
    requirement,
    status: evidence.every((item) => item.ok) ? "evidenced" : "missing-or-weak",
    evidence,
    residualRisk,
  };
}

function main() {
  const files = Object.fromEntries(REQUIRED_FILES.map((relPath) => [relPath, fileInfo(relPath)]));
  const waiterContractSentences = [
    "Only a genuinely absent reply is eligible for waiter rollout fallback.",
    "A present-but-invalid reply returns `reply-missing` without consulting rollout fallback.",
    "An absent reply with no certifiable rollout body exhausts the eligible sources.",
    "resuming the goal in a fresh, unmarked turn will NOT re-certify the original dispatch id; machine re-certification requires a NEW dispatch with a new marker.",
  ];
  const hasWaiterContract = (relPath) => waiterContractSentences.every((sentence) => contains(relPath, sentence));
  const handoffText = readText("scripts/handoff_to_codex.sh");
  const wakeText = readText("scripts/codex_ipc_wake.ps1");
  const unsafePickupPaths = [
    'echo "RESULT: failed-closed -- reason=invalid-foreground-policy',
    'echo "RESULT: gui-unowned -- reason=foreground-switch-unacknowledged',
    'echo "RESULT: failed-closed -- reason=node-unavailable',
    'echo "RESULT: failed-closed -- reason=${TARGET_REFUSAL_REASON}',
  ].map((marker) => {
    const start = handoffText.indexOf(marker);
    const end = handoffText.indexOf("exit 1", start);
    return start >= 0 && end > start ? handoffText.slice(start, end + 6) : "";
  });
  const inspectedTargetClassifier =
    handoffText.match(
      /(?:^|\n)[ \t]*classify_inspected_target\(\)[ \t]*\{([\s\S]*?)(?=\n[ \t]*# Safe manual preparation)/,
    )?.[1] || "";
  const manualPreparationPath =
    handoffText.match(
      /if \[\[ "\$DELIVERY" == "manual" \]\]; then\n[ \t]*echo "MANUAL: thread-bound envelope is ready for operator pickup\."[\s\S]*?\n[ \t]*exit 0\n[ \t]*fi/,
    )?.[0] || "";
  const manualPreparationStart = handoffText.indexOf(
    'echo "MANUAL: thread-bound envelope is ready for operator pickup."',
  );
  const firstLiveOnlyDefinitions = [
    handoffText.indexOf("host_policy_send() {"),
    handoffText.indexOf("send_live() {"),
    handoffText.indexOf("observe_rollout() {"),
    handoffText.indexOf('AUTOLOAD_PS1="${SCRIPT_DIR}/codex_ipc_autoload.ps1"'),
  ];
  const authoritativeSuccessClassifier =
    handoffText.match(
      /(?:^|\n)[ \t]*authoritative_success\(\)[ \t]*\{([\s\S]*?)(?=\n[ \t]*authoritative_no_client\(\)[ \t]*\{)/,
    )?.[1] || "";
  const initialLiveSendPath =
    handoffText.match(
      /\n[ \t]*if send_live announce; then([\s\S]*?)(?=\n[ \t]*if ! authoritative_no_client; then)/,
    )?.[1] || "";
  const postAutoloadRetryPath =
    handoffText.match(
      /while \(\( SECONDS < DEADLINE \)\); do([\s\S]*?)(?=\n[ \t]*# Every iteration ended)/,
    )?.[1] || "";
  const writeProofText = readText("scripts/codex_ipc_write_proof.mjs");
  const writeProofSendMarkerTask =
    writeProofText.match(
      /(?:^|\n)[ \t]*(?:export[ \t]+)?(?:async[ \t]+)?function[ \t]+sendMarkerTask[ \t]*\([^)]*\)[ \t]*\{([\s\S]*?)(?=\n[ \t]*(?:export[ \t]+)?(?:async[ \t]+)?function[ \t]+[A-Za-z_$][\w$]*[ \t]*\()/,
    )?.[1] || "";
  // Anchor on the ACTUAL transport-root assignment, not the earlier doc-comment mention
  // of CODEX_IPC_ROOT=<dir>. The removed-mode errors must fire before this line runs.
  const transportInit = handoffText.search(/^IPC_ROOT="\$\{CODEX_IPC_ROOT/m);
  const removedModeErrors = ["--app", "--open", "--exec"].map(
    (flag) => `ERROR: ${flag} was removed in v0.1.8 (No Codex CLI);`,
  );
  const requirements = [
    check("REQ-001", "The default handoff path remains file-drop and GUI-safe.", [
      {
        label: "handoff script defaults to filedrop",
        file: "scripts/handoff_to_codex.sh",
        ok: contains("scripts/handoff_to_codex.sh", 'MODE="filedrop"'),
      },
      {
        label: "SKILL.md keeps file-drop as default/fallback",
        file: "SKILL.md",
        ok: contains("SKILL.md", "file-drop as default/fallback"),
      },
    ]),
    check("REQ-002", "Live IPC is opt-in, explicit-target, and starts from a caller-supplied UUID.", [
      {
        label: "handoff script exposes --ipc mode",
        file: "scripts/handoff_to_codex.sh",
        ok: contains("scripts/handoff_to_codex.sh", "--ipc <conversationId>"),
      },
      {
        label: "handoff script validates IPC conversationId as UUID",
        file: "scripts/handoff_to_codex.sh",
        ok: contains("scripts/handoff_to_codex.sh", "is_uuid"),
      },
      {
        label: "client requires --thread UUID and live-write acknowledgement",
        file: "scripts/codex_ipc_client.mjs",
        ok:
          contains("scripts/codex_ipc_client.mjs", "--thread <uuid>") &&
          contains("scripts/codex_ipc_client.mjs", "--ack-live-write"),
      },
    ]),
    check("REQ-003", "IPC sends are thread-scoped and reject heuristic write targeting.", [
      {
        label: "client sends explicit conversationId",
        file: "scripts/codex_ipc_client.mjs",
        ok: contains("scripts/codex_ipc_client.mjs", "conversationId: opts.threadId"),
      },
      {
        label: "SKILL.md forbids title/cwd/recency target inference when a UUID is present",
        file: "SKILL.md",
        ok: contains("SKILL.md", "Do not infer a different target from title"),
      },
    ]),
    check("REQ-004", "IPC publishes an envelope first; pickup additionally requires target eligibility and non-admission.", [
      {
        label: "IPC branch writes OUTBOUND before live delivery",
        file: "scripts/handoff_to_codex.sh",
        ok: contains("scripts/handoff_to_codex.sh", '| atomic_write "$OUTBOUND_MSYS"'),
      },
      {
        label: "IPC retains safe fallback instructions without equating publication with pickup eligibility",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", "fallback()") &&
          contains("scripts/handoff_to_codex.sh", "FALLBACK -- file-drop is ready") &&
          contains("scripts/handoff_to_codex.sh", "Safe fallback requires an inspected eligible target AND proven non-admission."),
      },
    ]),
    check("REQ-005", "Claude session context is available but transcript paths are opt-in.", [
      {
        label: "handoff payload includes Claude session context block",
        file: "scripts/handoff_to_codex.sh",
        ok: contains("scripts/handoff_to_codex.sh", "## Claude session context"),
      },
      {
        label: "transcript path inclusion is gated on CODEX_IPC_INCLUDE_TRANSCRIPT",
        file: "scripts/handoff_to_codex.sh",
        ok: contains("scripts/handoff_to_codex.sh", 'CODEX_IPC_INCLUDE_TRANSCRIPT:-0'),
      },
    ], "Transcript pointers expose full local session context; include them only when needed."),
    check("REQ-006", "Existing-session /ipc runs one shared read-only target inspection before its first live attempt.", [
      {
        label: "session inspector exists",
        file: "scripts/codex_ipc_session_inspect.mjs",
        ok: existsSync(skillPath("scripts/codex_ipc_session_inspect.mjs")),
      },
      {
        label: "wrapper invokes one inspector, classifies its tuple, and reaches the first live attempt afterward",
        file: "scripts/handoff_to_codex.sh",
        ok:
          matchCount("scripts/handoff_to_codex.sh", /codex_ipc_session_inspect\.mjs/g) === 1 &&
          contains(
            "scripts/handoff_to_codex.sh",
            /INSPECT_OUTPUT=\$\(node[\s\S]*?codex_ipc_session_inspect\.mjs[\s\S]*?INSPECT_FIELDS=\$\(classify_inspected_target\)[\s\S]*?IFS=\$'\\t' read -r INSPECT_CLASS INSPECT_PARENT INSPECT_WARNING[\s\S]*?case "\$INSPECT_CLASS" in[\s\S]*?if send_live; then/,
          ) &&
          contains("scripts/handoff_to_codex.sh", "is reused across live auto-load recovery"),
      },
      {
        label: "SKILL.md documents the operator preview plus independent wrapper target gate",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", /live-delivery\s+acknowledgement/) &&
          contains("SKILL.md", "wrapper independently runs that inspector exactly once") &&
          contains("SKILL.md", "shared host policy still runs fresh immediately before every send or retry"),
      },
    ], "Static source-order and prose evidence only. The hermetic wrapper suite behaviorally checks one inspection before delivery and snapshot reuse across recovery; it does not contact a live Desktop."),
    check("REQ-007", "No-UUID /ipc has read-only candidate discovery before target selection.", [
      {
        label: "thread locator exists",
        file: "scripts/codex_ipc_thread_locator.mjs",
        ok: existsSync(skillPath("scripts/codex_ipc_thread_locator.mjs")),
      },
      {
        label: "locator warns candidate is not write authority",
        file: "scripts/codex_ipc_thread_locator.mjs",
        ok:
          contains("scripts/codex_ipc_thread_locator.mjs", "Candidate discovery is not write authority") &&
          contains("scripts/codex_ipc_thread_locator.mjs", "targetKindHint") &&
          ["non-root", "root", "legacy-unknown", "unknown"].every((kind) =>
            contains("scripts/codex_ipc_thread_locator.mjs", `"${kind}"`),
          ),
      },
      {
        label: "SKILL.md uses locator and requires follow-up inspection",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", "codex_ipc_thread_locator.mjs") &&
          contains("SKILL.md", "run `codex_ipc_session_inspect.mjs`") &&
          contains("SKILL.md", "it never applies the full classification"),
      },
    ]),
    check("REQ-008", "Post-update robustness has a validate-only revalidation surface.", [
      {
        label: "revalidation wrapper exists",
        file: "scripts/codex_ipc_revalidate.mjs",
        ok: existsSync(skillPath("scripts/codex_ipc_revalidate.mjs")),
      },
      {
        label: "revalidation wrapper forbids prompt/follower/config/sqlite writes",
        file: "scripts/codex_ipc_revalidate.mjs",
        ok:
          contains("scripts/codex_ipc_revalidate.mjs", "No prompt injection") &&
          contains("scripts/codex_ipc_revalidate.mjs", "no follower-start-turn") &&
          contains("scripts/codex_ipc_revalidate.mjs", "no SQLite writes"),
      },
    ], "A future Desktop update can still require controlled write re-proof if read-only checks detect drift."),
    check("REQ-009", "No direct SQLite writes are part of the tooling.", [
      {
        label: "explicit Python mechanism uses fixed operations and noncreating read-only guards",
        file: "scripts/codex_ipc_db_read.py",
        ok:
          contains("scripts/codex_ipc_db_read.py", "mode=ro&readonly_shm=1") &&
          contains("scripts/codex_ipc_db_read.py", "pragma query_only=on") &&
          contains("scripts/codex_ipc_db_read.py", "GENERIC_READ; OPEN_EXISTING") &&
          contains("scripts/codex_ipc_db_read.py", "Unexpected or missing reader parameters") &&
          contains("scripts/codex_ipc_db_read.py", "('inspect', 'snapshot', 'locate')"),
      },
      {
        label: "one explicit reader selection is shared and availability checks the selected mechanism",
        file: "scripts/codex_ipc_db_read.mjs",
        ok:
          contains("scripts/codex_ipc_db_read.mjs", "CODEX_IPC_SQLITE_READER") &&
          contains("scripts/codex_ipc_db_read.mjs", "if (!pythonReaderSelected()) return null") &&
          ["session_inspect", "snapshot", "thread_locator"].every(name =>
            contains(`scripts/codex_ipc_${name}.mjs`, "readPythonDatabase(")) &&
          contains("scripts/codex_ipc_revalidate.mjs", "const selected = checkPythonReader()") &&
          contains("SKILL.md", "never falls back to Node"),
      },
      {
        label: "read-only SQLite helpers open with readOnly:true",
        file: "scripts/codex_ipc_session_inspect.mjs",
        ok:
          contains("scripts/codex_ipc_session_inspect.mjs", "readOnly: true") &&
          contains("scripts/codex_ipc_thread_locator.mjs", "readOnly: true") &&
          contains("scripts/codex_ipc_snapshot.mjs", "readOnly: true"),
      },
      {
        label: "SKILL.md forbids direct SQLite modification",
        file: "SKILL.md",
        ok: contains("SKILL.md", /SQLite directly/),
      },
    ]),
    check("REQ-010", "No real/default authorized thread id is shipped; authorization is operator-supplied.", [
      {
        label: "client resolves the authorized test thread from the environment only",
        file: "scripts/codex_ipc_client.mjs",
        ok:
          contains("scripts/codex_ipc_client.mjs", "CODEX_IPC_AUTHORIZED_TEST_THREAD") &&
          !contains(
            "scripts/codex_ipc_client.mjs",
            /AUTHORIZED_TEST_THREAD_ID\s*=\s*"[0-9a-f]{8}-/i,
          ),
      },
      {
        label: "write proof harness resolves the authorized test thread from the environment only",
        file: "scripts/codex_ipc_write_proof.mjs",
        ok:
          contains("scripts/codex_ipc_write_proof.mjs", "CODEX_IPC_AUTHORIZED_TEST_THREAD") &&
          !contains(
            "scripts/codex_ipc_write_proof.mjs",
            /AUTHORIZED_TEST_THREAD_ID\s*=\s*"[0-9a-f]{8}-/i,
          ),
      },
      {
        label: "snapshot helper has no default thread id",
        file: "scripts/codex_ipc_snapshot.mjs",
        ok: !contains("scripts/codex_ipc_snapshot.mjs", /DEFAULT_THREAD_ID\s*=\s*"/),
      },
    ]),
    check("REQ-012", "Foreground policy defaults to the conservative 'defer'.", [
      {
        label: "wrapper env default is defer",
        file: "scripts/handoff_to_codex.sh",
        ok: contains("scripts/handoff_to_codex.sh", 'CODEX_IPC_FOREGROUND_POLICY:-defer'),
      },
      {
        label: "autoload helper default policy is defer",
        file: "scripts/codex_ipc_autoload.ps1",
        ok: contains("scripts/codex_ipc_autoload.ps1", '[string]$ForegroundPolicy = "defer"'),
      },
    ]),
    check("REQ-013", "Foreground switch requires explicit acknowledgement or printed standing approval.", [
      {
        label: "wrapper fails closed without acknowledgement",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", "reason=foreground-switch-unacknowledged") &&
          contains("scripts/handoff_to_codex.sh", "--ack-foreground-switch"),
      },
      {
        label: "wrapper prints active policy and acknowledgement source on every send",
        file: "scripts/handoff_to_codex.sh",
        ok: contains("scripts/handoff_to_codex.sh", 'POLICY: foreground=${FOREGROUND_POLICY}'),
      },
      {
        label: "autoload helper refuses switch without ack (exit 5)",
        file: "scripts/codex_ipc_autoload.ps1",
        ok:
          contains("scripts/codex_ipc_autoload.ps1", "AckForegroundSwitch") &&
          contains("scripts/codex_ipc_autoload.ps1", "exit 5"),
      },
    ]),
    check("REQ-014", "Valid UUID/task invocations write the file-drop envelope before policy failures.", [
      {
        label: "policy validation is placed after the envelope write (file-drop-first)",
        file: "scripts/handoff_to_codex.sh",
        ok: contains(
          "scripts/handoff_to_codex.sh",
          /atomic_write "\$OUTBOUND_MSYS"[\s\S]*Semantic policy validation AFTER the envelope write/,
        ),
      },
      {
        label: "SKILL.md states the envelope-before-policy-refusal guarantee",
        file: "SKILL.md",
        ok: contains("SKILL.md", "write the file-drop envelope before any policy refusal"),
      },
    ]),
    check("REQ-015", "Every maintained-wrapper live route requires positive root-target and stored-model proof; ambiguity fails closed.", [
      {
        label: "wrapper classifier requires exact active DB, classification, and stored-model proof",
        file: "scripts/handoff_to_codex.sh",
        ok:
          inspectedTargetClassifier.length > 0 &&
          [
            /value\?\.ok\s*!==\s*true/,
            /db\?\.exists\s*===\s*true/,
            /db\?\.readOnlyOpenOk\s*===\s*true/,
            /dbTrusted\s*&&\s*thread\?\.exists\s*===\s*false/,
            /thread\?\.exists\s*!==\s*true/,
            /typeof\s+thread\.id\s*!==\s*"string"/,
            /thread\.id\.toLowerCase\(\)\s*!==\s*target/,
            /thread\.archived\s*===\s*1/,
            /thread\.archived\s*!==\s*0/,
            /\["root", "non-root", "legacy-root-assumed", "ambiguous"\]\.includes\(classification\.kind\)/,
            /Array\.isArray\(classification\.reasons\)/,
            /Array\.isArray\(classification\.warnings\)/,
            /classification\.kind\s*===\s*"ambiguous"/,
            /classification\.kind\s*===\s*"non-root"/,
            /typeof\s+thread\.model\s*!==\s*"string"\s*\|\|\s*thread\.model\.trim\(\)\s*===\s*""/,
            /process\.stdout\.write\(\[state, parent, legacy, rolloutPath, sessionsRoot\]\.join\("\\t"\)\)/,
          ].every((anchor) => anchor.test(inspectedTargetClassifier)) &&
          contains("scripts/handoff_to_codex.sh", "INSPECT_FIELDS=$(classify_inspected_target)") &&
          contains(
            "scripts/handoff_to_codex.sh",
            "IFS=$'\\t' read -r INSPECT_CLASS INSPECT_PARENT INSPECT_WARNING",
          ) &&
          contains("scripts/handoff_to_codex.sh", 'TARGET_REFUSAL_REASON="target-inspection-ambiguous"'),
      },
      {
        label: "all four early or unsafe refusal sites retain the envelope without pickup or WAIT",
        file: "scripts/handoff_to_codex.sh",
        ok: unsafePickupPaths.every((block) => block.includes("Envelope retained;") &&
          !/\bfallback\b|\bprint_wait_hint\b|FALLBACK|Open the thread|    read /.test(block)),
      },
      {
        label: "inspector derives root status from every available child and parent indicator",
        file: "scripts/codex_ipc_session_inspect.mjs",
        ok:
          contains(
            "scripts/codex_ipc_session_inspect.mjs",
            "function classifyTarget(dbThread, rollout, rolloutSelection)",
          ) &&
          contains(
            "scripts/codex_ipc_session_inspect.mjs",
            "classifyTarget(dbThread, rolloutSummary, rolloutSelection)",
          ) &&
          contains(
            "scripts/codex_ipc_session_inspect.mjs",
            'threadSource === "subagent" || threadSource === "guardian_review"',
          ) &&
          contains("scripts/codex_ipc_session_inspect.mjs", 'hasOwnProperty.call(source, "subagent")') &&
          contains(
            "scripts/codex_ipc_session_inspect.mjs",
            'addParent("db.threads.source", rawParent.toLowerCase())',
          ) &&
          [
            "source-parent-invalid",
            "agent-metadata",
            "spawn-edge",
            "rollout-parent",
            "rollout-selection-ambiguous",
            "rollout-selection-unavailable",
            "rollout-parse-invalid",
            "rollout-owner-untrusted",
            "root-child-conflict",
            "parent-conflict",
          ].every((reason) =>
            contains("scripts/codex_ipc_session_inspect.mjs", `"${reason}"`)) &&
          contains("scripts/codex_ipc_session_inspect.mjs", 'warnings.push("legacy-null-source")') &&
          contains("scripts/codex_ipc_session_inspect.mjs", 'return finish("legacy-root-assumed")'),
      },
      {
        label: "summary preserves classification, source, model, agent, and current-owner parent facts",
        file: "scripts/codex_ipc_session_inspect.mjs",
        ok:
          contains("scripts/codex_ipc_session_inspect.mjs", "targetClassification: result.targetClassification") &&
          contains("scripts/codex_ipc_session_inspect.mjs", "source: thread.source") &&
          contains("scripts/codex_ipc_session_inspect.mjs", "model: thread.model") &&
          contains("scripts/codex_ipc_session_inspect.mjs", "threadSource: thread.threadSource") &&
          contains("scripts/codex_ipc_session_inspect.mjs", "agentRole: thread.agentRole") &&
          contains("scripts/codex_ipc_session_inspect.mjs", "ownerSessionMeta: primary.ownerSessionMeta"),
      },
      {
        label: "unsafe targets refuse with distinct pre-attempt reasons and parent or legacy diagnostics",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", 'TARGET_REFUSAL_REASON="target-not-found"') &&
          contains("scripts/handoff_to_codex.sh", 'TARGET_REFUSAL_REASON="target-archived"') &&
          contains("scripts/handoff_to_codex.sh", 'TARGET_REFUSAL_REASON="target-non-root"') &&
          contains("scripts/handoff_to_codex.sh", 'TARGET_REFUSAL_REASON="target-model-empty"') &&
          contains("scripts/handoff_to_codex.sh", "Target parent thread:") &&
          contains("scripts/handoff_to_codex.sh", "TARGET-WARNING: legacy thread has no source classification"),
      },
    ], "Static source evidence only. Hermetic inspector and wrapper suites prove classification parity, exact refusal tokens, one pre-send snapshot, zero downstream contact on refusal, and legacy-warning continuation."),
    check("REQ-016", "Results are parser-compatible: top-level category plus machine reason/confirmation tokens.", [
      {
        label: "successful sends require exact parsed target and one structurally valid follower request",
        file: "scripts/handoff_to_codex.sh",
        ok:
          authoritativeSuccessClassifier.length > 0 &&
          [
            /const\s+target\s*=\s*String\(process\.argv\[1\]\s*\|\|\s*""\)\.toLowerCase\(\)/,
            /value\?\.ok\s*===\s*true/,
            /String\(value\?\.targetThreadId\s*\|\|\s*""\)\.toLowerCase\(\)\s*===\s*target/,
            /value\?\.response\?\.resultType\s*===\s*"success"/,
            /Array\.isArray\(value\?\.sentRequests\)/,
            /item\?\.name\s*===\s*"thread-follower-start-turn"/,
            /item\?\.json\?\.method\s*===\s*"thread-follower-start-turn"/,
            /followers\.length\s*===\s*1/,
            /follower\?\.name\s*===\s*"thread-follower-start-turn"/,
            /follower\?\.json\?\.method\s*===\s*"thread-follower-start-turn"/,
            /typeof\s+follower\?\.json\?\.params\?\.conversationId\s*===\s*"string"/,
            /follower\.json\.params\.conversationId\.toLowerCase\(\)\s*===\s*target/,
          ].every((anchor) => anchor.test(authoritativeSuccessClassifier)),
      },
      {
        label: "initial send and post-autoload retry both require authoritative success",
        file: "scripts/handoff_to_codex.sh",
        ok:
          (initialLiveSendPath.match(/if\s+!\s+authoritative_success;\s+then/g) || []).length === 1 &&
          (postAutoloadRetryPath.match(/if\s+!\s+authoritative_success;\s+then/g) || []).length === 1,
      },
      {
        label: "both accepted-send branches observe once and emit the resulting confirmation token",
        file: "scripts/handoff_to_codex.sh",
        ok:
          matchCount("scripts/handoff_to_codex.sh", /CONFIRMATION=\$\(observe_rollout\)/g) === 2 &&
          matchCount(
            "scripts/handoff_to_codex.sh",
            /RESULT: gui-delivered -- reason=[a-z0-9$"{}_A-Z-]+ -- confirmation=\$\{CONFIRMATION\}/g,
          ) === 2 &&
          contains("scripts/handoff_to_codex.sh", /RESULT: gui-unowned -- reason=[a-z0-9-]+ -- confirmation=/) &&
          contains("scripts/handoff_to_codex.sh", /RESULT: failed-closed -- reason=[a-z0-9-]+ -- confirmation=/),
      },
      {
        label: "no accepted-send RESULT hard-codes confirmation=not-checked",
        file: "scripts/handoff_to_codex.sh",
        ok: !contains(
          "scripts/handoff_to_codex.sh",
          /RESULT: gui-delivered[^\n]*confirmation=not-checked/,
        ),
      },
      {
        label: "SKILL.md documents the taxonomy format",
        file: "SKILL.md",
        ok: contains("SKILL.md", "-- reason=<token> -- confirmation=<token>") &&
          contains("SKILL.md", "`gui-unowned` and `confirmation=not-attempted` alone do not authorize pickup."),
      },
      {
        label: "unknown autoload exit codes fail closed instead of falling through",
        file: "scripts/handoff_to_codex.sh",
        ok: contains("scripts/handoff_to_codex.sh", "reason=autoload-unexpected-status"),
      },
    ]),
    check("REQ-017", "No Codex CLI: legacy CLI-backed modes fail before transport access or child launch.", [
      {
        label: "SKILL.md states the no-CLI wrapper contract and its one runtime exception",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", "The IPC tooling does not invoke the Codex CLI from PATH.") &&
          contains("SKILL.md", "Only `--deliver queue` starts a Codex binary"),
      },
      {
        label: "all removed modes have stable errors before transport initialization",
        file: "scripts/handoff_to_codex.sh",
        // Assert each removed-mode error is present AND exits nonzero before transport
        // init. Anchored to the three removed-mode errors specifically -- NOT a count of
        // all `exit 64`, which other unrelated validation (e.g. an invalid retention
        // value) may also legitimately use.
        ok:
          transportInit > 0 &&
          removedModeErrors.every((needle) => {
            const index = handoffText.indexOf(needle);
            return index >= 0 && index < transportInit;
          }) &&
          ["--app", "--open", "--exec"].every((flag) =>
            new RegExp(`--${flag.slice(2)}\\)[\\s\\S]{0,300}?exit 64`).test(handoffText),
          ),
      },
      {
        label: "wrapper contains no Codex CLI lookup, helper, or invocation",
        file: "scripts/handoff_to_codex.sh",
        ok:
          !contains("scripts/handoff_to_codex.sh", "need_codex") &&
          !contains("scripts/handoff_to_codex.sh", /command\s+-v\s+codex/) &&
          !contains("scripts/handoff_to_codex.sh", /\bcodex(?:\.exe)?\s+(?:app|resume|exec|--version)\b/),
      },
    ], "Static ordering and source greps are backed by hermetic tests that run every removed flag under a poisoned pre-transport environment and retain the Codex stub as an invocation tripwire."),
    check("REQ-011", "Future controlled write re-proof is dry-run-first and evidence-backed.", [
      {
        label: "write proof harness exists",
        file: "scripts/codex_ipc_write_proof.mjs",
        ok: existsSync(skillPath("scripts/codex_ipc_write_proof.mjs")),
      },
      {
        label: "write proof harness requires explicit live-send gates",
        file: "scripts/codex_ipc_write_proof.mjs",
        ok:
          contains("scripts/codex_ipc_write_proof.mjs", "Dry-run is the default") &&
          contains("scripts/codex_ipc_write_proof.mjs", "--send requires --ack-live-write"),
      },
      {
        label: "write proof certifies exact client-result parity before reporting send success",
        file: "scripts/codex_ipc_write_proof.mjs",
        ok:
          writeProofSendMarkerTask.length > 0 &&
          [
            /commandReportedSuccess\s*=\s*command\.ok\s*&&\s*parsed\?\.ok\s*===\s*true/,
            /targetThreadBound\s*=\s*parsed\?\.targetThreadId\s*===\s*opts\.threadId/,
            /responseReportedSuccess\s*=\s*parsed\?\.response\?\.resultType\s*===\s*"success"/,
            /clientReportedSuccess\s*=\s*commandReportedSuccess\s*&&\s*targetThreadBound\s*&&\s*responseReportedSuccess/,
            /exactOneTargetSend\s*=\s*followerRequests\.length\s*===\s*1\s*&&\s*matchingFollowerRequests\.length\s*===\s*1/,
            /clientResultCertified\s*=\s*clientReportedSuccess\s*&&\s*exactOneTargetSend/,
            /ok:\s*clientResultCertified/,
          ].every((anchor) => anchor.test(writeProofSendMarkerTask)),
      },
      {
        label: "write proof exposes one baseline authorization boundary and returned-turn verification surfaces",
        file: "scripts/codex_ipc_write_proof.mjs",
        ok:
          contains(
            "scripts/codex_ipc_write_proof.mjs",
            /export\s+function\s+authorizeBaselineAndSend\s*\(/,
          ) &&
          contains(
            "scripts/codex_ipc_write_proof.mjs",
            /authorizeBaselineAndSend\s*\(\s*opts\s*,\s*rolloutBaselineActivity\s*,\s*before\s*\)/,
          ) &&
          contains("scripts/codex_ipc_write_proof.mjs", /validatePreSendSnapshot\s*\(\s*opts\s*,\s*before\s*\)/) &&
          contains("scripts/codex_ipc_write_proof.mjs", /collectPostSendEvidence\s*\(\s*opts\s*,/) &&
          contains("scripts/codex_ipc_write_proof.mjs", /resolveSendTurnId\s*\(\s*normalizedSend\s*\)/) &&
          contains("scripts/codex_ipc_write_proof.mjs", /expectedTurnId\s*:\s*sendTurnId/) &&
          contains("scripts/codex_ipc_write_proof.mjs", /expectedThreadId\s*:\s*opts\.threadId/) &&
          contains("scripts/codex_ipc_write_proof.mjs", "sent-but-unverified") &&
          contains("scripts/codex_ipc_write_proof.mjs", "retrySafe: false"),
      },
      {
        label: "rollout owner integrity is file-global, record-bound, lineage-aware, and survives cursor and locator handoffs",
        file: "scripts/codex_ipc_rollout_reader.mjs",
        ok:
          contains("scripts/codex_ipc_rollout_reader.mjs", "rollout-owner-invalid") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "rollout-owner-mismatch") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "rollout-thread-id-invalid") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "rollout-thread-id-mismatch") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "const ownerLineage = advanceRolloutOwnerLineage(value, {") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "const forkedFromId = normalizedUuid(value?.payload?.forked_from_id);") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "const recordOwner = recordThreadIdentity(value);") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "firstRecordAnchorSha256") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "first-record-changed") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "prefixEndOffset: finalConsumedPrefixAnchor.endOffset") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "diagnostic(\"consumed-prefix-changed\"") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "function assertDeadlineOpen(deadlineReached) {") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "finalDeadlineExceeded") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "if (deadlineExpired) pollDiagnostics.push(\"deadline-exceeded\");") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "previous.canonicalPath !== identity.canonicalPath") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "function sameLogicalUserDelivery(left, right) {") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "return sharedItemId;") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "const inertResponseItem = envelopeType === \"response_item\" && payloadType === \"compaction\";") &&
          contains("scripts/codex_ipc_wait.mjs", "rolloutThreadId: options.threadId") &&
          contains("scripts/codex_ipc_rollout_observe.mjs", "rolloutThreadId: options.threadId") &&
          contains("scripts/codex_ipc_reply_harvest.mjs", "rolloutThreadId: threadId") &&
          contains("scripts/codex_ipc_session_inspect.mjs", "ownerIntegrityDiagnostics") &&
          contains("SKILL.md", "A distinct later `user_message` in that turn also invalidates the dispatch binding") &&
          contains("SKILL.md", "same non-empty item identity") &&
          contains("SKILL.md", "The read deadline covers prefix hashing") &&
          contains("references/architecture.md", "digest of the entire consumed prefix") &&
          contains("references/architecture.md", "same non-empty item identity") &&
          contains("references/architecture.md", "The read deadline covers prefix hashing"),
      },
      {
        label: "post-update revalidation includes the proof harness in its required-file checks",
        file: "scripts/codex_ipc_revalidate.mjs",
        ok: contains("scripts/codex_ipc_revalidate.mjs", "scripts/codex_ipc_write_proof.mjs"),
      },
    ], "Static checks lock stable harness surfaces only. Hermetic rollout-reader and session-inspector suites behaviorally prove that incomplete, open, and ambiguous baselines invoke zero sends and that one closed certified baseline invokes exactly one stub send. Live write re-proof still starts a real turn and must remain explicit/operator-approved."),
    check("REQ-018", "Producer denied-reply protocol: one attempt, no retry, full result in the final agent message.", [
      {
        label: "handoff scaffold instructs one attempt, no retry, and the full result in the final message",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", "attempt to write the printed reply path exactly once") &&
          contains("scripts/handoff_to_codex.sh", "do NOT retry") &&
          contains("scripts/handoff_to_codex.sh", "the full substantive result") &&
          contains("scripts/handoff_to_codex.sh", "A one-line denial with no result is a contract violation"),
      },
      {
        label: "SKILL.md documents the denied-reply producer protocol and the opt-in recovery path",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", "Producer denied-reply protocol") &&
          contains("SKILL.md", "the full substantive result") &&
          contains("SKILL.md", "--accept-rollout-fallback"),
      },
      {
        label: "final-message reply mode is explicit, --ipc only, names no reply file, and records itself in the envelope",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", 'REPLY_MODE="file"') &&
          contains("scripts/handoff_to_codex.sh", "file|final-message) REPLY_MODE=\"$2\" ;;") &&
          contains("scripts/handoff_to_codex.sh", "Reply mode: final-message. When finished, put your complete reply/result in your final agent") &&
          contains("scripts/handoff_to_codex.sh", "Do NOT write a reply file for this handoff") &&
          contains("scripts/codex_ipc_replies.sh", 'ROLLOUT_ANSWERED["${thread}/${dispatch}"]=1') &&
          contains("SKILL.md", "--reply-mode final-message") &&
          contains("references/handoff-template.md", "Final-message reply mode"),
      },
      {
        label: "handoff template carries the denied-reply completion obligation",
        file: "references/handoff-template.md",
        ok:
          contains("references/handoff-template.md", "Denied reply write") &&
          contains("references/handoff-template.md", "attempt to write the printed reply path exactly once") &&
          contains("references/handoff-template.md", "the full substantive result"),
      },
    ], "Static prose lock only: it proves the mandatory instruction bytes are present, not that a follower runtime honored them."),
    check("REQ-019", "The completion waiter is on every easy-path surface with the OQ-4 re-certification caveat.", [
      {
        label: "SKILL.md teaches the bounded codex_ipc_wait with the D2 fallback flag",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", "codex_ipc_wait") &&
          contains("SKILL.md", "--accept-rollout-fallback"),
      },
      {
        label: "bundled quickstart shows a runnable codex_ipc_wait",
        file: "examples/quickstart.md",
        ok: contains("examples/quickstart.md", "codex_ipc_wait.mjs"),
      },
      {
        label: "bundled troubleshooting carries the six-token wait triage and codex_ipc_wait",
        file: "references/troubleshooting.md",
        ok: contains("references/troubleshooting.md", "codex_ipc_wait"),
      },
      {
        label: "SKILL.md carries both waiter branches, eligible-source exhaustion, and the OQ-4 marker",
        file: "SKILL.md",
        ok: hasWaiterContract("SKILL.md"),
      },
      {
        label: "the bundled quickstart carries both waiter branches, eligible-source exhaustion, and the OQ-4 marker",
        file: "examples/quickstart.md",
        ok: hasWaiterContract("examples/quickstart.md"),
      },
      {
        label: "bundled troubleshooting carries both waiter branches, eligible-source exhaustion, and the OQ-4 marker",
        file: "references/troubleshooting.md",
        ok: hasWaiterContract("references/troubleshooting.md"),
      },
      {
        label: "the wrapper prints one shared runnable WAIT: hint for safe manual preparation and accepted live success",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", "print_wait_hint") &&
          contains("scripts/handoff_to_codex.sh", "--accept-rollout-fallback --budget-ms 1800000 --interval-ms 1000"),
      },
    ], "Static easy-path/reference lock only: it proves the wait references and OQ-4 caveat bytes are present, not their runtime effect."),
    check("REQ-020", "Every live attempt is bound to one intended running Desktop host; activation is separately opt-in and fail-closed.", [
      {
        label: "host-policy refusal preserves pickup after target eligibility is established",
        file: "scripts/handoff_to_codex.sh",
        // The only line allowed between the RESULT line and the pickup is the router-absent queue hint.
        ok: /report_host_policy_refusal\(\) \{\n[^\n]*\n[^\n]*confirmation=not-attempted[^\n]*\n(?:[ \t]*\[\[ "\$HOST_POLICY_REFUSAL_REASON" != "router-absent" \]\] \|\| print_queue_hint\n)?\s*fallback\n\s*\}/.test(handoffText) &&
          handoffText.indexOf('if [[ -n "$TARGET_REFUSAL_REASON" ]]') < handoffText.indexOf("report_host_policy_refusal()"),
      },
      {
        label: "shared host policy defaults to autoload off and the package intended host",
        file: "scripts/codex_ipc_host_policy.ps1",
        ok:
          contains("scripts/codex_ipc_host_policy.ps1", "$autoloadValue = 'off'") &&
          contains("scripts/codex_ipc_host_policy.ps1", "-Value 'package' -Source 'default'") &&
          contains("scripts/codex_ipc_host_policy.ps1", "host-policy.json") &&
          contains("scripts/codex_ipc_host_policy.ps1", "GetEnvironmentVariable('USERPROFILE')") &&
          contains("scripts/codex_ipc_host_policy.ps1", "GetEnvironmentVariable('HOME')") &&
          contains("scripts/codex_ipc_host_policy.ps1", "IPC root must be nonempty"),
      },
      {
        label: "host policy refuses incomplete, absent, mixed, or duplicate GUI identity evidence",
        file: "scripts/codex_ipc_host_policy.ps1",
        ok:
          contains("scripts/codex_ipc_host_policy.ps1", "host-inventory-incomplete") &&
          contains("scripts/codex_ipc_host_policy.ps1", "intended-host-not-running") &&
          contains("scripts/codex_ipc_host_policy.ps1", "other-desktop-host-running") &&
          contains("scripts/codex_ipc_host_policy.ps1", /eligible\s*=\s*\(\$Inventory\.complete\s+-and\s+\$intendedCount\s+-eq\s+1\s+-and\s+\$otherCount\s+-eq\s+0\)/),
      },
      {
        label: "the GUI's Node utility process anchors a runtime only as the GUI's direct, same-executable child",
        file: "scripts/codex_ipc_host_policy.ps1",
        ok:
          contains("scripts/codex_ipc_host_policy.ps1", "function Test-CodexIpcNodeServiceLauncher") &&
          contains("scripts/codex_ipc_host_policy.ps1", "--utility-sub-type=node\\.mojom\\.NodeService(\\s|$)") &&
          contains("scripts/codex_ipc_host_policy.ps1", /if \(\$parentKey -eq \[string\]\$Process\.pid -or -not \$GuiById\.ContainsKey\(\$parentKey\)\) \{ return \$false \}/) &&
          contains("scripts/codex_ipc_host_policy.ps1", /-not \[string\]::Equals\(\$path, \$guiPath, \[System\.StringComparison\]::OrdinalIgnoreCase\)\) \{ return \$false \}/) &&
          contains("scripts/codex_ipc_host_policy.ps1", "'--__codex-windows-mxc'"),
      },
      {
        label: "wrapper invokes the send gate inside every live attempt and never activates an alternate host",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", "host_policy_send()") &&
          contains("scripts/handoff_to_codex.sh", /send_live\(\)[\s\S]{0,1200}?if ! host_policy_send; then[\s\S]{0,500}?codex_ipc_client\.mjs/) &&
          contains("scripts/handoff_to_codex.sh", "-Purpose send") &&
          contains("scripts/handoff_to_codex.sh", 'if [[ "$HOST_AUTOLOAD_EFFECTIVE" == "off" ]]') &&
          contains("scripts/handoff_to_codex.sh", 'if [[ "$HOST_INTENDED_KIND_EFFECTIVE" != "package" ]]'),
      },
      {
        label: "real activation requires fresh qualified package and effective-handler evidence",
        file: "scripts/codex_ipc_host_policy.ps1",
        ok:
          contains("scripts/codex_ipc_host_policy.ps1", "no event-history-only path may return 'clear'") &&
          contains("scripts/codex_ipc_host_policy.ps1", "effective-handler-unqualified") &&
          contains("scripts/codex_ipc_host_policy.ps1", "protocol-registration-unproven") &&
          contains("scripts/codex_ipc_host_policy.ps1", "package-update-unknown"),
      },
      {
        label: "autoload helper runs a fresh activation gate before the sole protocol launch and exposes refusal exit 6",
        file: "scripts/codex_ipc_autoload.ps1",
        ok:
          contains("scripts/codex_ipc_autoload.ps1", "Invoke-CodexIpcActivationGate -Phase 'pre-foreground'") &&
          contains("scripts/codex_ipc_autoload.ps1", /Invoke-CodexIpcProtocolActivation[\s\S]*?Invoke-CodexIpcActivationGate -Phase 'pre-activation'[\s\S]*?Start-Process -FilePath "codex:\/\/threads\/\$ConversationId"/) &&
          contains("scripts/codex_ipc_autoload.ps1", "exit 6") &&
          contains("scripts/codex_ipc_autoload.ps1", "MOCK_FOREGROUND_PROCESS_BOUND") &&
          contains("scripts/codex_ipc_autoload.ps1", "MOCK_FOREGROUND_PATH_BOUND") &&
          contains("scripts/codex_ipc_autoload.ps1", "mock-inputs-require-dry-run") &&
          contains("scripts/codex_ipc_autoload.ps1", "Test-CodexAlternateForeground") &&
          contains("scripts/codex_ipc_autoload.ps1", "foreground-alternate-host"),
      },
      {
        label: "a proven 26.1117+ intended host is refused inside the send gate, before the client, with the pickup line",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/codex_ipc_host_policy.ps1", "return ([version]::new($parsed.Major, $parsed.Minor) -lt [version]::new(26, 1117))") &&
          contains("scripts/codex_ipc_host_policy.ps1", "intendedHostVersion = $intendedHostVersion") &&
          contains("scripts/codex_ipc_host_policy.ps1", "routerExpected = $routerExpected") &&
          contains("scripts/handoff_to_codex.sh", 'if (routerExpected === false && typeof hostVersion !== "string") process.exit(1);') &&
          contains("scripts/handoff_to_codex.sh", 'HOST_POLICY_REFUSAL_REASON="router-absent"') &&
          /host_policy_send\(\) \{[\s\S]*HOST_POLICY_REFUSAL_REASON="router-absent"[\s\S]*?\n    \}\n    report_host_policy_refusal\(\) \{/.test(handoffText),
      },
      {
        label: "that refusal points to --deliver queue instead of pasting, only when the intended runtime is resolved",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh",
            '[[ "$HOST_POLICY_REFUSAL_REASON" != "router-absent" ]] || print_queue_hint') &&
          contains("scripts/handoff_to_codex.sh",
            "re-send this handoff with --deliver queue instead of pasting the pickup line below") &&
          contains("scripts/handoff_to_codex.sh", "--deliver queue needs the host policy's intendedRuntime resolved") &&
          matchCount("scripts/handoff_to_codex.sh", /print_queue_hint/g) === 2,
      },
      {
        label: "a connect-phase failure is pre-write non-admission only in its exact structure, on the first attempt and every retry",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/codex_ipc_client.mjs", "if (routerPipePresent(opts.pipePath) === false) {") &&
          contains("scripts/codex_ipc_client.mjs", 'phase: "connect",') &&
          contains("scripts/codex_ipc_client.mjs", "sentRequests: [],") &&
          contains("scripts/handoff_to_codex.sh", 'value?.phase === "connect" &&') &&
          contains("scripts/handoff_to_codex.sh", "value.sentRequests.length === 0 &&") &&
          contains("scripts/handoff_to_codex.sh", "RESULT: gui-unowned -- reason=router-absent -- confirmation=not-attempted") &&
          contains("scripts/handoff_to_codex.sh", "RESULT: gui-unowned -- reason=router-unreachable -- confirmation=not-attempted") &&
          initialLiveSendPath.includes("report_router_connect_failure_if_any") &&
          postAutoloadRetryPath.includes("report_router_connect_failure_if_any"),
      },
      {
        label: "wrapper pins the complete host and activation refusal vocabulary and the multi-cause no-client observation",
        file: "scripts/handoff_to_codex.sh",
        ok:
          [
            "host-policy-unavailable",
            "host-policy-invalid",
            "host-inventory-incomplete",
            "intended-host-not-running",
            "other-desktop-host-running",
            "autoload-disabled",
            "protocol-host-not-package",
            "codex-foreground-deferred",
            "foreground-unidentified",
            "autoload-helper-unavailable",
            "foreground-restore-unproven",
            "foreground-switch-unacknowledged",
            "autoload-policy-refused",
            "autoload-unexpected-status",
            "autoload-incomplete",
          ].every((token) => handoffText.includes(token)) &&
          handoffText.includes("Router answered no-client-found") &&
          handoffText.includes("this token has several possible causes"),
      },
      {
        label: "bundled operator contract documents defaults, precedence, alternate-host containment, and current activation refusal",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", "wrapper flag, environment") &&
          contains("SKILL.md", "`${CODEX_IPC_ROOT}/host-policy.json`, then defaults") &&
          contains("SKILL.md", "The defaults are `autoload=off` and") &&
          contains("SKILL.md", "For standalone policy or helper use") &&
          contains("SKILL.md", "foreground-alternate-host") &&
          contains("SKILL.md", "Alternate intended hosts are never protocol-activated") &&
          contains("SKILL.md", "currently refuses with `autoload-policy-refused`"),
      },
      {
        label: "revalidation syntax-checks and executes the policy before any optional live read probe",
        file: "scripts/codex_ipc_revalidate.mjs",
        ok:
          contains("scripts/codex_ipc_revalidate.mjs", "scripts/codex_ipc_host_policy.ps1") &&
          contains("scripts/codex_ipc_revalidate.mjs", "host policy syntax validation failed; policy was not executed") &&
          contains("scripts/codex_ipc_revalidate.mjs", "optional live IPC read probe suppressed") &&
          contains("scripts/codex_ipc_revalidate.mjs", "guiHosts: guiHosts.map(projectHost)") &&
          contains("scripts/codex_ipc_revalidate.mjs", "appServers: appServers.map(projectHost)"),
      },
    ], "Static source evidence only. Hermetic policy and wrapper suites exercise configuration precedence, host-cardinality refusal, alternate-host containment, activation evidence, and fresh retry gates; no live Desktop activation is performed."),
    check("REQ-021", "Persistent client model or effort overrides require explicit acknowledgement and nonempty trimmed values.", [
      {
        label: "client parses the dedicated acknowledgement and rejects unacknowledged or empty overrides",
        file: "scripts/codex_ipc_client.mjs",
        ok:
          contains("scripts/codex_ipc_client.mjs", 'case "--ack-thread-settings-change":') &&
          contains("scripts/codex_ipc_client.mjs", "opts.ackThreadSettingsChange = true") &&
          contains(
            "scripts/codex_ipc_client.mjs",
            'for (const [key, flag] of [["model", "--model"], ["effort", "--effort"]])',
          ) &&
          contains("scripts/codex_ipc_client.mjs", "opts[key] = opts[key].trim()") &&
          contains("scripts/codex_ipc_client.mjs", "if (!opts[key])") &&
          contains(
            "scripts/codex_ipc_client.mjs",
            "(opts.model !== null || opts.effort !== null) && !opts.ackThreadSettingsChange",
          ),
      },
      {
        label: "client usage states persistence and requires acknowledgement even for dry-run request generation",
        file: "scripts/codex_ipc_client.mjs",
        ok:
          contains("scripts/codex_ipc_client.mjs", "rewrites the thread's stored model with it") &&
          contains("scripts/codex_ipc_client.mjs", "rewrites the thread's stored reasoning effort with it") &&
          contains("scripts/codex_ipc_client.mjs", "require --ack-thread-settings-change even in dry-run mode"),
      },
      {
        label: "maintained wrapper and write-proof caller omit model and effort overrides",
        file: "scripts/handoff_to_codex.sh",
        ok:
          matchCount("scripts/handoff_to_codex.sh", /--model|--effort/g) === 0 &&
          matchCount("scripts/codex_ipc_write_proof.mjs", /--model|--effort/g) === 0 &&
          contains("SKILL.md", "requires a nonempty trimmed value plus `--ack-thread-settings-change`"),
      },
    ], "Static client/caller evidence only. The hermetic router-contract suite exercises missing acknowledgements, whitespace values, acknowledged values, and acknowledgement-only omission without contacting the pipe."),
    check("REQ-022", "Goal setup is explicit and agent-facing Desktop delivery guidance preserves operator authority.", [
      {
        label: "goal setup defaults off and the wrapper restores the exact request only behind --request-goal",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", "REQUEST_GOAL=0") &&
          contains("scripts/handoff_to_codex.sh", "--request-goal)") &&
          contains("scripts/handoff_to_codex.sh", 'if [[ "$REQUEST_GOAL" -eq 1 ]]') &&
          contains(
            "scripts/handoff_to_codex.sh",
            "set your \\`/goal\\` to a concise summary of it",
          ),
      },
      {
        label: "SKILL.md assigns host lifecycle and direct sending to the operator boundary",
        file: "SKILL.md",
        ok:
          contains(
            "SKILL.md",
            "The dispatching agent never closes, restarts, launches, or signals a Desktop host, and never opens `codex://` itself. Host lifecycle belongs to the operator.",
          ) &&
          contains(
            "SKILL.md",
            "The one exception is the queue waiter's guarded wake (`codex_ipc_wake.ps1`, see Queue wake): a short-lived second instance of the running alternate host that forwards one wake URL to that App and exits. It never starts a separate App, uses protocol activation, or stops or signals any process.",
          ) &&
          contains(
            "SKILL.md",
            "Agents never run `codex_ipc_client.mjs` with `--send` directly. The maintained wrapper and write-proof harness are its only permitted sending callers.",
          ) &&
          contains(
            "SKILL.md",
            "A `--model` or `--effort` override changes stored thread settings and requires the operator's explicit intent.",
          ),
      },
      {
        label: "wrapper assigns manual pickup to the intended Desktop host without a codex:// instruction",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains(
            "scripts/handoff_to_codex.sh",
            "Open the thread in your intended Desktop host's window, then paste:",
          ) &&
          !contains(
            "scripts/handoff_to_codex.sh",
            /\b(?:open|visit)\b[^\n]*codex:\/\/threads/i,
          ),
      },
    ], "Static instruction checks only: they prove the required guidance bytes are present, not that an agent obeyed them. Hermetic wrapper and payload-parity suites prove default-off and explicit opt-in rendering without live IPC."),
    check("REQ-023", "DB-designated rollout pages propagate end to end and direct successor pages fail closed without auto-hopping.", [
      {
        label: "wrapper passes the parsed DB-designated page and inspector discovery scope to observation and the waiter",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", 'selection?.authority === "db.rollout_path"') &&
          contains("scripts/handoff_to_codex.sh", "value?.rollout?.primary?.parsedOk === true") &&
          contains("scripts/handoff_to_codex.sh", 'observe_args+=(--rollout-path "$INSPECT_ROLLOUT_PATH")') &&
          contains("scripts/handoff_to_codex.sh", 'wait_args+=(--rollout-path "$INSPECT_ROLLOUT_PATH")') &&
          contains("scripts/handoff_to_codex.sh", 'const sessionsRoot = portablePath(value?.rollout?.sessionsRoot);') &&
          contains("scripts/handoff_to_codex.sh", 'observe_args+=(--sessions-root "$INSPECT_SESSIONS_ROOT")') &&
          contains("scripts/handoff_to_codex.sh", 'wait_args+=(--sessions-root "$INSPECT_SESSIONS_ROOT")'),
      },
      {
        label: "reader owns the SQLite-free direct-successor veto and its fixed diagnostic codes",
        file: "scripts/codex_ipc_rollout_reader.mjs",
        ok:
          contains("scripts/codex_ipc_rollout_reader.mjs", "export function assessRolloutPageSupersession") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", '"dispatch-history-abandoned"') &&
          contains("scripts/codex_ipc_rollout_reader.mjs", '"rollout-page-superseded"') &&
          contains("scripts/codex_ipc_rollout_reader.mjs", '"page-supersession-unproven"') &&
          matchCount("scripts/codex_ipc_rollout_reader.mjs", /node:sqlite/g) === 0,
      },
      {
        label: "append-only growth of the bound page is a stale snapshot that never certifies; a shrink stays unproven",
        file: "scripts/codex_ipc_rollout_reader.mjs",
        ok:
          contains("scripts/codex_ipc_rollout_reader.mjs", "!cutoffIsRecordBoundary(rolloutPath, options.expectedSize)") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", 'return unproven("bound-page-size-changed");') &&
          contains("scripts/codex_ipc_rollout_reader.mjs", 'return pageAssessment("stale", "page-snapshot-stale", {') &&
          contains("scripts/codex_ipc_wait.mjs", 'if (assessment.status === "stale") {') &&
          contains("scripts/codex_ipc_wait.mjs", 'const resolved = page === "current"') &&
          contains("scripts/codex_ipc_rollout_observe.mjs", 'if (assessment.status === "stale") {') &&
          contains("scripts/codex_ipc_rollout_observe.mjs", 'if (page === "current" && admissionObserved && !hardReadFailure) {') &&
          contains("scripts/codex_ipc_reply_harvest.mjs", 'if (pageAssessment.status === "stale") {'),
      },
      {
        label: "rollout replies are materialized only by explicit opt-in, after certification, beside the envelope, never over anything",
        file: "scripts/codex_ipc_reply_harvest.mjs",
        ok:
          contains("scripts/codex_ipc_reply_harvest.mjs", "export function materializeDispatch(options)") &&
          contains("scripts/codex_ipc_reply_harvest.mjs", 'descriptor = fs.openSync(temp, "wx", 0o600);') &&
          contains("scripts/codex_ipc_reply_harvest.mjs", "fs.linkSync(temp, target);") &&
          contains("scripts/codex_ipc_reply_harvest.mjs", 'if (lstatOrNull(replyPath)) return materializeRefused("primary-present");') &&
          contains("scripts/codex_ipc_reply_harvest.mjs", 'return materializeRefused("dispatch-id-reused", harvested.diagnostics);') &&
          contains("scripts/codex_ipc_reply_harvest.mjs", 'if (harvested.source !== "rollout-fallback") {') &&
          contains("scripts/codex_ipc_reply_harvest.mjs", 'return materializeRefused("body-too-large", [], { sourceBytes: harvested.sourceBytes });') &&
          contains("scripts/codex_ipc_reply_harvest.mjs", "export const MATERIALIZED_REPLY_SUFFIX = \".reply.rollout.md\";") &&
          contains("scripts/codex_ipc_wait.mjs", "--materialize-reply requires --accept-rollout-fallback") &&
          contains("scripts/codex_ipc_wait.mjs", 'result.replySource === "rollout-fallback") {') &&
          contains("scripts/handoff_to_codex.sh", "--status-exit-codes --materialize-reply)") &&
          contains("scripts/handoff_to_codex.sh", "-name '*.reply.rollout.md' -o -name '*.reply.rollout.json'") &&
          contains("scripts/codex_ipc_replies.sh", 'reply_source="rollout-materialized"') &&
          !contains("scripts/codex_ipc_replies.sh", "--materialize"),
      },
      {
        label: "archived (zstd) pages never become record sources, and an archived paginated page is read for the veto or fails it closed",
        file: "scripts/codex_ipc_rollout_reader.mjs",
        ok:
          contains("scripts/codex_ipc_rollout_reader.mjs", "export function parseRolloutArchiveBasename") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "(filename.archived ? archives : matches).push(candidate);") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "validateCandidate(candidatePath, threadId, { archived })") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", '"archive-invalid" : "archive-unsupported"'),
      },
      {
        label: "settings-only response items are admitted only in their census shape; steer input stays drift",
        file: "scripts/codex_ipc_rollout_reader.mjs",
        ok:
          contains("scripts/codex_ipc_rollout_reader.mjs", "function settingsResponseItem(envelopeType, payloadType, body)") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", '["configuration_update", new Set(["type", "reasoning"])]') &&
          contains("scripts/codex_ipc_rollout_reader.mjs", '["additional_tools", new Set(["type", "id", "role", "tools"])]') &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "Object.keys(body).every((key) => keys.has(key))") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", 'body.role === "developer"') &&
          matchCount("scripts/codex_ipc_rollout_reader.mjs", /native_steer_ownership/g) === 1 &&
          !contains("scripts/codex_ipc_rollout_reader.mjs", /RESPONSE_TYPES = new Set\(\[[^\]]*"(?:configuration_update|additional_tools)"/),
      },
      {
        label: "observer, waiter, and harvester share the same SQLite-free page assessor",
        file: "scripts/codex_ipc_rollout_observe.mjs",
        ok:
          contains("scripts/codex_ipc_rollout_observe.mjs", "assessRolloutPageSupersession") &&
          contains("scripts/codex_ipc_wait.mjs", "assessRolloutPageSupersession") &&
          contains("scripts/codex_ipc_reply_harvest.mjs", "assessRolloutPageSupersession") &&
          matchCount("scripts/codex_ipc_rollout_observe.mjs", /node:sqlite/g) === 0 &&
          matchCount("scripts/codex_ipc_wait.mjs", /node:sqlite/g) === 0 &&
          matchCount("scripts/codex_ipc_reply_harvest.mjs", /node:sqlite/g) === 0,
      },
      {
        label: "reply viewer exposes explicit or single-inspection page selection only for UUID scope",
        file: "scripts/codex_ipc_replies.sh",
        ok:
          contains("scripts/codex_ipc_replies.sh", "--rollout-path and --derive-rollout-path are mutually exclusive") &&
          contains("scripts/codex_ipc_replies.sh", "rollout page selection requires -c with a Codex conversation UUID") &&
          contains("scripts/codex_ipc_replies.sh", 'node "$INSPECTOR" --thread "$CONV" --tail-events 1 --summary') &&
          contains("scripts/codex_ipc_replies.sh", "const db = value?.dbThread;") &&
          contains("scripts/codex_ipc_replies.sh", "const thread = db?.thread;") &&
          contains("scripts/codex_ipc_replies.sh", "db?.exists === true") &&
          contains("scripts/codex_ipc_replies.sh", "db?.readOnlyOpenOk === true") &&
          contains("scripts/codex_ipc_replies.sh", "could not obtain a trusted database-designated page"),
      },
      {
        label: "operator and architecture guidance preserve page binding, fixed diagnostics, and no auto-hop",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", "never auto-hops or stitches records onto a successor") &&
          contains("SKILL.md", "`ROLLOUT-PAGE:` line") &&
          contains("references/architecture.md", /never auto-hops or stitches\s+records/) &&
          contains("references/architecture.md", "`--derive-rollout-path`") &&
          contains("references/architecture.md", "`ROLLOUT-PAGE:` guidance"),
      },
    ], "Static source evidence only. Hermetic reader, observer, waiter, harvester, viewer, and wrapper suites exercise page propagation and supersession refusal without SQLite access, Desktop activation, or live IPC."),
    check("REQ-024", "Thread-bound manual delivery preserves UUID/reply correlation and exits before every live effect.", [
      {
        label: "the parser defaults IPC delivery to live and accepts one explicit manual selector while rejecting live-only flag combinations",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", 'DELIVERY="live"') &&
          contains("scripts/handoff_to_codex.sh", "--deliver live|manual") &&
          contains("scripts/handoff_to_codex.sh", "ERROR: --deliver may be supplied only once.") &&
          contains("scripts/handoff_to_codex.sh", "ERROR: --deliver manual cannot be combined with live-only host or foreground flags."),
      },
      {
        label: "the safe manual branch prints correlated pickup, optional fixed page guidance, and WAIT without live result or live helpers",
        file: "scripts/handoff_to_codex.sh",
        ok:
          manualPreparationPath.length > 0 &&
          [
            "read \\\"${OUTBOUND}\\\" and proceed",
            "print_reply_route",
            "ROLLOUT-PATH: Supply the inspector's database-designated page with --rollout-path <path>.",
            "print_wait_hint",
            "exit 0",
          ].every((anchor) => manualPreparationPath.includes(anchor)) &&
          contains("scripts/handoff_to_codex.sh", 'echo "Codex\'s reply will be written to ${INBOUND} (Claude Code reads it)."') &&
          !/RESULT:|host_policy_send|send_live|observe_rollout|powershell\.exe|codex_ipc_client|codex_ipc_autoload/.test(
            manualPreparationPath,
          ),
      },
      {
        label: "the safe manual exit precedes host policy, client send, rollout observer, and activation helper definitions",
        file: "scripts/handoff_to_codex.sh",
        ok:
          manualPreparationStart >= 0 &&
          firstLiveOnlyDefinitions.every((index) => index > manualPreparationStart),
      },
      {
        label: "unsafe manual targets retain a fixed refusal contract with no live result taxonomy",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", "ERROR: manual delivery refused -- reason=${TARGET_REFUSAL_REASON}") &&
          contains("scripts/handoff_to_codex.sh", 'if [[ "$DELIVERY" == "manual" ]]; then'),
      },
      {
        label: "bundled guidance preserves the public root, operator-owned relocation, fixed fallback anchor, and no-live boundary",
        file: "references/troubleshooting.md",
        ok:
          contains("references/troubleshooting.md", "### Sandboxed thread rollout fallback") &&
          contains("references/troubleshooting.md", "--ipc <uuid> --deliver manual") &&
          contains("references/troubleshooting.md", "The public transport default remains `~/.claude/ipc`.") &&
          contains("references/security-model.md", "exits after safe preparation, before host policy, PowerShell") &&
          contains("references/security-model.md", "no live `RESULT:` line"),
      },
    ], "Static installed-skill evidence only. Repository release suites separately exercise manual refusal, live-effect tripwires, and sandboxed rollout fallback. Manual preparation makes no live IPC, Desktop-state, reply-writability, or runtime compatibility claim."),
    check("REQ-025", "Correlated terminal diagnostics are privacy-bounded facts and do not alter the waiter or reply-source contract.", [
      {
        label: "reader caps only the terminal error message and retains model state without its raw value",
        file: "scripts/codex_ipc_rollout_reader.mjs",
        ok:
          contains("scripts/codex_ipc_rollout_reader.mjs", "const TURN_ERROR_EXCERPT_BYTES = 512;") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", "? body.error.message") &&
          contains("scripts/codex_ipc_rollout_reader.mjs", 'if (body.model === null) return { state: "null" };') &&
          contains("scripts/codex_ipc_rollout_reader.mjs", 'if (typeof body.model !== "string") return { state: "invalid" };') &&
          contains("scripts/codex_ipc_rollout_reader.mjs", 'return { state: body.model.trim().length === 0 ? "empty" : "present" };') &&
          !contains("scripts/codex_ipc_rollout_reader.mjs", "codex_error_info"),
      },
      {
        label: "facts are matching-turn, no-output/preterminal diagnostics with fixed codes",
        file: "scripts/codex_ipc_rollout_reader.mjs",
        ok:
          contains("scripts/codex_ipc_rollout_reader.mjs", /if \(!assistantOutput\)[\s\S]*?diagnostic\("turn-error"/) &&
          contains("scripts/codex_ipc_rollout_reader.mjs", /bucket\.appliedModelRecord[\s\S]*?state !== "present"[\s\S]*?diagnostic\("turn-model-state"/) &&
          contains("scripts/codex_ipc_rollout_reader.mjs", /contexts[\s\S]*?item\.line < snapshot\.terminalLine[\s\S]*?\.at\(-1\)/),
      },
      {
        label: "waiter keeps exactly six stdout tokens and viewer forwards only the two named facts",
        file: "scripts/codex_ipc_wait.mjs",
        ok:
          contains("scripts/codex_ipc_wait.mjs", /WAIT_TOKENS = Object\.freeze\(\[\s*"done",\s*"aborted",\s*"superseded",\s*"reply-missing",\s*"pending",\s*"unavailable",\s*\]\)/) &&
          contains("scripts/codex_ipc_wait.mjs", "WAIT_DIAGNOSTIC") &&
          contains("scripts/codex_ipc_replies.sh", '\"(turn-error|turn-model-state)\"'),
      },
      {
        label: "bundled guidance locks disclosure, lifecycle, and operator interpretation",
        file: "references/architecture.md",
        ok:
          contains("references/architecture.md", "capped at 512 UTF-8 bytes") &&
          contains("references/architecture.md", "do not change lifecycle, certification, reply precedence") &&
          contains("references/security-model.md", "sibling error fields and raw model values are discarded") &&
          contains("references/troubleshooting.md", "not proof of host ownership or permission to retry"),
      },
    ], "Static source and prose evidence only. Repository reader, waiter, harvester, and viewer suites provide the behavioral proof; live producer compatibility remains separately gated."),
    check("REQ-026", "Alternate local state roots use narrow aliases with explicit precedence and never become authority.", [
      {
        label: "inspector and waiter resolve flags before nonempty environment aliases and defaults",
        file: "scripts/codex_ipc_session_inspect.mjs",
        ok:
          contains("scripts/codex_ipc_session_inspect.mjs", "process.env.CODEX_IPC_SESSIONS_ROOT || defaultCodexPath(\"sessions\")") &&
          contains("scripts/codex_ipc_session_inspect.mjs", 'case "--sessions-root":') &&
          contains("scripts/codex_ipc_wait.mjs", "raw.rolloutPath || env.CODEX_IPC_ROLLOUT_PATH || null") &&
          contains("scripts/codex_ipc_wait.mjs", "raw.sessionsRoot || env.CODEX_IPC_SESSIONS_ROOT ||") &&
          contains("scripts/codex_ipc_wait.mjs", "same meaning as --sessions-root; flag wins"),
      },
      {
        label: "observer accepts explicit discovery scope before its alias while harvester retains both aliases",
        file: "scripts/codex_ipc_rollout_observe.mjs",
        ok:
          contains("scripts/codex_ipc_rollout_observe.mjs", "raw.rolloutPath || process.env.CODEX_IPC_ROLLOUT_PATH || null") &&
          contains("scripts/codex_ipc_rollout_observe.mjs", "sessionsRoot: raw.sessionsRoot || process.env.CODEX_IPC_SESSIONS_ROOT || undefined") &&
          contains("scripts/codex_ipc_rollout_observe.mjs", 'case "--sessions-root":') &&
          contains("scripts/codex_ipc_reply_harvest.mjs", "rolloutPath: process.env.CODEX_IPC_ROLLOUT_PATH || null") &&
          contains("scripts/codex_ipc_reply_harvest.mjs", "sessionsRoot: process.env.CODEX_IPC_SESSIONS_ROOT || undefined") &&
          contains("scripts/codex_ipc_reply_harvest.mjs", "same validation as --rollout-path; flag wins"),
      },
      {
        label: "bundled matrix excludes CODEX_HOME and states that paths do not grant authority",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", "Local path aliases are intentionally component-scoped") &&
          contains("SKILL.md", "`CODEX_HOME` is not a supported") &&
          contains("SKILL.md", "no configured path establishes page or owner authority") &&
          contains("references/architecture.md", "Local path configuration is deliberately narrow"),
      },
      {
        label: "operator guidance keeps locator timestamps and wrong-host symptoms non-authoritative",
        file: "references/troubleshooting.md",
        ok:
          contains("references/troubleshooting.md", "reset/revert can make an older thread match") &&
          contains("references/troubleshooting.md", "not proof of ownership") &&
          contains("references/troubleshooting.md", "The operator closes the wrong host") &&
          contains("references/troubleshooting.md", "Retry creates another rollout page"),
      },
    ], "Static installed-skill evidence only. Aliases are path inputs, not compatibility or authority claims; hermetic component tests prove precedence and validation."),
    check("REQ-027", "Runtime queue delivery runs only the intended host's proven runtime, once, and never claims non-admission after it ran.", [
      {
        label: "host policy reports a runtime only from the app-server it proved under the one intended GUI",
        file: "scripts/codex_ipc_host_policy.ps1",
        ok:
          contains("scripts/codex_ipc_host_policy.ps1", "function Get-CodexIpcIntendedRuntime") &&
          contains("scripts/codex_ipc_host_policy.ps1", "guiRuntimes = @($guiRuntimes)") &&
          contains("scripts/codex_ipc_host_policy.ps1", "intendedRuntime = $intendedRuntime") &&
          contains("scripts/codex_ipc_host_policy.ps1", "foreach ($guiKey in @($runtimeByGuiId.Keys"),
      },
      {
        label: "the helper launches exactly queue --thread --message from an absolute runtime file, with a timeout and no shell",
        file: "scripts/codex_ipc_queue.mjs",
        ok:
          contains("scripts/codex_ipc_queue.mjs",
            'spawn(runtime, ["queue", "--thread", threadId.toLowerCase(), "--message", message], {') &&
          contains("scripts/codex_ipc_queue.mjs", "!path.isAbsolute(runtime) || !regularFile(runtime)") &&
          contains("scripts/codex_ipc_queue.mjs", "timeout: timeoutMs,") &&
          !contains("scripts/codex_ipc_queue.mjs", /shell:\s*true/) &&
          !contains("scripts/codex_ipc_queue.mjs", /"--(?:resume|remote|config)"|"-c"/),
      },
      {
        label: "only a launch with no process is not-attempted; every outcome after the runtime ran is unknown unless exact",
        file: "scripts/codex_ipc_queue.mjs",
        ok:
          contains("scripts/codex_ipc_queue.mjs", "if (child.error && !child.pid) {") &&
          contains("scripts/codex_ipc_queue.mjs", 'return result("unknown", "queue-timeout"') &&
          contains("scripts/codex_ipc_queue.mjs", 'return result("unknown", "queue-runtime-failed"') &&
          contains("scripts/codex_ipc_queue.mjs", 'return result("unknown", "queue-output-unrecognized"') &&
          contains("scripts/codex_ipc_queue.mjs", 'return result("unknown", "queue-thread-mismatch"') &&
          contains("scripts/codex_ipc_queue.mjs", "if (body.length === 0 || /[\\r\\n]/u.test(body)) return null;"),
      },
      {
        label: "the wrapper's queue route follows the target gate, keeps the shared send gate, expects a routerless host, and suppresses pickup after the runtime ran",
        file: "scripts/handoff_to_codex.sh",
        ok:
          handoffText.indexOf('echo "MANUAL: thread-bound envelope is ready for operator pickup."') > 0 &&
          handoffText.indexOf('if [[ "$DELIVERY" == "queue" ]]; then\n        report_queue_unavailable()') >
            handoffText.indexOf('echo "MANUAL: thread-bound envelope is ready for operator pickup."') &&
          contains("scripts/handoff_to_codex.sh", "if ! host_policy_send queue; then") &&
          contains("scripts/handoff_to_codex.sh", 'if [[ "$route" != "queue" && "$router_expected" == "false" ]]; then') &&
          contains("scripts/handoff_to_codex.sh", 'echo "RESULT: queue-unavailable -- reason=$1 -- confirmation=not-attempted" >&2') &&
          contains("scripts/handoff_to_codex.sh", 'echo "RESULT: failed-closed -- reason=$1 -- confirmation=unknown" >&2') &&
          contains("scripts/handoff_to_codex.sh", 'echo "RESULT: queued -- reason=runtime-accepted -- confirmation=pending -- queueId=${QUEUE_ID}"') &&
          (() => {
            // After the runtime ran: the ambiguity notice, never the pickup line.
            const body = handoffText.match(/report_queue_unknown\(\) \{\n([\s\S]*?)\n        \}\n/)?.[1] || "";
            return body.includes("fallback_ambiguous") && body.includes("exit 1") &&
              !/^\s*fallback\s*$/m.test(body);
          })(),
      },
      {
        label: "the waiter's queue check is opt-in and lazily loads the read-only store reader, so the waiter stays free of node:sqlite",
        file: "scripts/codex_ipc_wait.mjs",
        ok:
          contains("scripts/codex_ipc_wait.mjs", 'await import(new URL("./codex_ipc_queue.mjs", import.meta.url))') &&
          contains("scripts/codex_ipc_wait.mjs", "if (!options.queueItemId) return null;") &&
          contains("scripts/codex_ipc_wait.mjs", "if (queueCheck) await queueCheck(records);") &&
          matchCount("scripts/codex_ipc_wait.mjs", /node:sqlite/g) === 0 &&
          contains("scripts/codex_ipc_queue.mjs", "new DatabaseSync(dbPath, { readOnly: true })"),
      },
      {
        label: "SKILL.md documents queue delivery, its limits, the version-skew rule and the manual fallback",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", "--deliver queue") &&
          contains("SKILL.md", "It never steers") &&
          contains("SKILL.md", "Version-skew rule") &&
          contains("SKILL.md", "`queued-not-started`") &&
          contains("SKILL.md", "RESULT: queued -- reason=runtime-accepted -- confirmation=pending -- queueId=<uuid>"),
      },
    ], "Static evidence backed by hermetic tests with a fake runtime and fixture queue stores. The live queue service's start timing and the real runtime's success sentence are proven only by live acceptance on a scratch thread."),
    check("REQ-028", "The queue wake reaches only the running alternate-host App, through its own executable, once, behind every guard, and never kills a process.", [
      {
        label: "the wake helper launches the intended executable by CreateProcess with the URL last, never by protocol activation, and has no process-stopping call",
        file: "scripts/codex_ipc_wake.ps1",
        ok:
          contains("scripts/codex_ipc_wake.ps1", "$startInfo.FileName = $hostExecutable") &&
          contains("scripts/codex_ipc_wake.ps1", "$startInfo.UseShellExecute = $false") &&
          contains("scripts/codex_ipc_wake.ps1", "$arguments = @(\"--user-data-dir=`\"$userDataDir`\"\", '--single-argument', $wakeUrl)") &&
          contains("scripts/codex_ipc_wake.ps1", "$wakeUrl = \"codex://threads/wake/$threadIdNormalized\"") &&
          matchCount("scripts/codex_ipc_wake.ps1", /Start-Process|Invoke-Item|ShellExecute\s*=\s*\$true|explorer\.exe|cmd(?:\.exe)?\s+\/c\s+start/gi) === 0 &&
          matchCount("scripts/codex_ipc_wake.ps1", /Stop-Process|\.Kill\(|taskkill|Stop-Service/gi) === 0 &&
          matchCount("scripts/codex_ipc_wake.ps1", /\[System\.Diagnostics\.Process\]::Start\(/g) === 1,
      },
      {
        label: "every guard refuses before the launch, mocks require -DryRun, and dry-run never launches",
        file: "scripts/codex_ipc_wake.ps1",
        ok:
          ["unsupported-os", "mock-requires-dry-run", "thread-id-invalid", "host-policy-invalid", "host-not-alternate",
            "host-executable-missing", "caller-integrity-refused", "stock-app-running", "app-not-running",
            "app-root-ambiguous", "app-root-not-intended", "user-data-dir-missing", "lockfile-missing",
            "app-not-responding"].every((code) => contains("scripts/codex_ipc_wake.ps1", `Deny-Wake -Code '${code}'`)) &&
          contains("scripts/codex_ipc_wake.ps1", "if ($callerIntegrity -ne 'medium')") &&
          contains("scripts/codex_ipc_wake.ps1", "if ($DryRun -and -not $MOCK_LAUNCH_BOUND) {") &&
          wakeText.indexOf("Deny-Wake -Code 'app-not-responding'") <
            wakeText.indexOf("[System.Diagnostics.Process]::Start(") &&
          wakeText.indexOf("if ($DryRun -and -not $MOCK_LAUNCH_BOUND) {") <
            wakeText.indexOf("[System.Diagnostics.Process]::Start(") &&
          contains("scripts/codex_ipc_wake.ps1", "$exited = $process.WaitForExit($WAKE_EXIT_TIMEOUT_MS)") &&
          ["wake-launch-not-exited", "host-changed", "wake-launch-exit-nonzero"]
            .every((code) => contains("scripts/codex_ipc_wake.ps1", `$reasons += '${code}'`)),
      },
      {
        label: "the waiter wakes once, only when polling, only on Windows for an alternate host, and --no-wake opts out",
        file: "scripts/codex_ipc_wait.mjs",
        ok:
          contains("scripts/codex_ipc_wait.mjs", "export const QUEUE_WAKE_AFTER_MS = 12000;") &&
          contains("scripts/codex_ipc_wait.mjs", "export const QUEUE_WAKE_NO_EFFECT_MS = 15000;") &&
          contains("scripts/codex_ipc_wait.mjs", 'let wakeState = options.wake === true && budgetMs > 0 ? "pending" : "off";') &&
          contains("scripts/codex_ipc_wait.mjs", 'wakeState = "done";') &&
          contains("scripts/codex_ipc_wait.mjs", 'if (platform !== "win32") {') &&
          contains("scripts/codex_ipc_wait.mjs", 'if (host.kind !== "alternate") {') &&
          contains("scripts/codex_ipc_wait.mjs", 'case "--no-wake":') &&
          contains("scripts/codex_ipc_wait.mjs", 'spawn("powershell.exe", args,') &&
          matchCount("scripts/codex_ipc_wait.mjs", /\.kill\(|process\.kill/g) === 0,
      },
      {
        label: "SKILL.md documents the wake, its guards, --no-wake and the interrupted-thread limit",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", "#### Queue wake") &&
          contains("SKILL.md", "codex://threads/wake/<uuid>") &&
          contains("SKILL.md", "It never uses OS protocol activation") &&
          contains("SKILL.md", "`--no-wake` turns the wake off") &&
          contains("SKILL.md", "The wake cannot start an\nitem on a thread whose last turn was interrupted") &&
          contains("SKILL.md", "`wake-no-effect`"),
      },
    ], "Static evidence backed by tests/test_queue_wake.sh, which runs the real helper under -DryRun with injected snapshots, integrity and launch results, and by the waiter's injected-runner tests. The App's forwarding of the wake URL is proven only by live acceptance on a scratch thread."),
    check("REQ-029", "The --steer-if-gpt opt-in marks a queued line only for a proven GPT open turn, changes nothing without the flag, and its waiter never calls an unbound or unattributed steer done.", [
      {
        label: "the wrapper keeps the default route: off by default, queue only, envelope first, the unmarked pickup line",
        file: "scripts/handoff_to_codex.sh",
        ok:
          contains("scripts/handoff_to_codex.sh", "STEER_IF_GPT=0\nSTEER_MARKED=0") &&
          contains("scripts/handoff_to_codex.sh", 'echo "ERROR: --steer-if-gpt requires --deliver queue." >&2') &&
          contains("scripts/handoff_to_codex.sh",
            'if [[ "$STEER_IF_GPT" -eq 0 ]]; then\n        printf \'%s\\n\' "$PAYLOAD" | atomic_write "$OUTBOUND_MSYS"') &&
          contains("scripts/handoff_to_codex.sh", 'QUEUE_MESSAGE="read \\"${OUTBOUND}\\" and proceed"') &&
          contains("scripts/handoff_to_codex.sh", 'STEER_TEXT="[ipc-steer] ${STEER_TURN} read \\"${OUTBOUND}\\" and proceed"'),
      },
      {
        label: "the gate needs a gpt- model for the running turn and the next turn, and exactly the openai provider, and writes nothing",
        file: "scripts/codex_ipc_steer.mjs",
        ok:
          contains("scripts/codex_ipc_steer.mjs", 'return value.startsWith("gpt-") ? "gpt" : "other";') &&
          contains("scripts/codex_ipc_steer.mjs", 'if (dbProvider !== null && dbProvider !== "openai") return refuse("provider-not-openai");') &&
          contains("scripts/codex_ipc_steer.mjs", 'if (raw.modelClass !== "gpt") {') &&
          contains("scripts/codex_ipc_steer.mjs", 'if (nextModel !== "gpt") return refuse(') &&
          matchCount("scripts/codex_ipc_steer.mjs", /writeFileSync|appendFileSync|writeSync|child_process|node:net/g) === 0,
      },
      {
        label: "the steer-aware waiter keeps delivery and completion apart and binds done to IPC-REPLY <dispatchId>",
        file: "scripts/codex_ipc_wait.mjs",
        ok:
          contains("scripts/codex_ipc_wait.mjs", 'if (steer.mode === "unknown") return { token: "unavailable", diagnostics };') &&
          contains("scripts/codex_ipc_wait.mjs", 'if (options.acceptRolloutFallback && completion.certifiable && marker === "bound") {') &&
          contains("scripts/codex_ipc_wait.mjs", 'if (marker === "bound") return { token: "done", replySource: "reply-file", diagnostics };') &&
          contains("scripts/codex_ipc_rollout_reader.mjs", 'return result("unknown", "duplicate-delivery", {') &&
          matchCount("scripts/codex_ipc_wait.mjs", /node:sqlite/g) === 0,
      },
      {
        label: "SKILL.md documents the opt-in, its gate, the marker, the reply line and the delivery modes",
        file: "SKILL.md",
        ok:
          contains("SKILL.md", "#### Steer opt-in (`--steer-if-gpt`)") &&
          contains("SKILL.md", "`[ipc-steer] <T> read \"<task file>\" and proceed`") &&
          contains("SKILL.md", "`IPC-REPLY <dispatchId>`") &&
          contains("SKILL.md", "`steer-delivery`"),
      },
    ], "Static evidence backed by tests/test_router_contract.sh (the real gate on fixture pages, every refusal and the non-GPT path) and tests/test_ipc_wait.sh (steer-aware waiter fixtures). The App's dispatch-time steer and Core's queue mark are proven only by the App build's own qualification and live acceptance."),
  ];

  const ok = Object.values(files).every((item) => item.ok) &&
    requirements.every((item) => item.status === "evidenced");
  const result = {
    ok,
    mode: "codex-ipc-contract-audit",
    generatedAt: new Date().toISOString(),
    skillRoot: SKILL_ROOT,
    files,
    requirements,
    summary: {
      evidenced: requirements.filter((item) => item.status === "evidenced").length,
      missingOrWeak: requirements.filter((item) => item.status !== "evidenced").map((item) => item.id),
    },
    warnings: [
      "Static skill-file audit only; it does not prove the current Desktop runtime is open or that a future write will succeed.",
      "Run codex_ipc_revalidate.mjs for current runtime checks, and codex_ipc_write_proof.mjs for any future controlled write re-proof.",
    ],
  };

  console.log(JSON.stringify(result, null, 2));
  if (!ok) {
    process.exit(1);
  }
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(usage());
} else {
  main();
}
