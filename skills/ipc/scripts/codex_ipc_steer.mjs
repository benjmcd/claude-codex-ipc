#!/usr/bin/env node
// Route (a), toolkit side: the opt-in `--steer-if-gpt` marker for
// `handoff_to_codex.sh --ipc <uuid> --deliver queue`, and the marker grammar the steer-aware
// waiter reads.
//
// gate (CLI, run by the wrapper on the opt-in path only): reads the inspector's --summary document
// on stdin and the database-designated rollout page it named, and decides at send time whether the
// queued pickup line may carry the steer marker. Every fact must be proven, else the answer is
// not-eligible and the wrapper queues today's unmarked line:
//   - an authorised active root (a trusted DB row, not archived, classified root);
//   - an unambiguous open turn T on the same integrity-checked page, read to a complete end;
//   - the latest trusted turn_context on that page belongs to T and names a `gpt-` model;
//   - the DB provider is exactly `openai` (the page's session_meta only when the DB has none);
//   - the DB's next-turn model is also a `gpt-` model.
// Unknown, contradictory or stale facts all mean not-eligible. The gate prints one line,
//   eligible|not-eligible <TAB> reason <TAB> turnId|- <TAB> boundaryOffset|- <TAB> pageIdentity|-
// and exits 0; a usage error exits 2. It never writes, never connects to the App, and never prints
// a model name, a provider value or a path.
//
// The marker is text only: it states intent and carries no authority. The App rechecks everything
// at dispatch time and is the only party that steers.

import fs from "node:fs";
import path from "node:path";
import { realpathSync } from "node:fs";
import {
  createTurnBoundaryAccumulator,
  DEFAULT_MAX_RECORD_BYTES,
  isCompleteReaderCursor,
  readRolloutFile,
} from "./codex_ipc_rollout_reader.mjs";

export const STEER_MARKER_PREFIX = "[ipc-steer]";
// Turn ids are UUIDs today; the grammar accepts one bounded token so a later id shape still parses,
// and nothing that could break the queued line (space, quote, control byte) can enter it.
export const STEER_TURN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const STEER_TEXT_RE = /^\[ipc-steer\] ([^\s"]+) read "([^"\u0000-\u001f\u007f]+)" and proceed$/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER_INTEGRITY_REASONS = new Set([
  "rollout-thread-id-invalid",
  "rollout-thread-id-mismatch",
  "rollout-thread-id-missing",
]);
const SCAN_CHUNK_BYTES = 256 * 1024;

// The exact queued text of a marked dispatch. Binding T means a later turn cannot consume a stale
// steer intent: the App steers only into the turn the marker names.
export function steerMarkedText(turnId, taskPath) {
  return `${STEER_MARKER_PREFIX} ${turnId} read "${taskPath}" and proceed`;
}

export function parseSteerMarkedText(text) {
  if (typeof text !== "string") return null;
  const match = STEER_TEXT_RE.exec(text);
  if (!match || !STEER_TURN_RE.test(match[1])) return null;
  return { turnId: match[1], taskPath: match[2] };
}

// The line a marked dispatch's reply carries. The task file asks for it as the last line, the
// waiter accepts it on any line (classifyReplyMarker), and the queued text never carries it.
export function replyMarkerLine(dispatchId) {
  return `IPC-REPLY ${dispatchId}`;
}

// GPT test, case-sensitive as stored: a `gpt-` prefix. Provider alone is not enough (the `openai`
// provider also serves codex-auto-review and Qwen rows), so the gate needs both.
export function classifyGptModel(value) {
  if (typeof value !== "string" || value.trim() === "") return "unknown";
  return value.startsWith("gpt-") ? "gpt" : "other";
}

// The wrapper's portable spelling of a DB rollout path (classify_inspected_target): namespace
// prefixes stripped, backslashes as slashes. Compared case-insensitively on Windows.
function portablePath(value) {
  if (typeof value !== "string" || value.length === 0 || /[\u0000\r\n\t]/u.test(value)) return null;
  let result = value;
  if (/^\\\\\?\\UNC\\/iu.test(result)) {
    result = `//${result.slice(8)}`;
  } else if (/^\\\\\?\\/u.test(result)) {
    result = result.slice(4);
  }
  result = result.replaceAll("\\", "/");
  return process.platform === "win32" ? result.toLowerCase() : result;
}

// One pass over the page's first <limit> bytes (the integrity-checked prefix the reader consumed):
// the first record's session_meta provider and the LAST turn_context line, with its model reduced
// to a class. Raw values never leave this function.
function scanPagePrefix(filePath, limit, maxRecordBytes = DEFAULT_MAX_RECORD_BYTES) {
  let descriptor;
  const result = { firstRecord: null, lastTurnContext: null };
  try {
    descriptor = fs.openSync(filePath, "r");
    let position = 0;
    let pending = Buffer.alloc(0);
    let pendingStart = 0;
    let lineIndex = 0;
    const handleLine = (bytes, start) => {
      lineIndex += 1;
      const isFirst = lineIndex === 1;
      if (!isFirst && !bytes.includes("\"turn_context\"")) return true;
      let value;
      try {
        value = JSON.parse(bytes.toString("utf8"));
      } catch {
        return false;
      }
      if (isFirst) {
        const payload = value?.payload;
        result.firstRecord = {
          type: typeof value?.type === "string" ? value.type : null,
          id: typeof payload?.id === "string" ? payload.id.toLowerCase() : null,
          provider: typeof payload?.model_provider === "string" ? payload.model_provider : null,
        };
      }
      if (value?.type === "turn_context") {
        const payload = value.payload && typeof value.payload === "object" ? value.payload : {};
        result.lastTurnContext = {
          byteOffset: start,
          turnId: typeof payload.turn_id === "string" ? payload.turn_id : null,
          modelClass: classifyGptModel(payload.model),
        };
      }
      return true;
    };
    while (position < limit) {
      const size = Math.min(SCAN_CHUNK_BYTES, limit - position);
      const chunk = Buffer.allocUnsafe(size);
      const read = fs.readSync(descriptor, chunk, 0, size, position);
      if (read <= 0) return { error: "short-read" };
      let buffer = pending.length > 0 ? Buffer.concat([pending, chunk.subarray(0, read)]) : chunk.subarray(0, read);
      let bufferStart = pending.length > 0 ? pendingStart : position;
      let newline = buffer.indexOf(0x0a);
      while (newline !== -1) {
        let line = buffer.subarray(0, newline);
        if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
        if (line.length > 0 && !handleLine(line, bufferStart)) return { error: "unparseable" };
        bufferStart += newline + 1;
        buffer = buffer.subarray(newline + 1);
        newline = buffer.indexOf(0x0a);
      }
      if (buffer.length > maxRecordBytes) return { error: "record-too-large" };
      pending = Buffer.from(buffer);
      pendingStart = bufferStart;
      position += read;
    }
    if (pending.length > 0) return { error: "partial-record" };
    return result;
  } catch {
    return { error: "unreadable" };
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* read-only handle */ }
    }
  }
}

export function steerGate(request) {
  const decision = (eligible, reason, extra = {}) => ({
    schemaVersion: 1,
    eligible,
    reason,
    turnId: null,
    boundaryOffset: null,
    pageIdentity: null,
    ...extra,
  });
  const refuse = (reason) => decision(false, reason);
  const threadId = typeof request?.threadId === "string" ? request.threadId.toLowerCase() : "";
  if (!UUID_RE.test(threadId)) return refuse("invalid-request");
  const inspect = request.inspect;
  if (!inspect || typeof inspect !== "object" || Array.isArray(inspect)) {
    return refuse("inspection-unreadable");
  }

  // An authorised active root, from the same trusted row the wrapper's own target gate read.
  const db = inspect.dbThread;
  const thread = db?.thread;
  if (
    inspect.ok !== true ||
    db?.exists !== true ||
    db?.readOnlyOpenOk !== true ||
    thread?.exists !== true ||
    typeof thread.id !== "string" ||
    thread.id.toLowerCase() !== threadId ||
    thread.archived !== 0
  ) {
    return refuse("target-unproven");
  }
  if (inspect.targetClassification?.kind !== "root") return refuse("target-not-root");

  // The inspector's own turn activity must already say open; the page read below re-proves it.
  const activity = inspect.activitySignals?.turnActivity;
  if (activity !== "open") return refuse(activity === "closed" ? "turn-not-open" : "turn-activity-unknown");

  // The DB's next-turn model: a turn that outlives the item starts on it, so it must agree.
  const nextModel = classifyGptModel(thread.model);
  if (nextModel !== "gpt") return refuse(nextModel === "other" ? "next-model-not-gpt" : "next-model-unknown");
  if (thread.modelProvider !== undefined && thread.modelProvider !== null &&
      typeof thread.modelProvider !== "string") {
    return refuse("provider-unknown");
  }
  const dbProvider = typeof thread.modelProvider === "string" && thread.modelProvider.trim() !== ""
    ? thread.modelProvider
    : null;
  if (dbProvider !== null && dbProvider !== "openai") return refuse("provider-not-openai");

  // The page: the DB-designated page the inspector parsed, and the one the wrapper passed.
  const selection = inspect.rollout?.selection;
  const rolloutPath = request.rolloutPath;
  if (
    selection?.status !== "found" ||
    selection?.authority !== "db.rollout_path" ||
    inspect.rollout?.primary?.parsedOk !== true ||
    typeof rolloutPath !== "string" ||
    !path.isAbsolute(rolloutPath) ||
    portablePath(selection.path) === null ||
    portablePath(selection.path) !== portablePath(rolloutPath)
  ) {
    return refuse("rollout-page-unproven");
  }
  if (/\.zst$/iu.test(rolloutPath)) return refuse("rollout-page-archived");

  const parsed = readRolloutFile(rolloutPath, { rolloutThreadId: threadId });
  if (!parsed.ok) return refuse("rollout-unreadable");
  if (!isCompleteReaderCursor(parsed.cursor) || parsed.partialTail) return refuse("rollout-incomplete");
  const parserDiagnostics = parsed.diagnostics || [];
  if (parserDiagnostics.some((item) => item?.code === "schema-drift" &&
      OWNER_INTEGRITY_REASONS.has(item.reason))) {
    return refuse("rollout-integrity");
  }

  // One unambiguous open turn T, from the one shared boundary machine over the same parse.
  const accumulator = createTurnBoundaryAccumulator();
  const snapshots = [];
  const starts = new Map();
  for (const record of parsed.records || []) {
    const pushed = accumulator.push(record);
    if (record.envelopeType === "event_msg" && record.payloadType === "task_started" &&
        pushed.sequence !== null && pushed.sequence !== undefined) {
      starts.set(pushed.sequence, record);
    }
    snapshots.push(...pushed.snapshots);
  }
  snapshots.push(...accumulator.finish(parserDiagnostics));
  const latest = snapshots.reduce(
    (best, snap) => (best === null || snap.sequence > best.sequence ? snap : best),
    null,
  );
  const openCount = snapshots.filter((snap) => snap.activity === "open").length;
  if (
    !latest ||
    latest.activity !== "open" ||
    openCount !== 1 ||
    latest.boundaryMode !== "turn-id" ||
    typeof latest.turnId !== "string" ||
    !STEER_TURN_RE.test(latest.turnId)
  ) {
    return refuse("open-turn-ambiguous");
  }
  const turnId = latest.turnId;
  const start = starts.get(latest.sequence);
  if (!start || start.turnId !== turnId) return refuse("open-turn-ambiguous");

  // The latest trusted turn_context belongs to T and names a GPT model. The reader keeps only a
  // state projection of turn_context, so its model class is read from the same record's bytes.
  const contexts = (parsed.records || []).filter((record) => record.envelopeType === "turn_context");
  const lastContext = contexts.at(-1) || null;
  if (!lastContext || lastContext.turnId !== turnId || !(lastContext.line > start.line)) {
    return refuse("turn-context-mismatch");
  }
  if (lastContext.appliedModel?.state !== "present") return refuse("turn-model-unknown");
  const scanned = scanPagePrefix(rolloutPath, parsed.cursor.offset);
  if (scanned.error) return refuse("rollout-unreadable");
  const raw = scanned.lastTurnContext;
  if (!raw || raw.byteOffset !== lastContext.byteOffset || raw.turnId !== turnId) {
    return refuse("turn-context-mismatch");
  }
  if (raw.modelClass !== "gpt") {
    return refuse(raw.modelClass === "other" ? "turn-model-not-gpt" : "turn-model-unknown");
  }

  // Provider: the DB value; the owner's session_meta only when the DB has none.
  if (dbProvider === null) {
    const first = scanned.firstRecord;
    if (first?.type !== "session_meta" || first.id !== threadId) return refuse("provider-unknown");
    if (typeof first.provider !== "string" || first.provider.trim() === "") return refuse("provider-unknown");
    if (first.provider !== "openai") return refuse("provider-not-openai");
  }

  const pageIdentity = parsed.cursor.identityKey;
  if (typeof pageIdentity !== "string" || pageIdentity.length === 0 ||
      /[\u0000-\u001f\u007f]/u.test(pageIdentity)) {
    return refuse("rollout-unreadable");
  }
  return decision(true, "gpt-open-turn", {
    turnId,
    boundaryOffset: parsed.cursor.offset,
    pageIdentity,
  });
}

export function formatGateLine(result) {
  const field = (value) => (value === null || value === undefined ? "-" : String(value));
  return [
    result.eligible === true ? "eligible" : "not-eligible",
    field(result.reason),
    field(result.turnId),
    field(result.boundaryOffset),
    field(result.pageIdentity),
  ].join("\t");
}

function usage() {
  return `Usage: node codex_ipc_steer.mjs gate --thread <uuid> --rollout-path <path>  < inspector-summary.json

Decides, read-only, whether a --steer-if-gpt dispatch may queue the steer-marked pickup line, and
prints one tab-separated line: eligible|not-eligible, reason, turn id, boundary byte offset, page
identity ("-" when absent). Used by handoff_to_codex.sh; the inspector's --summary document is read
from stdin.`;
}

function parseGateArgs(argv) {
  const request = { threadId: null, rolloutPath: null };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const key = { "--thread": "threadId", "--rollout-path": "rolloutPath" }[arg];
    if (!key) throw new Error(`unknown argument: ${arg}`);
    if (seen.has(key)) throw new Error(`${arg} may be supplied only once`);
    seen.add(key);
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${arg} requires a value`);
    request[key] = value;
    index += 1;
  }
  for (const [flag, key] of [["--thread", "threadId"], ["--rollout-path", "rolloutPath"]]) {
    if (request[key] === null) throw new Error(`${flag} is required`);
  }
  return request;
}

function main(argv) {
  if (argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  let request;
  try {
    if (argv[0] !== "gate") throw new Error(`unknown argument: ${argv[0] ?? "(none)"}`);
    request = parseGateArgs(argv.slice(1));
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  let inspect = null;
  try {
    inspect = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    inspect = null;
  }
  let result;
  try {
    result = steerGate({ ...request, inspect });
  } catch {
    result = { eligible: false, reason: "gate-error" };
  }
  process.stdout.write(`${formatGateLine(result)}\n`);
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry || entry === "-") return false;
  // Node keeps consumed eval code in execArgv, but excludes the script entry.
  // A print flag followed by another option can still launch a file normally.
  const args = process.execArgv;
  if (args.some((arg, index) => {
    if (arg === "-e" || arg === "-pe" || arg === "--eval" || arg.startsWith("--eval=")) return true;
    const print = arg === "-p" || arg === "--print" || arg.startsWith("--print=");
    const code = args[index + 1];
    return print && typeof code === "string" && code.length > 0 && !code.startsWith("-");
  })) return false;
  const moduleUrl = new URL(import.meta.url);
  if (moduleUrl.search || moduleUrl.hash) return false;
  return path.toNamespacedPath(realpathSync.native(path.resolve(entry))) ===
    path.toNamespacedPath(realpathSync.native(moduleUrl));
}

let runAsMain = false;
try {
  runAsMain = isMainModule();
} catch {
  console.error("ERROR: entrypoint-resolution-failed");
  process.exitCode = 1;
}
if (runAsMain) {
  main(process.argv.slice(2));
}
