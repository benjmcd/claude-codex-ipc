import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

export const DEFAULT_MAX_RECORD_BYTES = 24 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const CONTENT_ANCHOR_BYTES = 4096;
const DEADLINE_ERROR_CODE = "IPC_ROLLOUT_DEADLINE_EXCEEDED";
const TURN_ERROR_EXCERPT_BYTES = 512;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ROLLOUT_BASENAME_RE = new RegExp(
  `^.+-(${UUID_SOURCE})(?:_(${UUID_SOURCE}))?\\.jsonl$`,
  "i",
);
// Codex archives inactive rollout pages in place as `<page name>.jsonl.zst`. An archive is never a
// record source for this reader; only the page-supersession veto inspects its header.
const ARCHIVE_SUFFIX_RE = /\.zst$/iu;
// Compressed prefix read for an archive's first record; grown x4 until the record's newline.
const ARCHIVE_PREFIX_BYTES = 64 * 1024;
const ZSTD_BLOCK_MAX_BYTES = 128 * 1024;

export const ROLLOUT_PATH_GUIDANCE =
  "ROLLOUT-PATH: Supply the inspector's database-designated page with --rollout-path <path>.";
export const ROLLOUT_PAGE_DIAGNOSTIC_CODES = Object.freeze([
  "rollout-page-superseded",
  "dispatch-history-abandoned",
  "page-supersession-unproven",
]);

function rolloutPathError(message) {
  const error = new Error(message);
  error.code = "IPC_ROLLOUT_PATH_INVALID";
  return error;
}

// MSYS may rewrite a namespaced Windows path such as \\?\C:\x into C:\?\C:\x before Node
// receives argv. Recognize only the exact native and observed-mangled drive/UNC grammars. This is
// a CLI-boundary spelling repair: locator ownership, canonical-path, physical-identity, and cursor
// checks still run against the resulting path and are not relaxed.
export function normalizeRolloutCliPath(value, platform = process.platform) {
  if (value === null || value === undefined) return value;
  if (typeof value !== "string" || value.length === 0 || /[\u0000\r\n\t]/u.test(value)) {
    throw rolloutPathError("--rollout-path must be a nonempty path without control characters");
  }
  if (platform !== "win32") return value;

  let match = value.match(/^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)(.+)$/iu);
  if (match) return value.startsWith("//") ? `//${match[1]}` : `\\\\${match[1]}`;

  match = value.match(/^(?:\\\\\?\\|\/\/\?\/)([A-Za-z]:[\\/].*)$/u);
  if (match) return match[1];

  match = value.match(/^[A-Za-z]:[\\/]\?[\\/]UNC[\\/](.+)$/iu);
  if (match) return value.includes("/") ? `//${match[1]}` : `\\\\${match[1]}`;

  match = value.match(/^[A-Za-z]:[\\/]\?[\\/]([A-Za-z]:[\\/].*)$/u);
  if (match) return match[1];

  if (/^(?:\\\\\?\\|\/\/\?\/|[A-Za-z]:[\\/]\?[\\/])/u.test(value)) {
    throw rolloutPathError("unsupported Windows namespaced rollout path");
  }
  return value;
}

const EVENT_TYPES = new Set([
  "agent_message",
  "agent_reasoning",
  "context_compacted",
  "mcp_tool_call_end",
  "patch_apply_end",
  "sub_agent_activity",
  "task_complete",
  "task_started",
  "thread_goal_updated",
  "thread_rolled_back",
  "thread_settings_applied",
  "token_count",
  "turn_aborted",
  "user_message",
  "web_search_end",
]);

const RESPONSE_TYPES = new Set([
  "agent_message",
  "compaction",
  "custom_tool_call",
  "custom_tool_call_output",
  "function_call",
  "function_call_output",
  "message",
  "reasoning",
  "tool_search_call",
  "tool_search_output",
  "web_search_call",
]);

// Top-level envelope types the producer writes with no `payload.type` at all. Pinned to a dated
// corpus census whose instant and enumeration scope travel with it: a parse-based census over the
// whole retained rollout corpus, 6,176 files of 6,188 enumerated (the twelve above 150 MB are
// excluded, as every rollout census in this repository excludes them) and 17,150,905,722 bytes,
// measured 2026-09-03T22:08:25Z, read 6,479,880 records in exactly EIGHT top-level envelope types:
// `event_msg`, `response_item` and the six below. No ninth type exists at that instant.
// `token_usage_record` is named by owner decision OD-35 (2026-09-03): it carries per-turn and
// per-thread token accounting and no body, and it appears in 1,368 records across 42 files.
// Re-derive this census at each release cut; envelope types outside this set are governed by the
// unknown-envelope rule below, not by it.
const TYPELESS_ENVELOPES = new Set([
  "compacted",
  "inter_agent_communication_metadata",
  "session_meta",
  "token_usage_record",
  "turn_context",
  "world_state",
]);
const NAMED_ENVELOPES = new Set(["event_msg", "response_item", ...TYPELESS_ENVELOPES]);
const RETAINED_EVENT_TYPES = new Set([
  "agent_message",
  "task_complete",
  "task_started",
  "turn_aborted",
  "user_message",
]);
// Named item_completed classes. Pinned to a dated corpus census, whose instant and enumeration
// scope travel with it: a parse-based census over the whole retained rollout corpus, 6,145 files
// and 17,112,800,722 bytes, measured 2026-09-03T02:42:28Z, read 88,498 item_completed records in
// exactly thirteen classes - the eleven of the audit window plus FunctionCallOutput (91 records
// in 12 files; written whenever a thread uses Codex's own send_message_to_thread delegation tool)
// and Plan (77 records in 18 files corpus-wide). No fourteenth class exists at that instant. The
// FunctionCallOutput count is live and rose at every measurement, which is why this set is pinned
// to a date rather than to a number. Re-derive this census at each release cut; classes outside it
// are governed by the unknown-class rule below, not by this set.
const COMPLETED_ITEM_TYPES = new Set([
  "AgentMessage",
  "CollabAgentToolCall",
  "CommandExecution",
  "ContextCompaction",
  "DynamicToolCall",
  "Extension",
  "FileChange",
  "FunctionCallOutput",
  "McpToolCall",
  "Plan",
  "Reasoning",
  "SubAgentActivity",
  "UserMessage",
]);
const COMPLETED_ITEM_SEMANTICS = new Map([
  ["AgentMessage", "agent_message"],
  ["UserMessage", "user_message"],
]);
// Owner ruling B-1 (2026-09-03): an item_completed wrapper whose item class is not named above is
// inert-but-logged rather than drift, UNLESS the item itself carries a body- or role-bearing field.
// Such a field means the record could hold a reply body or a speaker role this reader cannot read.
// The closed promotion set above is unchanged by this rule: an unknown class is never promoted,
// never exposes text, phase or role, and never reaches correlation retention.
//
// Four conditions keep an unnamed wrapper POISON and fail-closed, not inert. Two come from the
// ruling and two are what IPC-ROLLOUT-SCHEMA-AUDIT.md section 11.2 (2026-09-03) left unchanged
// when it relaxed the rest of section 6.2 ("Missing class and casing drift are unchanged: both
// remain poison and fail closed"):
//   1. the item carries one of ITEM_BODY_BEARING_KEYS;
//   2. the record's outer turn/thread identity is invalid;
//   3. the item names NO class, or names one that is not a string - a missing class is not an
//      unknown class, and an admission that cannot name its class could not be logged either,
//      so admitting it would certify a record the reader never classified, with no audit trail;
//   4. the class is a case- or separator-variant of a named class. The reader carries two
//      namespaces that differ from each other by exactly case and separator (PascalCase item
//      classes here, snake_case semantic types in RETAINED_EVENT_TYPES), so "agent_message" or
//      "agentmessage" in the item slot is a mis-spelling of AgentMessage, never a fourteenth
//      class; treating it as a new class would let a real final answer go inert whenever its
//      body sits under a key outside ITEM_BODY_BEARING_KEYS. Section 11.2 names casing drift;
//      separator drift is folded with it because the two are indistinguishable in intent and
//      folding fails closed. Recorded in J3b as a residual widening for the audit's next append.
const ITEM_BODY_BEARING_KEYS = ["content", "text", "phase", "role"];
// Envelope-level twin of the list above (owner decision OD-35). It is TWO keys wider than the
// item list, and each addition closes a route by which an inert admission could still carry a
// body:
//   - `message`, because textFromAllowedFields reads payload.message first, so a body under that
//     key would otherwise go inert and unlogged - the same failure the item rule's case/separator
//     fold exists to prevent;
//   - `last_agent_message`, because normalizeRolloutRecord projects that key onto EVERY normalized
//     record, before and regardless of retention. An envelope carrying a final body there would
//     otherwise be admitted with the body on the record, and its harmlessness would rest on
//     retainForCorrelation's envelope-type gate several hundred lines away rather than on this
//     list - a second invariant that could drift away from this one.
// The list is therefore the union of every key textFromAllowedFields reads, the two keys that
// carry a speaker role, and the one key that carries a terminal body, which is what makes "an
// inert unknown envelope exposes no text, role, phase or final body" true by construction.
const ENVELOPE_BODY_BEARING_KEYS = [...ITEM_BODY_BEARING_KEYS, "message", "last_agent_message"];
const foldItemClass = (name) => name.toLowerCase().replace(/[_-]/gu, "");
const NAMED_ITEM_TYPES_FOLDED = new Set([...COMPLETED_ITEM_TYPES].map(foldItemClass));

function carriesBodyOrRole(value, keys) {
  if (!value || typeof value !== "object") return false;
  return keys.some((key) => Object.hasOwn(value, key));
}

function itemCarriesBodyOrRole(item) {
  return carriesBodyOrRole(item, ITEM_BODY_BEARING_KEYS);
}

// Owner decision OD-35 (2026-09-03), the envelope-level twin of ruling B-1: a top-level record
// whose envelope type is outside NAMED_ENVELOPES, and which declares no payload type, is inert
// but logged rather than drift. It is never promoted, never exposes text/role/phase, is never
// retained for correlation, and emits an `unknown-envelope-type` diagnostic naming the type.
//
// Six conditions keep an unnamed envelope POISON and fail-closed, not inert:
//   1. the record names NO envelope type, or names one that is not a string - an admission that
//      cannot name its type could not be logged either, so admitting it would certify a record
//      the reader never classified, with no audit trail (item-rule condition 3, transposed);
//   2. the payload is present but is not a plain object - a bare string or array payload could
//      BE the body, and no key inspection can rule that out;
//   3. the payload declares a `type` key in any form. A declared payload type makes the record an
//      envelope/payload PAIR, and an unknown pair is exactly what `schema-drift` has always
//      meant; relaxing that would silently admit every future event class as well;
//   4. the payload carries an `item` key - the item_completed adapter above owns that shape, and
//      an unknown envelope wrapping an item could hold a reply body it would read as opaque;
//   5. the payload carries one of ENVELOPE_BODY_BEARING_KEYS;
//   6. the record's owner identity is invalid, which the caller conjoins below.
// Condition 5 is a widening beyond the decision's literal "(no payload.type, no item)" wording,
// in the fail-closed direction and for the reason the decision itself names it a twin of B-1.
// At the 2026-09-03T22:08:25Z census the whole retained corpus contains exactly one unknown
// typeless envelope class, `token_usage_record`, which this change names outright, so the rule
// admits nothing new on any retained rollout: it is a forward guard, not a behaviour change.
function unknownTypelessEnvelope(envelopeType, rawPayload) {
  if (typeof envelopeType !== "string" || NAMED_ENVELOPES.has(envelopeType)) return false;
  if (rawPayload !== undefined && rawPayload !== null) {
    if (typeof rawPayload !== "object" || Array.isArray(rawPayload)) return false;
    if (Object.hasOwn(rawPayload, "type") || Object.hasOwn(rawPayload, "item")) return false;
    if (carriesBodyOrRole(rawPayload, ENVELOPE_BODY_BEARING_KEYS)) return false;
  }
  return true;
}

function diagnostic(code, details = {}) {
  return { code, ...details };
}

function boundedTurnError(message) {
  if (typeof message !== "string") {
    return {
      kind: "task_complete",
      excerpt: null,
      excerptBytes: 0,
      sourceBytes: null,
      truncated: false,
    };
  }
  const sourceBytes = Buffer.byteLength(message, "utf8");
  if (sourceBytes <= TURN_ERROR_EXCERPT_BYTES) {
    return {
      kind: "task_complete",
      excerpt: message,
      excerptBytes: sourceBytes,
      sourceBytes,
      truncated: false,
    };
  }
  let excerpt = "";
  let excerptBytes = 0;
  // `for...of` advances by Unicode scalar, so a UTF-8 cap cannot split a surrogate pair.
  for (const scalar of message) {
    const scalarBytes = Buffer.byteLength(scalar, "utf8");
    if (excerptBytes + scalarBytes > TURN_ERROR_EXCERPT_BYTES) break;
    excerpt += scalar;
    excerptBytes += scalarBytes;
  }
  return {
    kind: "task_complete",
    excerpt,
    excerptBytes,
    sourceBytes,
    truncated: true,
  };
}

function taskCompleteError(body) {
  if (!Object.hasOwn(body, "error") || body.error === null || body.error === undefined) {
    return null;
  }
  const message =
    body.error && typeof body.error === "object" && !Array.isArray(body.error)
      ? body.error.message
      : null;
  return boundedTurnError(message);
}

function appliedModelState(body) {
  if (!Object.hasOwn(body, "model")) return null;
  if (body.model === null) return { state: "null" };
  if (typeof body.model !== "string") return { state: "invalid" };
  return { state: body.model.trim().length === 0 ? "empty" : "present" };
}

export function rolloutPageGuidance(location, rolloutPath) {
  if (rolloutPath || location?.status === "found") return [];
  return [
    diagnostic("rollout-page-required", {
      reason: location?.reason || "unavailable",
      option: "--rollout-path",
    }),
  ];
}

export function rolloutDiagnosticLines(items = []) {
  const codes = new Set(items.map((item) => item?.code).filter(Boolean));
  const lines = [];
  if (codes.has("rollout-page-required")) lines.push(ROLLOUT_PATH_GUIDANCE);
  for (const code of ROLLOUT_PAGE_DIAGNOSTIC_CODES) {
    if (codes.has(code)) lines.push(`ROLLOUT-PAGE: ${code}`);
  }
  return lines;
}

function textFromAllowedFields(payload) {
  if (!payload || typeof payload !== "object") {
    return "";
  }
  if (typeof payload.message === "string") {
    return payload.message;
  }
  if (typeof payload.text === "string") {
    return payload.text;
  }
  if (!Array.isArray(payload.content)) {
    return "";
  }
  return payload.content
    .map((part) => {
      if (typeof part === "string") {
        return part;
      }
      if (part && typeof part.text === "string") {
        return part.text;
      }
      return "";
    })
    .filter(Boolean)
    .join(" ");
}

function knownPair(envelopeType, payloadType) {
  if (envelopeType === "event_msg") {
    return EVENT_TYPES.has(payloadType);
  }
  if (envelopeType === "response_item") {
    return RESPONSE_TYPES.has(payloadType);
  }
  return TYPELESS_ENVELOPES.has(envelopeType) && payloadType === null;
}

// Settings-only response items, named by a census of the live uncompressed rollout corpus taken
// 2026-11-23T01:17:45Z (689 files of at most 150 MB, 226,834 records). It found three pairs outside
// the sets above, all inside turns:
//   - response_item/configuration_update {type, reasoning:{effort}} - a per-turn settings change;
//   - response_item/additional_tools {type, id, role:"developer", tools} - a developer tool manifest
//     written after thread_settings_applied;
//   - retained_context/native_steer_ownership - carries steer input (items, phase, ui_item.content),
//     so it stays schema drift.
// The first two are admitted only in their observed shape: exactly the census payload keys, and
// for the tool manifest exactly the developer role. They are never retained for correlation (only
// response_item/agent_message is) and expose no text. Any other key or role remains drift.
const SETTINGS_RESPONSE_KEYS = new Map([
  ["configuration_update", new Set(["type", "reasoning"])],
  ["additional_tools", new Set(["type", "id", "role", "tools"])],
]);
function settingsResponseItem(envelopeType, payloadType, body) {
  const keys = envelopeType === "response_item" ? SETTINGS_RESPONSE_KEYS.get(payloadType) : undefined;
  if (!keys || !Object.keys(body).every((key) => keys.has(key))) return false;
  return payloadType !== "additional_tools" || body.role === "developer";
}

function semanticEventRoleValid(envelopeType, payloadType, payload) {
  if (envelopeType !== "event_msg") return true;
  const expectedRole =
    payloadType === "agent_message"
      ? "assistant"
      : payloadType === "user_message"
        ? "user"
        : null;
  return (
    expectedRole === null ||
    !Object.hasOwn(payload, "role") ||
    payload.role === expectedRole
  );
}

export function recordThreadIdentity(value) {
  const payload =
    value && value.payload && typeof value.payload === "object" && !Array.isArray(value.payload)
      ? value.payload
      : null;
  if (!payload) return { status: "absent", threadId: null };
  const item =
    payload.item && typeof payload.item === "object" && !Array.isArray(payload.item)
      ? payload.item
      : null;
  const nestedIdentityCarrier =
    value?.type === "event_msg" &&
    item !== null &&
    (payload.type === "item_completed" || !Object.hasOwn(payload, "type"));
  const values = [];
  if (Object.hasOwn(payload, "thread_id")) values.push(payload.thread_id);
  if (nestedIdentityCarrier && Object.hasOwn(item, "thread_id")) values.push(item.thread_id);
  if (values.length === 0) return { status: "absent", threadId: null };
  if (
    values.some(
      (threadId) => typeof threadId !== "string" || !UUID_RE.test(threadId),
    )
  ) {
    return { status: "invalid", threadId: null };
  }
  const distinct = new Set(values.map((threadId) => threadId.toLowerCase()));
  if (distinct.size !== 1) return { status: "conflict", threadId: null };
  return { status: "valid", threadId: [...distinct][0] };
}

function normalizedUuid(value) {
  return typeof value === "string" && UUID_RE.test(value) ? value.toLowerCase() : null;
}

function normalizedTurnId(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  return UUID_RE.test(value) ? value.toLowerCase() : value;
}

export function advanceRolloutOwnerLineage(value, state = {}) {
  if (value?.type !== "session_meta") {
    return {
      status: "absent",
      rolloutThreadId: normalizedUuid(state.rolloutThreadId),
      lineageIds: [...new Set(state.lineageIds || [])].sort(),
    };
  }

  const declaredThreadId = normalizedUuid(value?.payload?.id);
  let rolloutThreadId = normalizedUuid(state.rolloutThreadId);
  const expectedThreadId = normalizedUuid(state.expectedThreadId);
  const lineageIds = new Set(
    Array.isArray(state.lineageIds)
      ? state.lineageIds.map(normalizedUuid).filter(Boolean)
      : [],
  );
  if (rolloutThreadId) lineageIds.add(rolloutThreadId);
  if (!declaredThreadId) {
    return { status: "invalid", rolloutThreadId, lineageIds: [...lineageIds].sort() };
  }

  const observedThreadIds = new Set(
    [...(state.observedThreadIds || [])].map(normalizedUuid).filter(Boolean),
  );
  if (!rolloutThreadId) {
    if (
      (expectedThreadId && declaredThreadId !== expectedThreadId) ||
      [...observedThreadIds].some((threadId) => threadId !== declaredThreadId)
    ) {
      return { status: "mismatch", rolloutThreadId, lineageIds: [...lineageIds].sort() };
    }
    rolloutThreadId = declaredThreadId;
    lineageIds.add(rolloutThreadId);
  } else if (
    (expectedThreadId && rolloutThreadId !== expectedThreadId) ||
    !lineageIds.has(declaredThreadId) ||
    [...observedThreadIds].some((threadId) => threadId !== rolloutThreadId)
  ) {
    return { status: "mismatch", rolloutThreadId, lineageIds: [...lineageIds].sort() };
  }

  lineageIds.add(declaredThreadId);
  const forkedFromId = normalizedUuid(value?.payload?.forked_from_id);
  if (forkedFromId) lineageIds.add(forkedFromId);
  return {
    status: "accepted",
    rolloutThreadId,
    lineageIds: [...lineageIds].sort(),
  };
}

function forkHistoryStateValid(state, requireBoundary = false) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return false;
  if (state.mode === "nonfork") {
    return (
      state.forkedFromId === null &&
      state.startOrdinal === null &&
      state.nextOrdinal === null &&
      state.boundarySeen === false
    );
  }
  if (state.mode !== "producer-ordinal") return false;
  if (
    !normalizedUuid(state.forkedFromId) ||
    !Number.isSafeInteger(state.startOrdinal) ||
    state.startOrdinal < 1 ||
    !Number.isSafeInteger(state.nextOrdinal) ||
    state.nextOrdinal < 1 ||
    typeof state.boundarySeen !== "boolean"
  ) {
    return false;
  }
  if (state.boundarySeen !== (state.nextOrdinal > state.startOrdinal)) return false;
  return !requireBoundary || state.boundarySeen;
}

function forkHistoryCursorStateValid(cursor) {
  if (cursor?.firstRecordSeen === false) return cursor.forkHistoryScope === null;
  return forkHistoryStateValid(cursor?.forkHistoryScope, true);
}

function forkHistoryStatesEqual(left, right) {
  return (
    forkHistoryStateValid(left, true) &&
    forkHistoryStateValid(right, true) &&
    left.mode === right.mode &&
    left.forkedFromId === right.forkedFromId &&
    left.startOrdinal === right.startOrdinal &&
    left.nextOrdinal === right.nextOrdinal &&
    left.boundarySeen === right.boundarySeen
  );
}

function canonicalRolloutLineageIds(values) {
  if (!Array.isArray(values)) return null;
  const normalized = values.map(normalizedUuid);
  if (normalized.some((value) => value === null)) return null;
  const distinct = [...new Set(normalized)].sort();
  return distinct.length === normalized.length ? distinct : null;
}

function rolloutOwnerStatesEqual(cursor, replayed) {
  const cursorThreadId = normalizedUuid(cursor?.rolloutThreadId);
  const replayedThreadId = normalizedUuid(replayed?.rolloutThreadId);
  const cursorLineageIds = canonicalRolloutLineageIds(cursor?.rolloutLineageIds);
  const replayedLineageIds = canonicalRolloutLineageIds(replayed?.rolloutLineageIds);
  return (
    cursorThreadId !== null &&
    cursorThreadId === replayedThreadId &&
    cursorLineageIds !== null &&
    replayedLineageIds !== null &&
    cursorLineageIds.length === replayedLineageIds.length &&
    cursorLineageIds.every((value, index) => value === replayedLineageIds[index])
  );
}

function cursorPartialBase64ShapeValid(value) {
  if (value === "") return true;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  const paddingStart = value.indexOf("=");
  const contentLength = paddingStart === -1 ? value.length : paddingStart;
  if (contentLength % 4 === 1) return false;
  if (paddingStart === -1) return true;
  if (value.length % 4 !== 0) return false;
  const paddingLength = value.length - contentLength;
  return (
    (paddingLength === 1 && contentLength % 4 === 3) ||
    (paddingLength === 2 && contentLength % 4 === 2)
  );
}

function cursorPrefixStateMatches(cursor, replayed, maxRecordBytes) {
  const replayedPending = replayed?.pending;
  if (
    typeof cursor?.partialBase64 !== "string" ||
    !Number.isSafeInteger(cursor?.lineNumber) ||
    !Number.isSafeInteger(cursor?.partialStart) ||
    !Buffer.isBuffer(replayedPending) ||
    cursor.lineNumber !== replayed?.lineNumber ||
    cursor.partialStart !== replayed?.pendingStart ||
    !Object.is(cursor.lastTimestamp, replayed?.lastTimestamp) ||
    cursor.firstRecordSeen !== replayed?.firstRecordSeen ||
    cursor.firstRecordAnchorEndOffset !== replayed?.firstRecordAnchorEndOffset ||
    cursor.firstRecordAnchorSha256 !== replayed?.firstRecordAnchorSha256
  ) {
    return false;
  }

  // Cursors are untrusted input. Bound and validate the encoded representation before
  // asking Buffer.from to allocate; the decoded bytes must still equal the replayed prefix.
  const maxEncodedLength = Math.ceil(maxRecordBytes / 3) * 4;
  const expectedEncodedLength = Math.ceil(replayedPending.length / 3) * 4;
  if (
    cursor.partialBase64.length > maxEncodedLength ||
    cursor.partialBase64.length > expectedEncodedLength ||
    !cursorPartialBase64ShapeValid(cursor.partialBase64)
  ) {
    return false;
  }
  const cursorPending = Buffer.from(cursor.partialBase64, "base64");
  return cursorPending.length === replayedPending.length && cursorPending.equals(replayedPending);
}

export function advanceRolloutHistoryScope(value, state = null, context = {}) {
  const isFirstRecord = context.isFirstRecord === true;
  let current = state;
  if (isFirstRecord) {
    const payload =
      value?.payload && typeof value.payload === "object" && !Array.isArray(value.payload)
        ? value.payload
        : {};
    const hasFork = Object.hasOwn(payload, "forked_from_id");
    if (!hasFork) {
      current = {
        mode: "nonfork",
        forkedFromId: null,
        startOrdinal: null,
        nextOrdinal: null,
        boundarySeen: false,
      };
      return { status: "admit", reason: null, state: current };
    }

    const forkedFromId = normalizedUuid(payload.forked_from_id);
    const ownerId = normalizedUuid(payload.id);
    if (!forkedFromId || !ownerId || forkedFromId === ownerId) {
      return { status: "invalid", reason: "fork-history-parent-invalid", state: null };
    }
    if (!Object.hasOwn(payload, "subagent_history_start_ordinal")) {
      // Owner ruling D-33 / OD-10 (2026-09-03): the producer-ordinal contract is applied only to
      // files that declare it. A fork whose first record carries neither the boundary field nor a
      // record-level ordinal has no ordinal stream at all, so there is no inherited-history prefix
      // to skip and nothing for the contract to check: it is admitted and read exactly as a
      // non-fork, which is what the pre-candidate reader did. A first record that DOES carry an
      // ordinal while omitting the boundary field is genuine producer drift within the contract's
      // own grammar and stays fail-closed below.
      if (!Object.hasOwn(value ?? {}, "ordinal")) {
        // The state is byte-identical to the plain non-fork state, including the null parent id,
        // so cursor validation and resume treat such a file exactly like an unforked rollout.
        current = {
          mode: "nonfork",
          forkedFromId: null,
          startOrdinal: null,
          nextOrdinal: null,
          boundarySeen: false,
        };
        return { status: "admit", reason: null, state: current };
      }
      return { status: "missing", reason: "fork-history-boundary-missing", state: null };
    }
    const startOrdinal = payload.subagent_history_start_ordinal;
    if (!Number.isSafeInteger(startOrdinal) || startOrdinal < 1 || value?.ordinal !== 0) {
      return { status: "invalid", reason: "fork-history-boundary-invalid", state: null };
    }
    current = {
      mode: "producer-ordinal",
      forkedFromId,
      startOrdinal,
      nextOrdinal: 1,
      boundarySeen: false,
    };
    return { status: "skip", reason: "fork-history-inherited", state: current };
  }

  if (!forkHistoryStateValid(current)) {
    return { status: "invalid", reason: "fork-history-state-invalid", state: null };
  }
  if (current.mode === "nonfork") {
    return { status: "admit", reason: null, state: current };
  }
  if (!Number.isSafeInteger(value?.ordinal) || value.ordinal !== current.nextOrdinal) {
    return { status: "invalid", reason: "fork-history-ordinal-invalid", state: current };
  }

  const ordinal = value.ordinal;
  current = { ...current, nextOrdinal: ordinal + 1 };
  if (ordinal < current.startOrdinal) {
    return { status: "skip", reason: "fork-history-inherited", state: current };
  }
  if (ordinal === current.startOrdinal) {
    if (value?.type !== "event_msg" || value?.payload?.type !== "thread_settings_applied") {
      return { status: "invalid", reason: "fork-history-boundary-record-invalid", state: current };
    }
    current = { ...current, boundarySeen: true };
    return { status: "admit", reason: null, state: current };
  }
  if (!current.boundarySeen) {
    return { status: "invalid", reason: "fork-history-boundary-unseen", state: current };
  }
  return { status: "admit", reason: null, state: current };
}

function replayConsumedHistoryScope(
  descriptor,
  endOffset,
  maxRecordBytes,
  deadlineReached = null,
) {
  if (!Number.isSafeInteger(endOffset) || endOffset <= 0) {
    return { ok: false, reason: "fork-history-prefix-offset-invalid", state: null };
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, endOffset));
  let position = 0;
  let pending = Buffer.alloc(0);
  let pendingStart = 0;
  let lineNumber = 0;
  let firstRecordSeen = false;
  let firstRecordAnchorEndOffset = null;
  let firstRecordAnchorSha256 = null;
  let lastTimestamp = null;
  let state = null;
  let rolloutThreadId = null;
  let rolloutLineageIds = [];
  const observedThreadIds = new Set();

  const replayLine = (input, byteOffset) => {
    lineNumber += 1;
    const isFirstRecord = !firstRecordSeen;
    firstRecordSeen = true;
    if (isFirstRecord) {
      firstRecordAnchorEndOffset = byteOffset + input.length + 1;
      firstRecordAnchorSha256 = createHash("sha256")
        .update(input)
        .update("\n")
        .digest("hex");
    }
    let bytes = input;
    if (bytes.length > 0 && bytes.at(-1) === 13) {
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (bytes.length === 0) {
      return isFirstRecord
        ? { ok: false, reason: "fork-history-first-record-invalid" }
        : { ok: true };
    }
    if (bytes.length > maxRecordBytes) {
      return { ok: false, reason: "fork-history-prefix-record-too-large" };
    }
    if (
      isFirstRecord &&
      bytes.length >= 3 &&
      bytes[0] === 0xef &&
      bytes[1] === 0xbb &&
      bytes[2] === 0xbf
    ) {
      bytes = bytes.subarray(3);
    }

    let value;
    try {
      value = JSON.parse(decoder.decode(bytes));
    } catch {
      return isFirstRecord
        ? { ok: false, reason: "fork-history-first-record-invalid" }
        : { ok: true };
    }
    if (isFirstRecord && value?.type !== "session_meta") {
      return { ok: false, reason: "fork-history-first-record-invalid" };
    }
    const ownerLineage = advanceRolloutOwnerLineage(value, {
      rolloutThreadId,
      lineageIds: rolloutLineageIds,
      observedThreadIds,
    });
    if (ownerLineage.status === "invalid" || ownerLineage.status === "mismatch") {
      return {
        ok: false,
        reason:
          ownerLineage.status === "invalid"
            ? "rollout-owner-prefix-invalid"
            : "rollout-owner-prefix-mismatch",
      };
    }
    if (ownerLineage.status === "accepted") {
      rolloutThreadId = ownerLineage.rolloutThreadId;
      rolloutLineageIds = ownerLineage.lineageIds;
    }
    const recordOwner = recordThreadIdentity(value);
    const advanced = advanceRolloutHistoryScope(value, state, { isFirstRecord });
    if (advanced.status === "missing" || advanced.status === "invalid") {
      return { ok: false, reason: advanced.reason };
    }
    state = advanced.state;
    if (advanced.status === "skip") return { ok: true };
    if (recordOwner.status === "invalid" || recordOwner.status === "conflict") {
      return { ok: false, reason: "rollout-owner-prefix-invalid" };
    }
    if (recordOwner.status === "valid") {
      observedThreadIds.add(recordOwner.threadId);
      if (rolloutThreadId && rolloutThreadId !== recordOwner.threadId) {
        return { ok: false, reason: "rollout-owner-prefix-mismatch" };
      }
    }
    if (typeof value?.timestamp === "string") {
      const timestamp = Date.parse(value.timestamp);
      if (!Number.isNaN(timestamp)) lastTimestamp = timestamp;
    }
    return { ok: true };
  };

  while (position < endOffset) {
    assertDeadlineOpen(deadlineReached);
    const length = Math.min(chunk.length, endOffset - position);
    const bytesRead = fs.readSync(descriptor, chunk, 0, length, position);
    if (bytesRead === 0) throw new Error("history prefix became unreadable");
    const current = chunk.subarray(0, bytesRead);
    let start = 0;
    while (start < current.length) {
      const newline = current.indexOf(10, start);
      if (newline === -1) {
        const tail = current.subarray(start);
        if (pending.length === 0) pendingStart = position + start;
        pending = pending.length === 0 ? Buffer.from(tail) : Buffer.concat([pending, tail]);
        if (pending.length > maxRecordBytes) {
          return { ok: false, reason: "fork-history-prefix-record-too-large", state: null };
        }
        break;
      }
      const fragment = current.subarray(start, newline);
      const line = pending.length === 0 ? fragment : Buffer.concat([pending, fragment]);
      const lineStart = pending.length === 0 ? position + start : pendingStart;
      pending = Buffer.alloc(0);
      const replayed = replayLine(line, lineStart);
      if (!replayed.ok) return { ...replayed, state: null };
      start = newline + 1;
      pendingStart = position + start;
    }
    position += bytesRead;
  }
  assertDeadlineOpen(deadlineReached);
  if (
    firstRecordSeen &&
    (!forkHistoryStateValid(state, true) ||
      !normalizedUuid(rolloutThreadId) ||
      !canonicalRolloutLineageIds(rolloutLineageIds)?.includes(rolloutThreadId))
  ) {
    return { ok: false, reason: "fork-history-prefix-incomplete", state: null };
  }
  return {
    ok: true,
    reason: null,
    state,
    lineNumber,
    pending,
    pendingStart,
    lastTimestamp,
    firstRecordSeen,
    firstRecordAnchorEndOffset,
    firstRecordAnchorSha256,
    rolloutThreadId,
    rolloutLineageIds: canonicalRolloutLineageIds(rolloutLineageIds) || [],
  };
}

export function normalizeRolloutRecord(value, context = {}) {
  const envelopeType = typeof value?.type === "string" ? value.type : null;
  const payload =
    value && value.payload && typeof value.payload === "object" && !Array.isArray(value.payload)
      ? value.payload
      : {};
  const item =
    payload.item && typeof payload.item === "object" && !Array.isArray(payload.item)
      ? payload.item
      : null;
  const completedWrapper = envelopeType === "event_msg" && payload.type === "item_completed";
  const legacyItem =
    envelopeType === "event_msg" && !Object.hasOwn(payload, "type") && item !== null;

  if (completedWrapper) {
    const itemType = typeof item?.type === "string" ? item.type : null;
    const outerTurnId = normalizedTurnId(payload.turn_id);
    const outerThreadId =
      typeof payload.thread_id === "string" && payload.thread_id.length > 0
        ? payload.thread_id
        : null;
    const innerTurnPresent = Boolean(item && Object.hasOwn(item, "turn_id"));
    const innerThreadPresent = Boolean(item && Object.hasOwn(item, "thread_id"));
    const innerTurnId = innerTurnPresent ? normalizedTurnId(item.turn_id) : null;
    const expectedThreadId =
      typeof context.rolloutThreadId === "string" && context.rolloutThreadId.length > 0
        ? context.rolloutThreadId
        : null;
    const identityValid =
      outerTurnId !== null &&
      (!Object.hasOwn(payload, "turn_id") || typeof payload.turn_id === "string") &&
      (!Object.hasOwn(payload, "thread_id") || outerThreadId !== null) &&
      (!innerTurnPresent || (innerTurnId !== null && innerTurnId === outerTurnId)) &&
      (!innerThreadPresent ||
        (typeof item.thread_id === "string" &&
          outerThreadId !== null &&
          item.thread_id.toLowerCase() === outerThreadId.toLowerCase())) &&
      (!expectedThreadId ||
        !outerThreadId ||
        expectedThreadId.toLowerCase() === outerThreadId.toLowerCase());
    const namedClass = Boolean(item && itemType !== null && COMPLETED_ITEM_TYPES.has(itemType));
    const accepted = Boolean(namedClass && identityValid);
    // A case- or separator-variant of a named class is drift on that class, not a new class.
    const classDrift =
      itemType !== null && !namedClass && NAMED_ITEM_TYPES_FOLDED.has(foldItemClass(itemType));
    // Unknown-but-inert: a class that names itself, is not a spelling of a named class, has valid
    // outer identity and carries no body/role-bearing field. `itemType !== null` is what keeps a
    // missing or non-string class poison and guarantees every inert admission can name the class
    // its diagnostic logs; see the four fail-closed conditions above ITEM_BODY_BEARING_KEYS.
    const inertUnknown = Boolean(
      item &&
        itemType !== null &&
        !namedClass &&
        !classDrift &&
        identityValid &&
        !itemCarriesBodyOrRole(item),
    );
    const semanticType = accepted ? COMPLETED_ITEM_SEMANTICS.get(itemType) || null : null;
    const semanticRoleValid =
      semanticType === null || semanticEventRoleValid(envelopeType, semanticType, item);
    return {
      envelopeType,
      payloadType: semanticType || "item_completed",
      itemType,
      itemId: accepted && semanticRoleValid && typeof item.id === "string" ? item.id : null,
      role:
        semanticType && semanticRoleValid && typeof item.role === "string" ? item.role : null,
      phase:
        semanticType && semanticRoleValid && typeof item.phase === "string" ? item.phase : null,
      turnId: outerTurnId,
      threadId: outerThreadId,
      lastAgentMessage: undefined,
      text: semanticType && semanticRoleValid ? textFromAllowedFields(item) : "",
      timestamp: typeof value?.timestamp === "string" ? value.timestamp : null,
      line: context.line ?? null,
      byteOffset: context.byteOffset ?? null,
      interAgent: false,
      unknownItemClass: inertUnknown ? itemType : null,
      unknownEnvelopeType: null,
      knownPair: (accepted || inertUnknown) && semanticRoleValid,
    };
  }

  const body = legacyItem ? item : payload;
  const payloadType = typeof body.type === "string" ? body.type : null;
  const innerTurnPresent = legacyItem && Object.hasOwn(body, "turn_id");
  const innerThreadPresent = legacyItem && Object.hasOwn(body, "thread_id");
  const innerTurnId = normalizedTurnId(body.turn_id);
  const innerThreadId =
    typeof body.thread_id === "string" && body.thread_id.length > 0 ? body.thread_id : null;
  const outerTurnPresent = legacyItem && Object.hasOwn(payload, "turn_id");
  const outerThreadPresent = legacyItem && Object.hasOwn(payload, "thread_id");
  const outerTurnId = legacyItem ? normalizedTurnId(payload.turn_id) : null;
  const outerThreadId =
    legacyItem && typeof payload.thread_id === "string" && payload.thread_id.length > 0
      ? payload.thread_id
      : null;
  const expectedThreadId =
    typeof context.rolloutThreadId === "string" && context.rolloutThreadId.length > 0
      ? context.rolloutThreadId
      : null;
  const selectedThreadId = outerThreadId || innerThreadId;
  const legacyIdentityValid =
    !legacyItem ||
    ((!outerTurnPresent || outerTurnId !== null) &&
      (!outerThreadPresent || outerThreadId !== null) &&
      (!innerTurnPresent || innerTurnId !== null) &&
      (!innerThreadPresent || innerThreadId !== null) &&
      (!outerTurnId || !innerTurnId || outerTurnId === innerTurnId) &&
      (!outerThreadId ||
        !innerThreadId ||
        outerThreadId.toLowerCase() === innerThreadId.toLowerCase()) &&
      (!expectedThreadId ||
        !selectedThreadId ||
        expectedThreadId.toLowerCase() === selectedThreadId.toLowerCase()));
  const directIdentityValid =
    legacyItem ||
    ((!Object.hasOwn(body, "turn_id") || innerTurnId !== null) &&
      (!Object.hasOwn(body, "thread_id") || innerThreadId !== null) &&
      (!expectedThreadId ||
        !innerThreadId ||
        expectedThreadId.toLowerCase() === innerThreadId.toLowerCase()));
  const identityValid = legacyIdentityValid && directIdentityValid;
  const turnId = legacyItem ? outerTurnId || innerTurnId : innerTurnId;
  const threadId = legacyItem ? selectedThreadId : innerThreadId;
  const semanticRoleValid = semanticEventRoleValid(envelopeType, payloadType, body);
  const role =
    identityValid && semanticRoleValid && typeof body.role === "string" ? body.role : null;
  const phase =
    identityValid && semanticRoleValid && typeof body.phase === "string" ? body.phase : null;
  const interAgent = envelopeType === "response_item" && payloadType === "agent_message";
  const inertResponseItem = envelopeType === "response_item" && payloadType === "compaction";
  const inertUnknownEnvelope = unknownTypelessEnvelope(envelopeType, value?.payload);
  const lastAgentMessage =
    typeof body.last_agent_message === "string" || body.last_agent_message === null
      ? body.last_agent_message
      : undefined;
  const turnError =
    identityValid && envelopeType === "event_msg" && payloadType === "task_complete"
      ? taskCompleteError(body)
      : null;
  const appliedModel =
    identityValid && envelopeType === "turn_context"
      ? appliedModelState(body)
      : null;
  return {
    envelopeType,
    payloadType,
    role,
    phase,
    turnId,
    threadId,
    itemType: null,
    itemId: null,
    unknownItemClass: null,
    unknownEnvelopeType: inertUnknownEnvelope && identityValid ? envelopeType : null,
    lastAgentMessage,
    ...(turnError ? { turnError } : {}),
    ...(appliedModel ? { appliedModel } : {}),
    text:
      interAgent || inertResponseItem || !identityValid || !semanticRoleValid
        ? ""
        : textFromAllowedFields(body),
    timestamp: typeof value?.timestamp === "string" ? value.timestamp : null,
    line: context.line ?? null,
    byteOffset: context.byteOffset ?? null,
    interAgent,
    knownPair:
      identityValid &&
      semanticRoleValid &&
      (knownPair(envelopeType, payloadType) ||
        settingsResponseItem(envelopeType, payloadType, body) ||
        inertUnknownEnvelope),
  };
}

function retainForCorrelation(record) {
  if (record.knownPair !== true) return false;
  if (record.envelopeType === "turn_context") {
    // Retain only the privacy-safe state projection, never the raw context or model value.
    return record.turnId !== null && record.appliedModel !== undefined;
  }
  if (record.envelopeType === "event_msg") {
    return RETAINED_EVENT_TYPES.has(record.payloadType);
  }
  return record.envelopeType === "response_item" && record.payloadType === "agent_message";
}

function canonicalPath(filePath) {
  let resolved;
  try {
    resolved = fs.realpathSync.native(filePath);
  } catch {
    resolved = path.resolve(filePath);
  }
  if (process.platform === "win32") {
    if (resolved.startsWith("\\\\?\\UNC\\")) {
      resolved = `\\\\${resolved.slice(8)}`;
    } else if (resolved.startsWith("\\\\?\\")) {
      resolved = resolved.slice(4);
    }
    resolved = resolved.toLowerCase();
  }
  return resolved;
}

function fileIdentity(filePath, stat, exactStat) {
  const inode = exactStat?.ino ?? BigInt(stat.ino || 0);
  const device = exactStat?.dev ?? BigInt(stat.dev || 0);
  const canonical = canonicalPath(filePath);
  return {
    canonicalPath: canonical,
    key: inode !== 0n ? `${device}:${inode}` : canonical,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

function assertDeadlineOpen(deadlineReached) {
  if (deadlineReached?.()) {
    const error = new Error("rollout read deadline exceeded");
    error.code = DEADLINE_ERROR_CODE;
    throw error;
  }
}

function readContentAnchor(descriptor, endOffset, deadlineReached = null) {
  assertDeadlineOpen(deadlineReached);
  const length = Math.min(CONTENT_ANCHOR_BYTES, endOffset);
  const offset = endOffset - length;
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    assertDeadlineOpen(deadlineReached);
    const bytesRead = fs.readSync(descriptor, buffer, total, length - total, offset + total);
    if (bytesRead === 0) throw new Error("content anchor became unreadable");
    total += bytesRead;
  }
  assertDeadlineOpen(deadlineReached);
  return {
    endOffset,
    sha256: createHash("sha256").update(buffer).digest("hex"),
  };
}

function updatePrefixHash(descriptor, endOffset, hash, deadlineReached = null) {
  if (!Number.isSafeInteger(endOffset) || endOffset <= 0) {
    throw new Error("prefix anchor offset is invalid");
  }
  const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, endOffset));
  let position = 0;
  while (position < endOffset) {
    assertDeadlineOpen(deadlineReached);
    const length = Math.min(buffer.length, endOffset - position);
    const bytesRead = fs.readSync(descriptor, buffer, 0, length, position);
    if (bytesRead === 0) throw new Error("prefix anchor became unreadable");
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  assertDeadlineOpen(deadlineReached);
  return hash;
}

function readPrefixAnchor(descriptor, endOffset, deadlineReached = null) {
  const hash = updatePrefixHash(
    descriptor,
    endOffset,
    createHash("sha256"),
    deadlineReached,
  );
  return { endOffset, sha256: hash.digest("hex") };
}

function failure(filePath, reason, diagnostics = [], extra = {}) {
  return {
    ok: false,
    integrityValidated: false,
    path: filePath,
    reason,
    records: extra.records || [],
    diagnostics,
    parseErrorCount: extra.parseErrorCount || 0,
    partialTail: false,
    cursor: extra.cursor || null,
  };
}

function deadlineFailure(filePath, deadlineAt, byteOffset, extra = {}) {
  return failure(filePath, "deadline-exceeded", [
    ...(extra.diagnostics || []),
    diagnostic("deadline-exceeded", { path: filePath, byteOffset, deadlineAt }),
  ], extra);
}

export function readRolloutFile(filePath, options = {}) {
  const maxRecordBytes = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;
  const now = options.now || Date.now;
  const deadlineAt = options.deadlineAt ?? Number.POSITIVE_INFINITY;
  const deadlineReached = Number.isFinite(deadlineAt)
    ? () => now() >= deadlineAt
    : null;
  if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes <= 0) {
    return failure(filePath, "invalid-record-cap", [
      diagnostic("invalid-record-cap", { path: filePath, maxRecordBytes }),
    ]);
  }

  let descriptor;
  let initialStat;
  let exactInitialStat;
  try {
    descriptor = fs.openSync(filePath, "r");
    initialStat = fs.fstatSync(descriptor);
    exactInitialStat = fs.fstatSync(descriptor, { bigint: true });
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    return failure(filePath, error?.code === "ENOENT" ? "missing" : "unreadable", [
      diagnostic("read-error", { path: filePath, message: error.message }),
    ]);
  }

  if (!initialStat.isFile()) {
    fs.closeSync(descriptor);
    return failure(filePath, "unreadable", [diagnostic("not-regular-file", { path: filePath })]);
  }

  const identity = fileIdentity(filePath, initialStat, exactInitialStat);
  const previous = options.cursor || null;
  if (previous && !forkHistoryCursorStateValid(previous)) {
    fs.closeSync(descriptor);
    return failure(filePath, "invalid-cursor", [
      diagnostic("fork-history-cursor-invalid", { path: filePath }),
    ]);
  }
  if (
    typeof options.expectedIdentityKey === "string" &&
    options.expectedIdentityKey.length > 0 &&
    options.expectedIdentityKey !== identity.key
  ) {
    fs.closeSync(descriptor);
    return failure(filePath, "file-replaced", [
      diagnostic("file-replaced", {
        path: filePath,
        expectedIdentity: options.expectedIdentityKey,
        identity: identity.key,
      }),
    ]);
  }
  if (previous?.identityKey && previous.identityKey !== identity.key) {
    fs.closeSync(descriptor);
    return failure(filePath, "file-replaced", [
      diagnostic("file-replaced", {
        path: filePath,
        previousIdentity: previous.identityKey,
        identity: identity.key,
      }),
    ]);
  }
  if (
    previous &&
    (typeof previous.canonicalPath !== "string" ||
      previous.canonicalPath.length === 0 ||
      previous.canonicalPath !== identity.canonicalPath)
  ) {
    fs.closeSync(descriptor);
    return failure(filePath, "file-replaced", [
      diagnostic("canonical-path-changed", {
        path: filePath,
        previousCanonicalPath: previous.canonicalPath || null,
        canonicalPath: identity.canonicalPath,
      }),
    ]);
  }
  if (previous && initialStat.size < previous.size) {
    fs.closeSync(descriptor);
    return failure(filePath, "file-truncated", [
      diagnostic("file-truncated", {
        path: filePath,
        previousSize: previous.size,
        size: initialStat.size,
      }),
    ]);
  }
  const expectedRolloutThreadId =
    typeof options.rolloutThreadId === "string"
      ? normalizedUuid(options.rolloutThreadId)
      : null;
  if (typeof options.rolloutThreadId === "string" && !expectedRolloutThreadId) {
    fs.closeSync(descriptor);
    return failure(filePath, "rollout-owner-invalid", [
      diagnostic("schema-drift", {
        path: filePath,
        line: null,
        byteOffset: 0,
        envelopeType: "session_meta",
        payloadType: null,
        reason: "rollout-thread-id-invalid",
      }),
    ]);
  }
  const previousRolloutThreadId = normalizedUuid(previous?.rolloutThreadId);
  if (
    previous &&
    expectedRolloutThreadId &&
    previousRolloutThreadId !== expectedRolloutThreadId
  ) {
    fs.closeSync(descriptor);
    return failure(filePath, "rollout-owner-mismatch", [
      diagnostic("schema-drift", {
        path: filePath,
        line: null,
        byteOffset: 0,
        envelopeType: "session_meta",
        payloadType: null,
        reason: "rollout-thread-id-mismatch",
      }),
    ]);
  }

  let initialAnchor;
  let revalidatedForkHistoryScope = previous?.forkHistoryScope || null;
  let revalidatedRolloutThreadId = previousRolloutThreadId;
  let revalidatedRolloutLineageIds = Array.isArray(previous?.rolloutLineageIds)
    ? [...previous.rolloutLineageIds]
    : previousRolloutThreadId
      ? [previousRolloutThreadId]
      : [];
  let revalidatedPrefixState = null;
  const observedPrefixHash = createHash("sha256");
  try {
    initialAnchor = readContentAnchor(descriptor, initialStat.size, deadlineReached);
    if (previous) {
      if (
        !Number.isSafeInteger(previous.prefixEndOffset) ||
        previous.prefixEndOffset <= 0 ||
        previous.prefixEndOffset !== previous.offset ||
        previous.prefixEndOffset > initialStat.size ||
        typeof previous.prefixSha256 !== "string" ||
        !/^[0-9a-f]{64}$/i.test(previous.prefixSha256)
      ) {
        fs.closeSync(descriptor);
        return failure(filePath, "invalid-cursor", [
          diagnostic("consumed-prefix-anchor-missing", { path: filePath }),
        ]);
      }
      updatePrefixHash(
        descriptor,
        previous.prefixEndOffset,
        observedPrefixHash,
        deadlineReached,
      );
      if (observedPrefixHash.copy().digest("hex") !== previous.prefixSha256) {
        fs.closeSync(descriptor);
        return failure(filePath, "file-replaced", [
          diagnostic("consumed-prefix-changed", {
            path: filePath,
            anchorEndOffset: previous.prefixEndOffset,
          }),
        ]);
      }
    }
    if (previous?.anchorSha256) {
      const previousAnchor = readContentAnchor(
        descriptor,
        previous.anchorEndOffset,
        deadlineReached,
      );
      if (previousAnchor.sha256 !== previous.anchorSha256) {
        fs.closeSync(descriptor);
        return failure(filePath, "file-replaced", [
          diagnostic("content-anchor-changed", {
            path: filePath,
            anchorEndOffset: previous.anchorEndOffset,
          }),
        ]);
      }
    }
    if (previous?.firstRecordSeen === true) {
      if (
        !Number.isSafeInteger(previous.firstRecordAnchorEndOffset) ||
        previous.firstRecordAnchorEndOffset <= 0 ||
        typeof previous.firstRecordAnchorSha256 !== "string" ||
        !/^[0-9a-f]{64}$/i.test(previous.firstRecordAnchorSha256)
      ) {
        fs.closeSync(descriptor);
        return failure(filePath, "invalid-cursor", [
          diagnostic("first-record-anchor-missing", { path: filePath }),
        ]);
      }
      const previousFirstRecordAnchor = readPrefixAnchor(
        descriptor,
        previous.firstRecordAnchorEndOffset,
        deadlineReached,
      );
      if (previousFirstRecordAnchor.sha256 !== previous.firstRecordAnchorSha256) {
        fs.closeSync(descriptor);
        return failure(filePath, "file-replaced", [
          diagnostic("first-record-changed", {
            path: filePath,
            anchorEndOffset: previous.firstRecordAnchorEndOffset,
          }),
        ]);
      }
    } else if (
      previous &&
      (previous.firstRecordSeen !== false ||
        previous.firstRecordAnchorEndOffset !== null ||
        previous.firstRecordAnchorSha256 !== null)
    ) {
      fs.closeSync(descriptor);
      return failure(filePath, "invalid-cursor", [
        diagnostic("first-record-anchor-missing", { path: filePath }),
      ]);
    }
    if (previous) {
      if (
        typeof previous.partialBase64 !== "string" ||
        !Number.isSafeInteger(previous.partialStart) ||
        previous.partialStart < 0 ||
        previous.partialStart > previous.offset ||
        (previous.firstRecordSeen === true &&
          previous.partialStart < previous.firstRecordAnchorEndOffset) ||
        (previous.partialBase64 === "" && previous.partialStart !== previous.offset)
      ) {
        fs.closeSync(descriptor);
        return failure(filePath, "invalid-cursor", [
          diagnostic("fork-history-prefix-offset-invalid", { path: filePath }),
        ]);
      }
      const replayedHistory = replayConsumedHistoryScope(
        descriptor,
        previous.offset,
        maxRecordBytes,
        deadlineReached,
      );
      if (
        !replayedHistory.ok ||
        !cursorPrefixStateMatches(previous, replayedHistory, maxRecordBytes)
      ) {
        fs.closeSync(descriptor);
        return failure(filePath, "invalid-cursor", [
          diagnostic("rollout-prefix-cursor-mismatch", {
            path: filePath,
            reason: replayedHistory.reason || "rollout-prefix-state-mismatch",
          }),
        ]);
      }
      const replayedCursorState = replayedHistory.firstRecordSeen
        ? replayedHistory
        : {
            ...replayedHistory,
            rolloutThreadId: expectedRolloutThreadId,
            rolloutLineageIds: expectedRolloutThreadId ? [expectedRolloutThreadId] : [],
          };
      if (
        replayedHistory.firstRecordSeen
          ? !forkHistoryStatesEqual(previous.forkHistoryScope, replayedHistory.state)
          : previous.forkHistoryScope !== null || replayedHistory.state !== null
      ) {
        fs.closeSync(descriptor);
        return failure(filePath, "invalid-cursor", [
          diagnostic("fork-history-cursor-mismatch", {
            path: filePath,
            reason: replayedHistory.reason || "fork-history-state-mismatch",
          }),
        ]);
      }
      if (!rolloutOwnerStatesEqual(previous, replayedCursorState)) {
        fs.closeSync(descriptor);
        return failure(filePath, "invalid-cursor", [
          diagnostic("rollout-owner-cursor-mismatch", {
            path: filePath,
            reason: "rollout-owner-state-mismatch",
          }),
        ]);
      }
      revalidatedForkHistoryScope = replayedHistory.state;
      revalidatedRolloutThreadId = replayedCursorState.rolloutThreadId;
      revalidatedRolloutLineageIds = replayedCursorState.rolloutLineageIds;
      revalidatedPrefixState = replayedHistory;
    }
  } catch (error) {
    fs.closeSync(descriptor);
    if (error?.code === DEADLINE_ERROR_CODE) {
      return deadlineFailure(filePath, deadlineAt, previous?.offset || 0);
    }
    return failure(filePath, "unreadable", [
      diagnostic("anchor-read-error", { path: filePath, message: error.message }),
    ]);
  }

  const records = [];
  const diagnostics = [];
  const retainRecords = options.retainRecords !== false;
  const onRecord = typeof options.onRecord === "function" ? options.onRecord : null;
  const onObservedRecord =
    typeof options.onObservedRecord === "function" ? options.onObservedRecord : null;
  let parseErrorCount = 0;
  let lineNumber = revalidatedPrefixState?.lineNumber ?? 0;
  let position = previous?.offset || 0;
  let pending = revalidatedPrefixState
    ? Buffer.from(revalidatedPrefixState.pending)
    : Buffer.alloc(0);
  let pendingStart = revalidatedPrefixState?.pendingStart ?? position;
  let previousTimestamp = revalidatedPrefixState?.lastTimestamp ?? null;
  let firstRecordSeen = revalidatedPrefixState?.firstRecordSeen ?? false;
  let firstRecordAnchorEndOffset =
    revalidatedPrefixState?.firstRecordAnchorEndOffset ?? null;
  let firstRecordAnchorSha256 =
    revalidatedPrefixState?.firstRecordAnchorSha256 ?? null;
  let rolloutThreadId =
    revalidatedRolloutThreadId || expectedRolloutThreadId || null;
  let rolloutLineageIds = revalidatedRolloutLineageIds.length > 0
    ? [...revalidatedRolloutLineageIds]
    : rolloutThreadId
      ? [rolloutThreadId]
      : [];
  let forkHistoryScope = revalidatedForkHistoryScope;
  const observedThreadIds = new Set();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  const callRecordHandler = (handler, item) => {
    try {
      if (handler) handler(item);
      return null;
    } catch (error) {
      return failure(filePath, "record-handler-error", [
        ...diagnostics,
        diagnostic("record-handler-error", {
          path: filePath,
          line: item.line,
          byteOffset: item.byteOffset,
          message: error.message,
        }),
      ], { records, parseErrorCount });
    }
  };

  const observeRecord = (item) => callRecordHandler(onObservedRecord, item);
  const emitRecord = (item) => {
    const handlerFailure = callRecordHandler(onRecord, item);
    if (handlerFailure) return handlerFailure;
    if (retainRecords) records.push(item);
    return null;
  };

  const parseLine = (input, byteOffset) => {
    lineNumber += 1;
    const isFirstPhysicalRecord = !firstRecordSeen;
    firstRecordSeen = true;
    if (isFirstPhysicalRecord) {
      firstRecordAnchorEndOffset = byteOffset + input.length + 1;
      firstRecordAnchorSha256 = createHash("sha256")
        .update(input)
        .update("\n")
        .digest("hex");
    }
    let bytes = input;
    if (bytes.length > 0 && bytes.at(-1) === 13) {
      bytes = bytes.subarray(0, bytes.length - 1);
      diagnostics.push(diagnostic("crlf", { path: filePath, line: lineNumber, byteOffset }));
    }
    if (bytes.length === 0) {
      if (isFirstPhysicalRecord) {
        return failure(filePath, "rollout-owner-missing", [
          ...diagnostics,
          diagnostic("schema-drift", {
            path: filePath,
            line: lineNumber,
            byteOffset,
            envelopeType: null,
            payloadType: null,
            reason: "rollout-thread-id-missing",
          }),
        ], { records, parseErrorCount });
      }
      diagnostics.push(diagnostic("blank-line", { path: filePath, line: lineNumber, byteOffset }));
      return null;
    }
    if (bytes.length > maxRecordBytes) {
      return failure(filePath, "record-too-large", [
        ...diagnostics,
        diagnostic("record-too-large", {
          path: filePath,
          line: lineNumber,
          byteOffset,
          bytes: bytes.length,
          maxRecordBytes,
        }),
      ], { records, parseErrorCount });
    }
    if (isFirstPhysicalRecord && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      bytes = bytes.subarray(3);
      diagnostics.push(diagnostic("utf8-bom", { path: filePath, line: lineNumber, byteOffset }));
    }
    let text;
    try {
      text = decoder.decode(bytes);
    } catch (error) {
      return failure(filePath, "invalid-utf8", [
        ...diagnostics,
        diagnostic("invalid-utf8", {
          path: filePath,
          line: lineNumber,
          byteOffset,
          message: error.message,
        }),
      ], { records, parseErrorCount });
    }
    let value;
    try {
      value = JSON.parse(text);
    } catch (error) {
      parseErrorCount += 1;
      const item = {
        parseError: true,
        line: lineNumber,
        byteOffset,
        path: filePath,
        message: error.message,
      };
      const observerFailure = observeRecord(item);
      const handlerFailure = observerFailure || emitRecord(item);
      diagnostics.push(diagnostic("malformed-json", item));
      if (isFirstPhysicalRecord) {
        return failure(filePath, "rollout-owner-missing", [
          ...diagnostics,
          diagnostic("schema-drift", {
            path: filePath,
            line: lineNumber,
            byteOffset,
            envelopeType: null,
            payloadType: null,
            reason: "rollout-thread-id-missing",
          }),
        ], { records, parseErrorCount });
      }
      return handlerFailure;
    }
    if (isFirstPhysicalRecord && value?.type !== "session_meta") {
      return failure(filePath, "rollout-owner-missing", [
        ...diagnostics,
        diagnostic("schema-drift", {
          path: filePath,
          line: lineNumber,
          byteOffset,
          envelopeType: typeof value?.type === "string" ? value.type : null,
          payloadType: typeof value?.payload?.type === "string" ? value.payload.type : null,
          reason: "rollout-thread-id-missing",
        }),
      ], { records, parseErrorCount });
    }
    const ownerLineage = advanceRolloutOwnerLineage(value, {
      rolloutThreadId,
      lineageIds: rolloutLineageIds,
      observedThreadIds,
    });
    if (ownerLineage.status === "invalid" || ownerLineage.status === "mismatch") {
      const invalid = ownerLineage.status === "invalid";
      return failure(filePath, invalid ? "rollout-owner-invalid" : "rollout-owner-mismatch", [
        ...diagnostics,
        diagnostic("schema-drift", {
          path: filePath,
          line: lineNumber,
          byteOffset,
          envelopeType: "session_meta",
          payloadType: null,
          reason: invalid ? "rollout-thread-id-invalid" : "rollout-thread-id-mismatch",
        }),
      ], { records, parseErrorCount });
    }
    if (ownerLineage.status === "accepted") {
      rolloutThreadId = ownerLineage.rolloutThreadId;
      rolloutLineageIds = ownerLineage.lineageIds;
    }
    const recordOwner = recordThreadIdentity(value);
    const historyScope = advanceRolloutHistoryScope(value, forkHistoryScope, {
      isFirstRecord: isFirstPhysicalRecord,
    });
    if (historyScope.status === "missing" || historyScope.status === "invalid") {
      const missing = historyScope.status === "missing";
      return failure(
        filePath,
        missing ? "rollout-history-boundary-missing" : "rollout-history-boundary-invalid",
        [
          ...diagnostics,
          diagnostic("schema-drift", {
            path: filePath,
            line: lineNumber,
            byteOffset,
            envelopeType: typeof value?.type === "string" ? value.type : null,
            payloadType: typeof value?.payload?.type === "string" ? value.payload.type : null,
            reason: historyScope.reason,
          }),
        ],
        { records, parseErrorCount },
      );
    }
    forkHistoryScope = historyScope.state;
    if (historyScope.status === "skip") return null;
    if (recordOwner.status === "invalid" || recordOwner.status === "conflict") {
      const ownerReason =
        recordOwner.status === "invalid"
          ? "rollout-thread-id-invalid"
          : "rollout-thread-id-mismatch";
      return failure(
        filePath,
        recordOwner.status === "invalid" ? "rollout-owner-invalid" : "rollout-owner-mismatch",
        [
          ...diagnostics,
          diagnostic("schema-drift", {
            path: filePath,
            line: lineNumber,
            byteOffset,
            envelopeType: typeof value?.type === "string" ? value.type : null,
            payloadType: typeof value?.payload?.type === "string" ? value.payload.type : null,
            reason: ownerReason,
          }),
        ],
        { records, parseErrorCount },
      );
    }
    if (recordOwner.status === "valid") {
      observedThreadIds.add(recordOwner.threadId);
      if (
        rolloutThreadId &&
        rolloutThreadId.toLowerCase() !== recordOwner.threadId
      ) {
        return failure(filePath, "rollout-owner-mismatch", [
          ...diagnostics,
          diagnostic("schema-drift", {
            path: filePath,
            line: lineNumber,
            byteOffset,
            envelopeType: typeof value?.type === "string" ? value.type : null,
            payloadType: typeof value?.payload?.type === "string" ? value.payload.type : null,
            reason: "rollout-thread-id-mismatch",
          }),
        ], { records, parseErrorCount });
      }
    }
    const normalized = normalizeRolloutRecord(value, {
      line: lineNumber,
      byteOffset,
      rolloutThreadId,
    });
    // Activity and other integrity projections need the complete parsed stream, including
    // unknown schema pairs that are deliberately excluded from correlation retention.
    const observerFailure = observeRecord(normalized);
    if (observerFailure) return observerFailure;
    if (retainForCorrelation(normalized)) {
      const handlerFailure = emitRecord(normalized);
      if (handlerFailure) return handlerFailure;
    }
    if (!normalized.knownPair) {
      diagnostics.push(
        diagnostic("schema-drift", {
          path: filePath,
          line: lineNumber,
          byteOffset,
          envelopeType: normalized.envelopeType,
          payloadType: normalized.payloadType,
          itemType: normalized.itemType ?? null,
        }),
      );
    } else if (normalized.unknownItemClass !== null && normalized.unknownItemClass !== undefined) {
      // Inert-but-logged (owner ruling B-1): recorded so an unrecognised class is visible and
      // datable, but deliberately NOT a 'schema-drift' code, because it must not poison its turn.
      diagnostics.push(
        diagnostic("unknown-item-class", {
          path: filePath,
          line: lineNumber,
          byteOffset,
          envelopeType: normalized.envelopeType,
          payloadType: normalized.payloadType,
          itemType: normalized.unknownItemClass,
        }),
      );
    } else if (
      normalized.unknownEnvelopeType !== null &&
      normalized.unknownEnvelopeType !== undefined
    ) {
      // Inert-but-logged at the envelope level (owner decision OD-35), on the same terms and for
      // the same reason: one diagnostic per occurrence, so the diagnostics themselves carry the
      // count and an unrecognised envelope type is visible and datable without poisoning a turn.
      diagnostics.push(
        diagnostic("unknown-envelope-type", {
          path: filePath,
          line: lineNumber,
          byteOffset,
          envelopeType: normalized.unknownEnvelopeType,
          payloadType: normalized.payloadType,
        }),
      );
    }
    if (normalized.timestamp) {
      const timestamp = Date.parse(normalized.timestamp);
      if (!Number.isNaN(timestamp)) {
        if (previousTimestamp !== null && timestamp < previousTimestamp) {
          diagnostics.push(diagnostic("timestamp-regression", { path: filePath, line: lineNumber }));
        }
        previousTimestamp = timestamp;
      }
    }
    return null;
  };

  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let fatalResult = null;
  let finalDescriptorStat = null;
  let finalInitialAnchor = null;
  let finalFirstRecordAnchor = null;
  let finalConsumedPrefixAnchor = null;
  let observedPrefixSha256 = null;
  let cursorAnchor = null;
  let finalDeadlineExceeded = false;
  try {
    while (fatalResult === null) {
      if (deadlineReached?.()) {
        fatalResult = deadlineFailure(filePath, deadlineAt, position, {
          records,
          diagnostics,
          parseErrorCount,
        });
        break;
      }
      const bytesRead = fs.readSync(descriptor, chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      const current = chunk.subarray(0, bytesRead);
      observedPrefixHash.update(current);
      let start = 0;
      while (start < current.length) {
        const newline = current.indexOf(10, start);
        if (newline === -1) {
          const tail = current.subarray(start);
          if (pending.length === 0) pendingStart = position + start;
          pending = pending.length === 0 ? Buffer.from(tail) : Buffer.concat([pending, tail]);
          if (pending.length > maxRecordBytes) {
            fatalResult = failure(filePath, "record-too-large", [
              ...diagnostics,
              diagnostic("record-too-large", {
                path: filePath,
                line: lineNumber + 1,
                byteOffset: pendingStart,
                bytes: pending.length,
                maxRecordBytes,
              }),
            ], { records, parseErrorCount });
          }
          break;
        }
        const fragment = current.subarray(start, newline);
        const line = pending.length === 0 ? fragment : Buffer.concat([pending, fragment]);
        const lineStart = pending.length === 0 ? position + start : pendingStart;
        pending = Buffer.alloc(0);
        fatalResult = parseLine(line, lineStart);
        start = newline + 1;
        pendingStart = position + start;
        if (fatalResult) break;
      }
      position += bytesRead;
    }
  } catch (error) {
    fatalResult = failure(filePath, "unreadable", [
      ...diagnostics,
      diagnostic("read-error", { path: filePath, byteOffset: position, message: error.message }),
    ], { records, parseErrorCount });
  } finally {
    try {
      observedPrefixSha256 = observedPrefixHash.digest("hex");
      finalDescriptorStat = fs.fstatSync(descriptor);
      if (finalDescriptorStat.size >= initialStat.size && finalDescriptorStat.size >= position) {
        finalInitialAnchor = readContentAnchor(
          descriptor,
          initialStat.size,
          deadlineReached,
        );
        cursorAnchor = readContentAnchor(descriptor, position, deadlineReached);
        if (position > 0) {
          finalConsumedPrefixAnchor = readPrefixAnchor(
            descriptor,
            position,
            deadlineReached,
          );
        }
        if (
          Number.isSafeInteger(firstRecordAnchorEndOffset) &&
          firstRecordAnchorEndOffset > 0
        ) {
          finalFirstRecordAnchor = readPrefixAnchor(
            descriptor,
            firstRecordAnchorEndOffset,
            deadlineReached,
          );
        }
      }
    } catch (error) {
      if (error?.code === DEADLINE_ERROR_CODE) {
        finalDeadlineExceeded = true;
      } else {
        finalDescriptorStat = null;
      }
    }
    fs.closeSync(descriptor);
  }
  if (fatalResult && fatalResult.reason !== "deadline-exceeded") return fatalResult;
  if (finalDeadlineExceeded) {
    return deadlineFailure(filePath, deadlineAt, position, {
      records,
      diagnostics,
      parseErrorCount,
    });
  }
  if (!finalDescriptorStat) {
    return failure(filePath, "unreadable", [
      ...diagnostics,
      diagnostic("descriptor-revalidation-failed", { path: filePath }),
    ], { records, parseErrorCount });
  }
  if (finalDescriptorStat.size < initialStat.size || finalDescriptorStat.size < position) {
    return failure(filePath, "file-truncated", [
      ...diagnostics,
      diagnostic("file-truncated", {
        path: filePath,
        initialSize: initialStat.size,
        finalSize: finalDescriptorStat.size,
        byteOffset: position,
      }),
    ], { records, parseErrorCount });
  }
  if (!finalInitialAnchor || finalInitialAnchor.sha256 !== initialAnchor.sha256) {
    return failure(filePath, "file-replaced", [
      ...diagnostics,
      diagnostic("content-anchor-changed", {
        path: filePath,
        anchorEndOffset: initialAnchor.endOffset,
      }),
    ], { records, parseErrorCount });
  }
  if (
    firstRecordAnchorEndOffset !== null &&
    (!finalFirstRecordAnchor ||
      finalFirstRecordAnchor.sha256 !== firstRecordAnchorSha256)
  ) {
    return failure(filePath, "file-replaced", [
      ...diagnostics,
      diagnostic("first-record-changed", {
        path: filePath,
        anchorEndOffset: firstRecordAnchorEndOffset,
      }),
    ], { records, parseErrorCount });
  }
  if (
    position > 0 &&
    (!finalConsumedPrefixAnchor ||
      finalConsumedPrefixAnchor.sha256 !== observedPrefixSha256)
  ) {
    return failure(filePath, "file-replaced", [
      ...diagnostics,
      diagnostic("consumed-prefix-changed", {
        path: filePath,
        anchorEndOffset: position,
      }),
    ], { records, parseErrorCount });
  }

  if (deadlineReached?.()) {
    return deadlineFailure(filePath, deadlineAt, position, {
      records,
      diagnostics,
      parseErrorCount,
    });
  }

  let pathIdentity;
  let pathObservedSize;
  let pathMinimumSize;
  try {
    const pathStat = fs.statSync(filePath);
    const exactPathStat = fs.statSync(filePath, { bigint: true });
    pathIdentity = fileIdentity(filePath, pathStat, exactPathStat);
    const exactPathSize = Number(exactPathStat.size);
    pathObservedSize = Math.max(pathStat.size, exactPathSize);
    pathMinimumSize = Math.min(pathStat.size, exactPathSize);
  } catch (error) {
    return failure(filePath, "file-replaced", [
      ...diagnostics,
      diagnostic("path-revalidation-failed", { path: filePath, message: error.message }),
    ], { records, parseErrorCount });
  }
  if (deadlineReached?.()) {
    return deadlineFailure(filePath, deadlineAt, position, {
      records,
      diagnostics,
      parseErrorCount,
    });
  }
  if (pathIdentity.key !== identity.key) {
    return failure(filePath, "file-replaced", [
      ...diagnostics,
      diagnostic("file-replaced", {
        path: filePath,
        previousIdentity: identity.key,
        identity: pathIdentity.key,
      }),
    ], { records, parseErrorCount });
  }
  if (pathMinimumSize < finalDescriptorStat.size || pathMinimumSize < position) {
    return failure(filePath, "file-truncated", [
      ...diagnostics,
      diagnostic("file-truncated", {
        path: filePath,
        descriptorSize: finalDescriptorStat.size,
        pathSize: pathMinimumSize,
        byteOffset: position,
      }),
    ], { records, parseErrorCount });
  }
  if (pathObservedSize > finalDescriptorStat.size) {
    diagnostics.push(diagnostic("file-grew-after-read", {
      path: filePath,
      descriptorSize: finalDescriptorStat.size,
      pathSize: pathObservedSize,
      byteOffset: position,
    }));
  }
  if (deadlineReached?.()) {
    return deadlineFailure(filePath, deadlineAt, position, {
      records,
      diagnostics,
      parseErrorCount,
    });
  }
  if (fatalResult) {
    return { ...fatalResult, integrityValidated: true };
  }
  if (
    position > 0 &&
    !(firstRecordSeen === false && pending.length > 0 && forkHistoryScope === null) &&
    !forkHistoryStateValid(forkHistoryScope, true)
  ) {
    return failure(filePath, "rollout-history-boundary-invalid", [
      ...diagnostics,
      diagnostic("schema-drift", {
        path: filePath,
        line: lineNumber,
        byteOffset: position,
        envelopeType: "session_meta",
        payloadType: null,
        reason: "fork-history-boundary-unseen",
      }),
    ], { records, parseErrorCount, integrityValidated: true });
  }
  if (
    !rolloutThreadId ||
    position === 0 ||
    !finalConsumedPrefixAnchor ||
    !cursorAnchor
  ) {
    return failure(filePath, "rollout-owner-missing", [
      ...diagnostics,
      diagnostic("schema-drift", {
        path: filePath,
        line: null,
        byteOffset: 0,
        envelopeType: "session_meta",
        payloadType: null,
        reason: "rollout-thread-id-missing",
      }),
    ], { records, parseErrorCount, integrityValidated: true });
  }
  const cursor = {
    identityKey: identity.key,
    canonicalPath: identity.canonicalPath,
    offset: position,
    size: pathObservedSize,
    lineNumber,
    partialBase64: pending.length > 0 ? pending.toString("base64") : "",
    partialStart: pendingStart,
    lastTimestamp: previousTimestamp,
    firstRecordSeen,
    firstRecordAnchorEndOffset,
    firstRecordAnchorSha256,
    rolloutThreadId,
    rolloutLineageIds,
    forkHistoryScope,
    prefixEndOffset: finalConsumedPrefixAnchor.endOffset,
    prefixSha256: finalConsumedPrefixAnchor.sha256,
    anchorEndOffset: cursorAnchor.endOffset,
    anchorSha256: cursorAnchor.sha256,
  };
  return {
    ok: true,
    integrityValidated: true,
    path: filePath,
    records,
    diagnostics,
    parseErrorCount,
    partialTail: pending.length > 0,
    cursor,
  };
}

function exactTaskBasename(text, basename) {
  if (typeof text !== "string" || !text.includes(basename)) return false;
  let offset = text.indexOf(basename);
  while (offset !== -1) {
    const before = offset === 0 ? "" : text[offset - 1];
    const after = text[offset + basename.length] || "";
    const beforeOk = before === "" || /[\\/"'\s]/.test(before);
    const afterOk = after === "" || /["'\s]/.test(after);
    if (beforeOk && afterOk) return true;
    offset = text.indexOf(basename, offset + 1);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Single shared turn-boundary state machine (A1).
//
// createTurnBoundaryAccumulator() is the ONLY boundary machine in the tooling.
// It is I/O-free and text-free: it consumes normalized records and emits
// immutable per-turn snapshots carrying EXACTLY the eight boundary fields below
// and no marker/text/lastAgentMessage/body/reply/source/verdict material. It
// alone owns start/current-turn selection, explicit-id and ordered-fallback
// binding, terminal binding, and supersession, and it carries the primary
// parser/schema-gap attribution (push-time for full-stream consumers,
// finish()-time windows for retained-only consumers); the dispatch lifecycle
// adapter additionally enforces the same in-window schema-gap rule over the
// same parser diagnostics in its own projection (see the finish() comment) --
// one rule, one signal, so the two attributions cannot disagree.
// Both consumers are thin projections over its snapshots: createDispatchCorrelator
// (A1 dispatch correlation) and summarizeThreadActivity (A4 thread activity).
// ---------------------------------------------------------------------------

const BOUNDARY_ERROR_CODES = new Set([
  "orphan-user-message",
  "user-message-turn-id-mismatch",
  "agent-message-turn-id-mismatch",
  "terminal-turn-id-mismatch",
  "terminal-turn-id-unexpected",
  "terminal-turn-id-missing",
]);

function buildTurnSnapshot(turn) {
  const diagnostics = [...turn.boundaryErrors];
  if (turn.superseded) {
    diagnostics.push(diagnostic("turn-superseded", { line: turn.startLine, turnId: turn.turnId }));
  }
  for (const line of turn.parseErrorLines) {
    diagnostics.push(diagnostic("malformed-json", { line }));
  }
  if (turn.schemaGap) {
    diagnostics.push(diagnostic("schema-drift", { turnId: turn.turnId }));
  }
  const parseGap = turn.parseErrorLines.length > 0 || turn.schemaGap;
  let activity;
  if (turn.superseded || turn.boundaryErrors.length > 0 || parseGap) {
    activity = "ambiguous";
  } else if (turn.terminalType) {
    activity = "closed";
  } else {
    activity = "open";
  }
  return Object.freeze({
    sequence: turn.sequence,
    turnId: turn.turnId,
    boundaryMode: turn.boundaryMode,
    activity,
    terminalType: turn.terminalType,
    terminalLine: turn.terminalLine,
    superseded: turn.superseded,
    diagnostics: Object.freeze(diagnostics),
  });
}

export function createTurnBoundaryAccumulator() {
  const explicit = new Map();
  const openTurns = [];
  let current = null;
  let sequence = 0;

  const finalize = (turn) => {
    if (turn.emitted) return null;
    turn.emitted = true;
    const index = openTurns.indexOf(turn);
    if (index !== -1) openTurns.splice(index, 1);
    return buildTurnSnapshot(turn);
  };

  const startTurn = (record) => {
    const turn = {
      sequence: sequence++,
      turnId: record.turnId,
      boundaryMode: record.turnId ? "turn-id" : "ordered-fallback",
      startLine: record.line,
      terminalType: null,
      terminalLine: null,
      superseded: false,
      boundaryErrors: [],
      parseErrorLines: [],
      schemaGap: false,
      emitted: false,
    };
    openTurns.push(turn);
    if (turn.turnId) explicit.set(turn.turnId, turn);
    return turn;
  };

  const startUnboundTurn = (record, kind) => {
    const turn = {
      sequence: sequence++,
      turnId: null,
      boundaryMode: "unbound",
      startLine: record.line,
      terminalType: null,
      terminalLine: null,
      superseded: false,
      boundaryErrors: [],
      parseErrorLines: [],
      schemaGap: false,
      emitted: false,
    };
    if (kind === "parse-error") turn.parseErrorLines.push(record.line);
    if (kind === "schema-gap") turn.schemaGap = true;
    if (kind === "orphan-user-message") {
      turn.boundaryErrors.push(
        diagnostic("orphan-user-message", { line: record.line }),
      );
    }
    openTurns.push(turn);
    current = turn;
    return turn;
  };

  return {
    push(record) {
      if (record.parseError) {
        if (current && !current.terminalType) {
          current.parseErrorLines.push(record.line);
          return { sequence: current.sequence, snapshots: [] };
        }
        const turn = startUnboundTurn(record, "parse-error");
        return { sequence: turn.sequence, snapshots: [] };
      }
      // Schema-drift attribution at push time (A1/F1): an unknown envelope/payload pair arriving
      // while a turn is open poisons THAT turn before it can finalize, so a later terminal still
      // yields a fail-closed 'ambiguous' snapshot instead of 'closed'. This is the same drift
      // signal (knownPair === false) from which the parser emits its 'schema-drift' diagnostics,
      // and the arrival-while-open condition is exactly the lifecycle adapter's in-window rule
      // (startLine < line < terminalLine) applied in stream order — the two cannot disagree.
      // Consumers that push only retained records never hit this branch; their still-open turns
      // keep the finish()-time window attribution below.
      if (record.knownPair === false) {
        if (current && !current.terminalType) {
          current.schemaGap = true;
          return { sequence: current.sequence, snapshots: [] };
        }
        const turn = startUnboundTurn(record, "schema-gap");
        return { sequence: turn.sequence, snapshots: [] };
      }
      if (record.envelopeType !== "event_msg") {
        return { sequence: null, snapshots: [] };
      }
      if (record.payloadType === "task_started") {
        const snapshots = [];
        if (current && !current.terminalType) {
          current.superseded = true;
          const snap = finalize(current);
          if (snap) snapshots.push(snap);
        }
        current = startTurn(record);
        return { sequence: current.sequence, snapshots };
      }
      if (record.payloadType === "user_message") {
        if (current && !current.terminalType) {
          // A user message whose turn id disagrees with its enclosing turn breaks correlation
          // authority: the marker would be attributed to a turn that never carried it, and that
          // turn's final answer would be served as this dispatch's reply. Fail closed.
          if (current.turnId && record.turnId && current.turnId !== record.turnId) {
            current.boundaryErrors.push(
              diagnostic("user-message-turn-id-mismatch", {
                line: record.line,
                expectedTurnId: current.turnId,
                messageTurnId: record.turnId,
              }),
            );
          }
          return { sequence: current.sequence, snapshots: [] };
        }
        const turn = startUnboundTurn(record, "orphan-user-message");
        return { sequence: turn.sequence, snapshots: [] };
      }
      if (record.payloadType === "agent_message") {
        if (current && !current.terminalType) {
          // A non-null agent-message turn id that disagrees with its enclosing turn is the same
          // fail-closed class as the user-message guard: refuse rather than certify a body whose
          // own turn attribution contradicts the turn it appears in.
          if (current.turnId && record.turnId && current.turnId !== record.turnId) {
            current.boundaryErrors.push(
              diagnostic("agent-message-turn-id-mismatch", {
                line: record.line,
                expectedTurnId: current.turnId,
                messageTurnId: record.turnId,
              }),
            );
          }
          return { sequence: current.sequence, snapshots: [] };
        }
        return { sequence: null, snapshots: [] };
      }
      if (record.payloadType !== "task_complete" && record.payloadType !== "turn_aborted") {
        return { sequence: null, snapshots: [] };
      }

      let turn;
      if (record.turnId) {
        turn = explicit.get(record.turnId);
        if (!turn && current?.turnId) {
          current.boundaryErrors.push(
            diagnostic("terminal-turn-id-mismatch", {
              line: record.line,
              expectedTurnId: current.turnId,
              terminalTurnId: record.turnId,
            }),
          );
        } else if (!turn && current) {
          current.boundaryErrors.push(
            diagnostic("terminal-turn-id-unexpected", {
              line: record.line,
              terminalTurnId: record.turnId,
            }),
          );
        }
      } else if (current?.turnId) {
        current.boundaryErrors.push(
          diagnostic("terminal-turn-id-missing", {
            line: record.line,
            expectedTurnId: current.turnId,
          }),
        );
        return { sequence: current.sequence, snapshots: [] };
      } else {
        turn = current;
      }
      if (!turn || turn.terminalType || turn.emitted) {
        return { sequence: turn && !turn.emitted ? turn.sequence : null, snapshots: [] };
      }
      turn.terminalType = record.payloadType;
      turn.terminalLine = record.line;
      if (current === turn) current = null;
      const snap = finalize(turn);
      return { sequence: turn.sequence, snapshots: snap ? [snap] : [] };
    },
    finish(parserDiagnostics = []) {
      const drift = [];
      for (const item of parserDiagnostics || []) {
        if (item && item.code === "schema-drift" && typeof item.line === "number") {
          drift.push(item.line);
        }
      }
      // Attribute schema gaps to every still-open turn's window before finalizing it. This covers
      // consumers that feed only RETAINED records plus parser diagnostics (drift records never
      // reach push there). Consumers that feed the FULL observation stream (the activity helper)
      // get push-time attribution above, which also covers turns finalized during push; the
      // dispatch adapter additionally enforces schema-gap integrity over the same parser
      // diagnostics in its lifecycle projection. All three apply the same in-window rule to the
      // same signal.
      for (const turn of openTurns) {
        for (const line of drift) {
          if (line > turn.startLine && (turn.terminalLine === null || line < turn.terminalLine)) {
            turn.schemaGap = true;
            break;
          }
        }
      }
      const snapshots = [];
      for (const turn of [...openTurns]) {
        const snap = finalize(turn);
        if (snap) snapshots.push(snap);
      }
      current = null;
      return snapshots;
    },
  };
}

function completionBodyDecision(agentMessages, lastAgentMessage, options = {}) {
  const explicitFinals = agentMessages.filter(
    (item) => item.phase === "final_answer" && item.text.length > 0,
  );
  const legacyFinals =
    options.allowLegacyPhaseLess !== false &&
    explicitFinals.length === 0 &&
    typeof lastAgentMessage === "string" &&
    lastAgentMessage.length > 0
      ? agentMessages.filter(
          (item) =>
            item.itemType === null &&
            item.phase === null &&
            item.text.length > 0 &&
            item.text === lastAgentMessage,
        )
      : [];
  const logicalFinals = [];
  const seenBodies = new Set();
  for (const item of explicitFinals.length > 0 ? explicitFinals : legacyFinals) {
    if (seenBodies.has(item.text)) continue;
    seenBodies.add(item.text);
    logicalFinals.push(item);
  }
  let selected = logicalFinals[0] || null;
  if (!selected) return { status: "missing", selected: null, count: 0, disambiguated: false };
  // The true number of distinct logical final bodies this turn carried. It is reported even when
  // the terminal copy resolves them to one, so the disambiguation is disclosed rather than erased
  // (owner ruling D-34 / OD-11, 2026-09-03; IPC-ROLLOUT-SCHEMA-AUDIT.md sections 6.5 and 8-9).
  const distinctFinalCount = logicalFinals.length;
  const hasTerminalCopy =
    typeof lastAgentMessage === "string" && lastAgentMessage.length > 0;
  let disambiguated = false;
  if (distinctFinalCount > 1) {
    if (!hasTerminalCopy) {
      return {
        status: options.requireTerminalCopy === true ? "terminal-missing" : "conflict",
        selected: null,
        count: distinctFinalCount,
        disambiguated: false,
      };
    }
    const terminalMatches = logicalFinals.filter(
      (item) => item.text === lastAgentMessage,
    );
    if (terminalMatches.length !== 1) {
      return {
        status: "mismatch",
        selected: null,
        count: distinctFinalCount,
        disambiguated: false,
      };
    }
    [selected] = terminalMatches;
    disambiguated = true;
  }
  if (
    options.requireTerminalCopy === true &&
    !hasTerminalCopy
  ) {
    return { status: "terminal-missing", selected: null, count: distinctFinalCount, disambiguated: false };
  }
  if (typeof lastAgentMessage === "string" && lastAgentMessage !== selected.text) {
    return { status: "mismatch", selected: null, count: distinctFinalCount, disambiguated: false };
  }
  return { status: "ok", selected, count: distinctFinalCount, disambiguated };
}

function sameLogicalUserDelivery(left, right) {
  if (!left || !right || left.text !== right.text) return false;
  const sharedItemId =
    typeof left.itemId === "string" &&
    left.itemId.length > 0 &&
    left.itemId === right.itemId;
  return sharedItemId;
}

function computeOccurrence(snapshot, bucket, marker) {
  const laterUsers = bucket.userMessages.filter((u) => u.line > marker.line);
  const disqualifying = laterUsers.find((item) => !sameLogicalUserDelivery(marker, item));
  const integrityWindowStart = bucket.startLine === null ? marker.line : bucket.startLine;
  const inWindowErrors = bucket.parseErrors.filter(
    (item) =>
      item.line > integrityWindowStart &&
      (snapshot.terminalLine === null || item.line < snapshot.terminalLine),
  );
  const boundaryErrors = snapshot.diagnostics.filter((d) => BOUNDARY_ERROR_CODES.has(d.code));

  const base = {
    markerLine: marker.line,
    markerByteOffset: marker.byteOffset,
    startLine: bucket.startLine,
    terminalLine: snapshot.terminalLine,
    turnId: snapshot.turnId,
    boundaryMode: snapshot.boundaryMode,
    certifiable: false,
    text: null,
    finalMessageCount: 0,
  };

  if (snapshot.superseded) {
    return {
      ...base,
      waitStatus: "superseded",
      harvestStatus: "none",
      harvestReason: "unavailable",
      diagnostics: [diagnostic("turn-superseded", { line: bucket.startLine, turnId: snapshot.turnId })],
    };
  }
  if (boundaryErrors.length > 0) {
    return { ...base, waitStatus: "unavailable", harvestStatus: "none", harvestReason: "unparseable", diagnostics: boundaryErrors };
  }
  if (inWindowErrors.length > 0) {
    return {
      ...base,
      waitStatus: "unavailable",
      harvestStatus: "none",
      harvestReason: "unparseable",
      diagnostics: inWindowErrors.map((item) => diagnostic("malformed-json", item)),
    };
  }
  if (disqualifying) {
    return {
      ...base,
      waitStatus: "unavailable",
      harvestStatus: "none",
      harvestReason: "ambiguous",
      diagnostics: [diagnostic("intervening-user-message", { line: disqualifying.line })],
    };
  }
  // One rule, one signal: a turn the boundary machine did not close is not a turn this projection
  // may certify. The checks above catch every gap they were written for, but they cannot see a gap
  // the machine attributed to an UNBOUND turn — a malformed line or an unknown-pair record arriving
  // while no turn is open opens one, and its integrity window then collapses to the marker line, so
  // the parse error that made the turn ambiguous falls outside it. Mirror the marker-proof
  // consumer's predicate instead, which already refuses on exactly this snapshot.
  if (snapshot.activity !== "closed" && snapshot.terminalType) {
    return {
      ...base,
      waitStatus: "unavailable",
      harvestStatus: "none",
      harvestReason: "unparseable",
      diagnostics: [...snapshot.diagnostics],
    };
  }
  if (!snapshot.terminalType) {
    return { ...base, waitStatus: "pending", harvestStatus: "none", harvestReason: "pending", diagnostics: [] };
  }

  const lam = bucket.terminal ? bucket.terminal.lastAgentMessage : undefined;
  const agentMessages = bucket.agentMessages.filter(
    (item) =>
      item.line > marker.line &&
      (snapshot.terminalLine === null || item.line < snapshot.terminalLine),
  );
  const assistantOutput =
    agentMessages.some((item) => typeof item.text === "string" && item.text.length > 0) ||
    (typeof lam === "string" && lam.length > 0);
  const factDiagnostics = [];
  if (!assistantOutput) {
    const turnError = snapshot.terminalType === "turn_aborted"
      ? {
          kind: "turn_aborted",
          excerpt: null,
          excerptBytes: 0,
          sourceBytes: 0,
          truncated: false,
        }
      : bucket.terminal?.turnError || null;
    if (turnError) {
      factDiagnostics.push(diagnostic("turn-error", {
        line: bucket.terminal?.line ?? snapshot.terminalLine,
        byteOffset: bucket.terminal?.byteOffset ?? null,
        turnId: snapshot.turnId,
        assistantOutput: false,
        turnError,
      }));
    }
  }
  if (
    bucket.appliedModelRecord &&
    bucket.appliedModelRecord.appliedModel?.state !== "present"
  ) {
    factDiagnostics.push(diagnostic("turn-model-state", {
      line: bucket.appliedModelRecord.line,
      byteOffset: bucket.appliedModelRecord.byteOffset,
      turnId: snapshot.turnId,
      appliedModel: {
        state: bucket.appliedModelRecord.appliedModel.state,
      },
    }));
  }
  if (snapshot.terminalType === "turn_aborted") {
    return {
      ...base,
      waitStatus: "aborted",
      harvestStatus: "none",
      harvestReason: "unavailable",
      diagnostics: factDiagnostics,
    };
  }

  // task_complete: presentation and certification share one exact logical body decision.
  const bodyDecision = completionBodyDecision(agentMessages, lam, {
    requireTerminalCopy: true,
  });
  if (bodyDecision.status === "conflict") {
    return {
      ...base,
      waitStatus: "unavailable",
      harvestStatus: "none",
      harvestReason: "unavailable",
      diagnostics: [
        ...factDiagnostics,
        diagnostic("multiple-final-message-bodies", {
          line: snapshot.terminalLine,
          turnId: snapshot.turnId,
          count: bodyDecision.count,
        }),
      ],
    };
  }
  if (bodyDecision.status === "mismatch" || bodyDecision.status === "terminal-missing") {
    return {
      ...base,
      waitStatus: "unavailable",
      harvestStatus: "none",
      harvestReason: "unavailable",
      diagnostics: [
        ...factDiagnostics,
        diagnostic("completion-message-mismatch", {
          line: snapshot.terminalLine,
          turnId: snapshot.turnId,
        }),
      ],
    };
  }
  const selected = bodyDecision.status === "ok" ? bodyDecision.selected : null;
  return {
    ...base,
    waitStatus: "complete",
    harvestStatus: selected ? "complete" : "none",
    harvestReason: selected ? null : "unavailable",
    certifiable: Boolean(selected),
    text: selected ? selected.text : null,
    finalMessageCount: bodyDecision.count,
    // Disclosure on the certifying path: when the terminal copy resolved more than one distinct
    // final body to exactly one, say so. The body is served, and the fact that a choice was made
    // is carried with it instead of being dropped (owner ruling D-34 / OD-11, 2026-09-03).
    diagnostics: [
      ...factDiagnostics,
      ...(bodyDecision.disambiguated
        ? [
            diagnostic("terminal-copy-disambiguated", {
              line: snapshot.terminalLine,
              turnId: snapshot.turnId,
              count: bodyDecision.count,
            }),
          ]
        : []),
    ],
  };
}

function projectHarvest(occurrences, parsed) {
  const duplicateCount = occurrences.length;
  const completed = occurrences
    .filter((o) => o.harvestStatus === "complete")
    .sort((left, right) => (left.terminalLine || 0) - (right.terminalLine || 0));
  if (completed.length > 0) {
    const win = completed.at(-1);
    return {
      status: "complete",
      reason: null,
      text: win.text,
      finalMessageCount: win.finalMessageCount,
      duplicateCount,
      turnId: win.turnId,
      boundaryMode: win.boundaryMode,
      diagnostics: win.diagnostics,
    };
  }
  const reasonOrder = ["unparseable", "ambiguous", "pending", "unavailable"];
  const reason = reasonOrder.find((item) => occurrences.some((o) => o.harvestReason === item));
  const matching = occurrences.find((o) => o.harvestReason === reason) || null;
  const schemaFailure = (parsed.diagnostics || []).some(
    (item) => item.code === "schema-drift" || item.code === "malformed-json",
  );
  return {
    status: "none",
    reason: reason || (parsed.ok && !schemaFailure ? "pending" : "unparseable"),
    text: null,
    finalMessageCount: 0,
    duplicateCount,
    turnId: matching?.turnId || null,
    boundaryMode: matching?.boundaryMode || null,
    diagnostics: matching?.diagnostics || parsed.diagnostics || [],
  };
}

function applySchemaIntegrity(occurrences, parserDiagnostics) {
  const ownerIntegrity = (parserDiagnostics || []).filter(
    (item) =>
      item.code === "schema-drift" &&
      (item.reason === "rollout-thread-id-invalid" ||
        item.reason === "rollout-thread-id-mismatch" ||
        item.reason === "rollout-thread-id-missing"),
  );
  if (ownerIntegrity.length > 0) {
    return occurrences.map((occ) => ({
      ...occ,
      waitStatus: "unavailable",
      harvestStatus: "none",
      harvestReason: "unparseable",
      certifiable: false,
      text: null,
      finalMessageCount: 0,
      diagnostics: ownerIntegrity,
      waitDiagnostics: ownerIntegrity,
    }));
  }
  return occurrences.map((occ) => {
    if (
      (occ.waitStatus === "complete" || occ.waitStatus === "pending" || occ.waitStatus === "aborted") &&
      occ.startLine !== null
    ) {
      const drift = (parserDiagnostics || []).filter(
        (d) =>
          d.code === "schema-drift" &&
          typeof d.line === "number" &&
          d.line > occ.startLine &&
          (occ.terminalLine === null || d.line < occ.terminalLine),
      );
      if (drift.length > 0) {
        return {
          ...occ,
          waitStatus: "unavailable",
          harvestStatus: "none",
          harvestReason: "unparseable",
          certifiable: false,
          text: null,
          finalMessageCount: 0,
          diagnostics: drift,
          waitDiagnostics: drift,
        };
      }
    }
    return occ;
  });
}

function projectLifecycle(occurrences, parserDiagnostics, sawParseError, parsed) {
  const completed = occurrences
    .filter((o) => o.waitStatus === "complete")
    .sort((left, right) => (left.terminalLine || 0) - (right.terminalLine || 0));
  if (completed.length > 0) {
    const win = completed.at(-1);
    return { status: "complete", diagnostics: win.diagnostics, certifiable: win.certifiable };
  }
  const unavailable = occurrences.find((o) => o.waitStatus === "unavailable");
  if (unavailable) {
    return { status: "unavailable", diagnostics: unavailable.waitDiagnostics || unavailable.diagnostics, certifiable: false };
  }
  const pending = occurrences.find((o) => o.waitStatus === "pending");
  if (pending) {
    return { status: "pending", diagnostics: pending.diagnostics, certifiable: false };
  }
  if (occurrences.length > 0) {
    const last = [...occurrences].sort((left, right) => left.markerLine - right.markerLine).at(-1);
    return { status: last.waitStatus, diagnostics: last.diagnostics, certifiable: last.certifiable };
  }
  const schemaFailure =
    sawParseError || (parserDiagnostics || []).some((d) => d.code === "schema-drift");
  return {
    status: schemaFailure ? "unavailable" : "pending",
    diagnostics: schemaFailure
      ? (parserDiagnostics || []).filter((d) => d.code === "schema-drift" || d.code === "malformed-json")
      : [],
    certifiable: false,
  };
}

function projectLatestOccurrence(occurrences) {
  if (occurrences.length === 0) return null;
  const latest = [...occurrences]
    .sort((left, right) => left.markerLine - right.markerLine)
    .at(-1);
  const projected = {
    status: latest.waitStatus,
    harvestStatus: latest.harvestStatus,
    reason: latest.harvestReason,
    certifiable: latest.certifiable === true,
    settled: latest.waitStatus === "complete" && latest.certifiable === true,
    markerLine: latest.markerLine,
    terminalLine: latest.terminalLine,
    turnId: latest.turnId,
  };
  // Internal page-cutoff evidence. Keep it non-enumerable so the frozen public projection remains
  // byte-compatible for JSON consumers and exact-object tests.
  Object.defineProperty(projected, "markerByteOffset", {
    value: latest.markerByteOffset,
    enumerable: false,
  });
  return projected;
}

function projectDispatchFreshness(occurrences, parserDiagnostics) {
  if (occurrences.length === 0) {
    return {
      status: "not-seen",
      settled: false,
      reason: "not-seen",
      boundaryLine: null,
      diagnostics: [],
    };
  }
  const latest = [...occurrences]
    .sort((left, right) => left.markerLine - right.markerLine)
    .at(-1);
  const boundaryLine = Number.isSafeInteger(latest.terminalLine)
    ? latest.terminalLine
    : latest.markerLine;
  if (latest.waitStatus !== "complete" || latest.certifiable !== true) {
    return {
      status: latest.waitStatus === "pending" ? "pending" : "unavailable",
      settled: false,
      reason: latest.harvestReason || latest.waitStatus || "unavailable",
      boundaryLine,
      diagnostics: latest.waitDiagnostics || latest.diagnostics || [],
    };
  }
  const opaqueSuffix = (parserDiagnostics || []).filter(
    (item) =>
      (item.code === "schema-drift" || item.code === "malformed-json") &&
      Number.isSafeInteger(item.line) &&
      item.line > boundaryLine,
  );
  if (opaqueSuffix.length > 0) {
    return {
      status: "unavailable",
      settled: false,
      reason: "post-occurrence-schema-unknown",
      boundaryLine,
      diagnostics: opaqueSuffix,
    };
  }
  return {
    status: "complete",
    settled: true,
    reason: null,
    boundaryLine,
    diagnostics: [],
  };
}

// A1 dispatch adapter: the ONLY dispatch correlation surface. It pairs each normalized record with
// the snapshots emitted by the same createTurnBoundaryAccumulator() call, owns marker selection and
// presentation / wait-body integrity, and projects BOTH the harvester public shape (top level) and
// the wait lifecycle (`.lifecycle`). It reimplements no start/terminal/id/supersession rule.
export function createDispatchCorrelator(dispatchId) {
  const basename = String(dispatchId).endsWith(".task.md")
    ? String(dispatchId)
    : `${dispatchId}.task.md`;
  const accumulator = createTurnBoundaryAccumulator();
  const buckets = new Map();
  const appliedModelsByTurn = new Map();
  const occurrences = [];
  let sawParseError = false;

  const bucketFor = (seq) => {
    let bucket = buckets.get(seq);
    if (!bucket) {
      bucket = {
        startLine: null,
        userMessages: [],
        agentMessages: [],
        parseErrors: [],
        terminal: null,
        agentKeys: new Set(),
      };
      buckets.set(seq, bucket);
    }
    return bucket;
  };

  const appendSemanticOnce = (items, keys, record) => {
    const key = JSON.stringify([
      record.payloadType,
      record.itemType,
      record.role,
      record.phase,
      record.text,
    ]);
    if (keys.has(key)) return;
    keys.add(key);
    items.push(record);
  };

  const ingest = (record, seq) => {
    if (seq === null || seq === undefined) return;
    const bucket = bucketFor(seq);
    if (record.parseError) {
      bucket.parseErrors.push(record);
      return;
    }
    if (record.envelopeType !== "event_msg") return;
    if (record.payloadType === "task_started") {
      bucket.startLine = record.line;
    } else if (record.payloadType === "user_message") {
      // Every user event remains observable: equal text can be a real later input.
      bucket.userMessages.push(record);
    } else if (record.payloadType === "agent_message") {
      appendSemanticOnce(bucket.agentMessages, bucket.agentKeys, record);
    } else if (record.payloadType === "task_complete" || record.payloadType === "turn_aborted") {
      bucket.terminal = record;
    }
  };

  const processSnapshot = (snapshot) => {
    const bucket = buckets.get(snapshot.sequence);
    buckets.delete(snapshot.sequence);
    if (!bucket) return;
    if (snapshot.turnId) {
      const contexts = appliedModelsByTurn.get(snapshot.turnId) || [];
      bucket.appliedModelRecord = contexts
        .filter((item) => snapshot.terminalLine === null || item.line < snapshot.terminalLine)
        .at(-1) || null;
      appliedModelsByTurn.delete(snapshot.turnId);
    }
    // One turn can certify at most its earliest dispatch occurrence. Later matching
    // user events remain in the bucket so they can invalidate that occurrence.
    const marker = bucket.userMessages.find((item) => exactTaskBasename(item.text, basename));
    if (marker) occurrences.push(computeOccurrence(snapshot, bucket, marker));
  };

  return {
    push(record) {
      if (record.parseError) sawParseError = true;
      if (
        record.envelopeType === "turn_context" &&
        record.turnId &&
        record.appliedModel
      ) {
        const contexts = appliedModelsByTurn.get(record.turnId) || [];
        contexts.push(record);
        appliedModelsByTurn.set(record.turnId, contexts);
      }
      const { sequence, snapshots } = accumulator.push(record);
      ingest(record, sequence);
      for (const snapshot of snapshots) processSnapshot(snapshot);
    },
    finish(parsed = { ok: true, diagnostics: [] }) {
      const parserDiagnostics = parsed?.diagnostics || [];
      const snapshots = accumulator.finish(parserDiagnostics);
      for (const snapshot of snapshots) processSnapshot(snapshot);
      if (parsed?.ok !== true) {
        const readerDiagnostics = parserDiagnostics.length > 0
          ? parserDiagnostics
          : [diagnostic(parsed?.reason || "rollout-read-failed", { path: parsed?.path || null })];
        return {
          status: "none",
          reason: "unparseable",
          text: null,
          finalMessageCount: 0,
          duplicateCount: occurrences.length,
          turnId: null,
          boundaryMode: null,
          diagnostics: readerDiagnostics,
          lifecycle: {
            status: "unavailable",
            diagnostics: readerDiagnostics,
            certifiable: false,
          },
        };
      }
      if (parsed.cursor && !isCompleteReaderCursor(parsed.cursor)) {
        const readerDiagnostics = [
          ...parserDiagnostics,
          ...(parserDiagnostics.some((item) => item.code === "rollout-read-not-at-eof")
            ? []
            : [diagnostic("rollout-read-not-at-eof", { path: parsed?.path || null })]),
        ];
        return {
          status: "none",
          reason: "pending",
          text: null,
          finalMessageCount: 0,
          duplicateCount: occurrences.length,
          turnId: null,
          boundaryMode: null,
          diagnostics: readerDiagnostics,
          lifecycle: {
            status: "pending",
            diagnostics: readerDiagnostics,
            certifiable: false,
          },
        };
      }
      const integrityChecked = applySchemaIntegrity(occurrences, parserDiagnostics);
      const harvest = projectHarvest(integrityChecked, parsed);
      const lifecycle = projectLifecycle(
        integrityChecked,
        parserDiagnostics,
        sawParseError,
        parsed,
      );
      const latestOccurrence = projectLatestOccurrence(integrityChecked);
      const freshness = projectDispatchFreshness(integrityChecked, parserDiagnostics);
      return { ...harvest, lifecycle, latestOccurrence, freshness };
    },
  };
}

export function correlateDispatch(parsed, dispatchId) {
  const correlator = createDispatchCorrelator(dispatchId);
  for (const record of parsed.records || []) correlator.push(record);
  return correlator.finish(parsed);
}

// ---------------------------------------------------------------------------
// Route (a) steer-aware delivery correlation (opt-in; codex_ipc_wait.mjs --steer-*).
//
// A `--steer-if-gpt` dispatch queues the exact marked text `[ipc-steer] <T> read "<task>" and
// proceed`, where T was the open turn at send time. The App may steer that row into T, or T may end
// first and the row then starts a turn of its own. This projection runs over the SAME shared
// boundary machine and the same retained records as createDispatchCorrelator, and adds what the
// ordinary correlator cannot tell: an original input from a queued steer, and a dispatch-bound
// reply. It reimplements no start/terminal/id/supersession rule.
//
// Delivery modes (separate from completion):
//   steered   exactly one logical user delivery of the exact marked text after the pre-enqueue byte
//             boundary, inside T and after T's original input (two records of one input, sharing
//             an item id, count once);
//   queued    that one delivery is instead the first input of a new turn that started after the
//             boundary (the ordinary queue fallback);
//   not-seen  no delivery yet (the caller may refine it to uncertain with a retained Core receipt);
//   unknown   attribution is insufficient or contradictory: T not open at the boundary (stale), the
//             text before the boundary, more than one delivery, a delivery mid-turn in another turn,
//             another occurrence of the dispatch's task file, or an owner-integrity failure.
// Not proof of delivery: enqueue acceptance, an RPC success, a vanished queue row, a stray
// occurrence of the task name, or an intermediate assistant line.
//
// Completion is reported for the delivery's own turn only: pending, aborted, superseded,
// unavailable (integrity, intervening input, ambiguous finals), or complete with the selected
// final answer after the matching input and its IPC-REPLY marker state (bound, missing, mismatch).
// ---------------------------------------------------------------------------

const STEER_OWNER_INTEGRITY_REASONS = new Set([
  "rollout-thread-id-invalid",
  "rollout-thread-id-mismatch",
  "rollout-thread-id-missing",
]);

// The reply marker of a marked dispatch, the same rule for a final answer and a reply file, on
// trimmed lines anywhere in the text: mismatch if any line is `IPC-REPLY <id>` naming another
// dispatch; otherwise bound if any line is exactly `IPC-REPLY <dispatchId>`; otherwise missing.
// The line need not be last, so a trailer the receiver must put after it (a memory-citation block,
// a thread directive) does not unbind the reply.
export function classifyReplyMarker(text, dispatchId) {
  if (typeof text !== "string") return "missing";
  const expected = `IPC-REPLY ${dispatchId}`;
  const lines = text.split(/\r?\n/u).map((line) => line.trim());
  if (lines.some((line) => {
    const named = /^IPC-REPLY\s+(\S+)$/u.exec(line);
    return named !== null && named[1] !== dispatchId;
  })) return "mismatch";
  return lines.includes(expected) ? "bound" : "missing";
}

export function correlateSteerDelivery(records, parserDiagnostics = [], request = {}) {
  const expectedTurnId = typeof request.turnId === "string" ? request.turnId : null;
  const text = typeof request.text === "string" ? request.text : null;
  const boundaryOffset = request.boundaryOffset;
  const basename = `${request.dispatchId}.task.md`;
  const result = (mode, reason, extra = {}) => ({
    mode,
    reason,
    expectedTurnId,
    deliveryTurnId: null,
    deliveryLine: null,
    deliveryByteOffset: null,
    deliveryCount: 0,
    completion: null,
    ...extra,
  });
  if (!expectedTurnId || !text || !Number.isSafeInteger(boundaryOffset) || boundaryOffset < 0) {
    return result("unknown", "boundary-invalid");
  }
  const diagnostics = parserDiagnostics || [];
  if (diagnostics.some((item) => item?.code === "schema-drift" &&
      STEER_OWNER_INTEGRITY_REASONS.has(item.reason))) {
    return result("unknown", "rollout-integrity");
  }

  const accumulator = createTurnBoundaryAccumulator();
  const buckets = new Map();
  const bucketFor = (sequence) => {
    let bucket = buckets.get(sequence);
    if (!bucket) {
      bucket = {
        sequence,
        start: null,
        users: [],
        agents: [],
        agentKeys: new Set(),
        terminal: null,
        parseErrors: [],
        snapshot: null,
      };
      buckets.set(sequence, bucket);
    }
    return bucket;
  };
  for (const record of records || []) {
    const { sequence, snapshots } = accumulator.push(record);
    if (sequence !== null && sequence !== undefined) {
      const bucket = bucketFor(sequence);
      if (record.parseError) {
        bucket.parseErrors.push(record);
      } else if (record.envelopeType === "event_msg") {
        if (record.payloadType === "task_started") {
          if (!bucket.start) bucket.start = record;
        } else if (record.payloadType === "user_message") {
          bucket.users.push(record);
        } else if (record.payloadType === "agent_message") {
          const key = JSON.stringify([record.payloadType, record.itemType, record.role, record.phase, record.text]);
          if (!bucket.agentKeys.has(key)) {
            bucket.agentKeys.add(key);
            bucket.agents.push(record);
          }
        } else if (record.payloadType === "task_complete" || record.payloadType === "turn_aborted") {
          if (!bucket.terminal) bucket.terminal = record;
        }
      }
    }
    for (const snapshot of snapshots) bucketFor(snapshot.sequence).snapshot = snapshot;
  }
  for (const snapshot of accumulator.finish(diagnostics)) bucketFor(snapshot.sequence).snapshot = snapshot;
  const ordered = [...buckets.values()].sort((left, right) => left.sequence - right.sequence);

  // The boundary itself: T must be exactly one turn that started before it and was still open at it.
  const turnBuckets = ordered.filter((bucket) => bucket.snapshot?.turnId === expectedTurnId);
  if (turnBuckets.length !== 1) return result("unknown", "boundary-turn-not-found");
  const turnBucket = turnBuckets[0];
  if (!turnBucket.start || !Number.isSafeInteger(turnBucket.start.byteOffset) ||
      turnBucket.start.byteOffset >= boundaryOffset) {
    return result("unknown", "boundary-stale");
  }
  if (turnBucket.terminal && Number.isSafeInteger(turnBucket.terminal.byteOffset) &&
      turnBucket.terminal.byteOffset < boundaryOffset) {
    return result("unknown", "boundary-stale");
  }

  const matches = [];
  for (const bucket of ordered) {
    for (const user of bucket.users) {
      if (user.text === text) {
        matches.push({ record: user, bucket });
      } else if (exactTaskBasename(user.text, basename)) {
        return result("unknown", "foreign-dispatch-occurrence", { deliveryLine: user.line });
      }
    }
  }
  if (matches.some(({ record }) => !Number.isSafeInteger(record.byteOffset) ||
      record.byteOffset < boundaryOffset)) {
    return result("unknown", "text-before-boundary");
  }
  const logical = [];
  for (const match of matches) {
    if (logical.some((item) => item.bucket === match.bucket &&
        sameLogicalUserDelivery(item.record, match.record))) {
      continue;
    }
    logical.push(match);
  }
  if (logical.length === 0) return result("not-seen", "no-delivery");
  if (logical.length > 1) {
    return result("unknown", "duplicate-delivery", {
      deliveryCount: logical.length,
      deliveryLine: logical[1].record.line,
    });
  }

  const [{ record: delivery, bucket }] = logical;
  const snapshot = bucket.snapshot;
  const located = {
    deliveryTurnId: snapshot?.turnId || null,
    deliveryLine: delivery.line,
    deliveryByteOffset: delivery.byteOffset,
    deliveryCount: 1,
  };
  let mode;
  if (bucket === turnBucket) {
    const original = bucket.users.some((user) => user.line < delivery.line && user.text !== text);
    if (!original) return result("unknown", "original-input-missing", located);
    mode = "steered";
  } else if (
    snapshot?.boundaryMode === "turn-id" &&
    typeof snapshot.turnId === "string" &&
    snapshot.turnId !== expectedTurnId &&
    bucket.start &&
    Number.isSafeInteger(bucket.start.byteOffset) &&
    bucket.start.byteOffset >= boundaryOffset &&
    bucket.users[0] === delivery
  ) {
    mode = "queued";
  } else {
    return result("unknown", "wrong-turn", located);
  }

  return result(mode, mode, { ...located, completion: steerCompletion(bucket, delivery, diagnostics, request) });
}

function steerCompletion(bucket, delivery, parserDiagnostics, request) {
  const snapshot = bucket.snapshot;
  const status = (value, reason, extra = {}) => ({
    status: value,
    reason,
    terminalLine: snapshot?.terminalLine ?? null,
    text: null,
    replyMarker: null,
    certifiable: false,
    freshness: "settled",
    ...extra,
  });
  if (!snapshot) return status("pending", "turn-open");
  if (snapshot.superseded) return status("superseded", "turn-superseded");
  if (snapshot.diagnostics.some((item) => BOUNDARY_ERROR_CODES.has(item.code))) {
    return status("unavailable", "turn-boundary-error");
  }
  const windowStart = bucket.start ? bucket.start.line : delivery.line;
  const inWindow = (line) => Number.isSafeInteger(line) && line > windowStart &&
    (snapshot.terminalLine === null || line < snapshot.terminalLine);
  if (bucket.parseErrors.some((item) => inWindow(item.line)) ||
      (parserDiagnostics || []).some((item) =>
        (item?.code === "schema-drift" || item?.code === "malformed-json") && inWindow(item.line))) {
    return status("unavailable", "turn-schema-gap");
  }
  const intervening = bucket.users.find((user) => user.line > delivery.line &&
    !sameLogicalUserDelivery(delivery, user));
  if (intervening) return status("unavailable", "intervening-user-message");
  if (snapshot.activity !== "closed" && snapshot.terminalType) return status("unavailable", "turn-ambiguous");
  if (!snapshot.terminalType) return status("pending", "turn-open");
  if (snapshot.terminalType === "turn_aborted") return status("aborted", "turn-aborted");

  const agentMessages = bucket.agents.filter((item) => item.line > delivery.line &&
    (snapshot.terminalLine === null || item.line < snapshot.terminalLine));
  const decision = completionBodyDecision(agentMessages, bucket.terminal?.lastAgentMessage, {
    requireTerminalCopy: true,
  });
  // An opaque record after the terminal leaves the latest state unknown, as in the ordinary path.
  const opaqueSuffix = (parserDiagnostics || []).some((item) =>
    (item?.code === "schema-drift" || item?.code === "malformed-json") &&
    Number.isSafeInteger(item.line) && item.line > snapshot.terminalLine);
  const freshness = opaqueSuffix ? "post-occurrence-schema-unknown" : "settled";
  if (decision.status !== "ok") {
    return status("complete", decision.status === "missing" ? "final-missing" : "final-ambiguous", {
      freshness,
    });
  }
  return status("complete", "turn-complete", {
    text: decision.selected.text,
    replyMarker: classifyReplyMarker(decision.selected.text, request.dispatchId),
    certifiable: true,
    freshness,
  });
}

// A4 thread-activity projection (pure). Consumed in Phase 3; built here so both adapters remain
// thin projections over the one boundary machine. Returns ONLY turnActivity.
export function summarizeThreadActivity(boundarySnapshot, rolloutStatus) {
  return {
    turnActivity:
      rolloutStatus === "found" && boundarySnapshot ? boundarySnapshot.activity : "ambiguous",
  };
}

export function readRolloutActivity(filePath, options = {}) {
  const accumulator = createTurnBoundaryAccumulator();
  let boundarySnapshot = null;
  const retainLatest = (snapshots) => {
    for (const snapshot of snapshots || []) {
      if (boundarySnapshot === null || snapshot.sequence > boundarySnapshot.sequence) {
        boundarySnapshot = snapshot;
      }
    }
  };
  const parsed = readRolloutFile(filePath, {
    ...options,
    retainRecords: false,
    onObservedRecord: (item) => retainLatest(accumulator.push(item).snapshots),
  });
  retainLatest(accumulator.finish(parsed.diagnostics || []));
  const certified =
    parsed.ok &&
    parsed.integrityValidated &&
    !parsed.partialTail &&
    isCompleteReaderCursor(parsed.cursor);
  return {
    parsed,
    boundarySnapshot: certified ? boundarySnapshot : null,
    turnActivity: summarizeThreadActivity(
      certified ? boundarySnapshot : null,
      certified ? "found" : "unavailable",
    ).turnActivity,
  };
}

function readFirstRecord(filePath, maxRecordBytes = DEFAULT_MAX_RECORD_BYTES) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, "r");
    const chunks = [];
    let bytes = 0;
    let position = 0;
    let terminated = false;
    const chunk = Buffer.allocUnsafe(4096);
    while (bytes <= maxRecordBytes) {
      const bytesRead = fs.readSync(descriptor, chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      const current = chunk.subarray(0, bytesRead);
      const newline = current.indexOf(10);
      if (newline === -1) {
        chunks.push(Buffer.from(current));
        bytes += current.length;
        position += current.length;
        continue;
      }
      chunks.push(Buffer.from(current.subarray(0, newline)));
      bytes += newline;
      terminated = true;
      break;
    }
    if (bytes > maxRecordBytes) {
      return { ok: false, reason: "record-too-large" };
    }
    return parseFirstRecord(Buffer.concat(chunks), terminated);
  } catch (error) {
    return { ok: false, reason: "unreadable", error };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function parseFirstRecord(bytes, terminated) {
  let first = bytes;
  if (first.at(-1) === 13) first = first.subarray(0, first.length - 1);
  if (first.length >= 3 && first[0] === 0xef && first[1] === 0xbb && first[2] === 0xbf) {
    first = first.subarray(3);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(first);
  return { ok: true, value: JSON.parse(text), terminated };
}

// First record of a zstd archive, from a compressed prefix (a frame prefix decodes to a page
// prefix). Runtimes without zlib zstd (Node before 22.15/23.8) cannot read it and fail closed.
function readArchiveFirstRecord(filePath, maxRecordBytes = DEFAULT_MAX_RECORD_BYTES) {
  if (typeof zlib.zstdDecompressSync !== "function") {
    return { ok: false, reason: "archive-unsupported" };
  }
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, "r");
    const size = fs.fstatSync(descriptor).size;
    // Decodes the first `length` compressed bytes; null when the output would pass the cap. The
    // cap keeps one zstd block of slack above maxRecordBytes: one more input byte completes at
    // most one block, so the bisection below always ends on a prefix that either shows the
    // newline or proves the record too large.
    const decode = (length) => {
      const input = Buffer.allocUnsafe(length);
      const bytesRead = fs.readSync(descriptor, input, 0, length, 0);
      try {
        return zlib.zstdDecompressSync(input.subarray(0, bytesRead), {
          maxOutputLength: maxRecordBytes + ZSTD_BLOCK_MAX_BYTES + 1,
        });
      } catch (error) {
        if (error?.code === "ERR_BUFFER_TOO_LARGE") return null;
        // A runtime that rejects a truncated frame gets a longer prefix; the whole file is final.
        if (length >= size) throw error;
        return Buffer.alloc(0);
      }
    };
    // The first record, a final refusal, or null while this prefix shows no newline yet.
    const firstRecord = (output, whole) => {
      const newline = output.indexOf(10);
      if (newline === -1 ? output.length > maxRecordBytes : newline > maxRecordBytes) {
        return { ok: false, reason: "record-too-large" };
      }
      if (newline !== -1) return parseFirstRecord(output.subarray(0, newline), true);
      return whole ? parseFirstRecord(output, false) : null;
    };
    let low = 0;
    for (let length = Math.min(ARCHIVE_PREFIX_BYTES, size); ; length = Math.min(length * 4, size)) {
      const output = decode(length);
      if (output !== null) {
        const result = firstRecord(output, length >= size);
        if (result) return result;
        low = length;
        continue;
      }
      // A highly compressible tail passed the cap before the newline was seen. Bisect between
      // the longest prefix that showed no newline and this one.
      let high = length;
      while (high - low > 1) {
        const middle = low + Math.floor((high - low) / 2);
        const probe = decode(middle);
        if (probe === null) {
          high = middle;
        } else {
          const result = firstRecord(probe, false);
          if (result) return result;
          low = middle;
        }
      }
      return { ok: false, reason: "record-too-large" };
    }
  } catch (error) {
    return { ok: false, reason: "unreadable", error };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export function parseRolloutBasename(filePath) {
  const match = path.basename(filePath).match(ROLLOUT_BASENAME_RE);
  if (!match) return null;
  const rootThreadId = match[1].toLowerCase();
  const pageId = match[2]?.toLowerCase() || null;
  return {
    rootThreadId,
    pageId,
    paginated: pageId !== null,
  };
}

export function parseRolloutArchiveBasename(filePath) {
  const name = path.basename(filePath);
  if (!ARCHIVE_SUFFIX_RE.test(name)) return null;
  const page = parseRolloutBasename(name.slice(0, -".zst".length));
  return page ? { ...page, archived: true } : null;
}

function validateCandidate(filePath, threadId, { archived = false } = {}) {
  try {
    const stat = fs.statSync(filePath);
    const exactStat = fs.statSync(filePath, { bigint: true });
    if (!stat.isFile()) {
      return { ok: false, reason: "unreadable", path: filePath };
    }
    const filename = archived ? parseRolloutArchiveBasename(filePath) : parseRolloutBasename(filePath);
    const first = archived ? readArchiveFirstRecord(filePath) : readFirstRecord(filePath);
    const payload =
      first.ok &&
      first.value?.type === "session_meta" &&
      first.value.payload &&
      typeof first.value.payload === "object" &&
      !Array.isArray(first.value.payload)
        ? first.value.payload
        : null;
    const ownerId =
      typeof payload?.id === "string" ? normalizedUuid(payload.id) : null;
    const sessionId =
      typeof payload?.session_id === "string" ? normalizedUuid(payload.session_id) : null;
    const historyBaseThreadId = normalizedUuid(payload?.history_base?.thread_id);
    const historyBaseEndByteOffset = payload?.history_base?.end_byte_offset;
    const paginationValid =
      filename?.paginated !== true ||
      (sessionId === threadId &&
        payload?.history_mode === "paginated" &&
        historyBaseThreadId !== null);
    if (
      !first.ok ||
      filename?.rootThreadId !== threadId ||
      ownerId !== threadId ||
      !paginationValid
    ) {
      return {
        ok: false,
        reason: "identity-mismatch",
        path: filePath,
        filenameId: filename?.rootThreadId || null,
        pageId: filename?.pageId || null,
        ownerId,
        sessionId,
        historyMode: payload?.history_mode || null,
        historyBaseThreadId,
        historyBaseEndByteOffset,
        firstRecordTerminated: first.terminated === true,
      };
    }
    const identity = fileIdentity(filePath, stat, exactStat);
    return {
      ok: true,
      path: filePath,
      canonicalPath: identity.canonicalPath,
      identityKey: identity.key,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ownerId,
      pageId: filename.pageId,
      paginated: filename.paginated,
      historyBaseThreadId,
      historyBaseEndByteOffset,
      firstRecordTerminated: first.terminated === true,
    };
  } catch (error) {
    return { ok: false, reason: "unreadable", path: filePath, message: error.message };
  }
}

function findUuidCandidates(root, threadId, options = {}) {
  const matches = [];
  const archives = [];
  const diagnostics = [];
  const stack = [root];
  while (stack.length > 0) {
    if (options.now() >= options.deadlineAt) {
      diagnostics.push(diagnostic("deadline-exceeded", { path: root }));
      return { matches, diagnostics, deadlineExceeded: true };
    }
    const directory = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch (error) {
      diagnostics.push(diagnostic("directory-unreadable", { path: directory, message: error.message }));
      continue;
    }
    for (const entry of entries) {
      if (options.now() >= options.deadlineAt) {
        diagnostics.push(diagnostic("deadline-exceeded", { path: directory }));
        return { matches, diagnostics, deadlineExceeded: true };
      }
      const candidate = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        // Excluded subtrees cannot prove absence of a successor. Regular file links still
        // pass through the normal candidate-name, owner, physical-identity and page checks.
        try {
          const targetStat = fs.statSync(candidate);
          if (!targetStat.isFile()) {
            diagnostics.push(diagnostic(
              targetStat.isDirectory() ? "directory-link-excluded" : "link-target-unresolved",
              { path: candidate },
            ));
            continue;
          }
        } catch (error) {
          diagnostics.push(diagnostic("link-target-unresolved", { path: candidate, message: error.message }));
          continue;
        }
      }
      if (
        entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        options.recursive !== false
      ) {
        stack.push(candidate);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const filename = parseRolloutBasename(entry.name) || parseRolloutArchiveBasename(entry.name);
        if (filename?.rootThreadId === threadId) {
          (filename.archived ? archives : matches).push(candidate);
        } else if (
          entry.name.toLowerCase().startsWith("rollout-") &&
          entry.name.toLowerCase().includes(threadId) &&
          !(filename?.paginated && filename.pageId === threadId)
        ) {
          diagnostics.push(diagnostic("rollout-name-unrecognized", { path: candidate }));
        }
      }
    }
  }
  return { matches, archives, diagnostics, deadlineExceeded: false };
}

export function locateRollout(options) {
  const threadId = String(options?.threadId || "").toLowerCase();
  const now = options?.now || Date.now;
  const deadlineAt = options?.deadlineAt ?? Number.POSITIVE_INFINITY;
  if (!UUID_RE.test(threadId)) {
    return {
      status: "unavailable",
      reason: "invalid-thread",
      candidates: [],
      diagnostics: [diagnostic("invalid-thread", { threadId })],
    };
  }

  if (options?.rolloutPath) {
    if (now() >= deadlineAt) {
      return {
        status: "unavailable",
        reason: "deadline-exceeded",
        authority: "explicit",
        candidates: [],
        diagnostics: [diagnostic("deadline-exceeded", { path: options.rolloutPath })],
      };
    }
    const candidate = validateCandidate(options.rolloutPath, threadId);
    if (!candidate.ok) {
      return {
        status: "unavailable",
        reason: candidate.reason,
        authority: "explicit",
        candidates: [],
        diagnostics: [diagnostic(candidate.reason, candidate)],
      };
    }
    return {
      status: "found",
      authority: "explicit",
      path: candidate.path,
      candidates: [candidate],
      aliasCount: 1,
      diagnostics: [],
    };
  }

  const sessionsRoot = options?.sessionsRoot || path.join(os.homedir(), ".codex", "sessions");
  if (!fs.existsSync(sessionsRoot)) {
    return {
      status: "unavailable",
      reason: "no-candidate",
      authority: "sessions-root",
      candidates: [],
      diagnostics: [diagnostic("sessions-root-missing", { path: sessionsRoot })],
    };
  }
  const discovered = findUuidCandidates(sessionsRoot, threadId, { now, deadlineAt });
  if (discovered.deadlineExceeded) {
    return {
      status: "unavailable",
      reason: "deadline-exceeded",
      authority: "sessions-root",
      candidates: [],
      diagnostics: discovered.diagnostics,
    };
  }
  const checked = [];
  for (const item of discovered.matches) {
    if (now() >= deadlineAt) {
      return {
        status: "unavailable",
        reason: "deadline-exceeded",
        authority: "sessions-root",
        candidates: [],
        diagnostics: [...discovered.diagnostics, diagnostic("deadline-exceeded", { path: item })],
      };
    }
    checked.push(validateCandidate(item, threadId));
  }
  const valid = checked.filter((item) => item.ok);
  const invalid = checked.filter((item) => !item.ok);
  const byIdentity = new Map();
  for (const candidate of valid) {
    const existing = byIdentity.get(candidate.identityKey);
    if (existing) {
      existing.aliases.push(candidate.path);
    } else {
      byIdentity.set(candidate.identityKey, { ...candidate, aliases: [candidate.path] });
    }
  }
  const candidates = [...byIdentity.values()].sort((a, b) => a.path.localeCompare(b.path));
  const diagnostics = [
    ...discovered.diagnostics,
    ...invalid.map((item) => diagnostic(item.reason, item)),
  ];
  if (candidates.length === 0) {
    return {
      status: "unavailable",
      reason: invalid[0]?.reason || "no-candidate",
      authority: "sessions-root",
      candidates,
      aliasCount: valid.length,
      diagnostics,
    };
  }
  if (invalid.length > 0 || discovered.diagnostics.length > 0) {
    return {
      status: "ambiguous",
      reason: "candidate-set-unresolved",
      authority: "sessions-root",
      candidates,
      aliasCount: valid.length,
      diagnostics: [
        ...diagnostics,
        diagnostic("candidate-set-unresolved", {
          validPaths: candidates.map((item) => item.path),
          rejectedPaths: invalid.map((item) => item.path),
        }),
      ],
    };
  }
  if (candidates.length > 1) {
    return {
      status: "ambiguous",
      reason: "multiple-candidates",
      authority: "sessions-root",
      candidates,
      aliasCount: valid.length,
      diagnostics: [
        ...diagnostics,
        diagnostic("multiple-candidates", { paths: candidates.map((item) => item.path) }),
      ],
    };
  }
  return {
    status: "found",
    authority: "sessions-root",
    path: candidates[0].path,
    candidates,
    aliasCount: valid.length,
    diagnostics,
  };
}

function pathIsWithin(filePath, rootPath) {
  const relative = path.relative(canonicalPath(rootPath), canonicalPath(filePath));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function cutoffIsRecordBoundary(filePath, cutoff) {
  if (cutoff === 0) return true;
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, "r");
    const byte = Buffer.allocUnsafe(1);
    return fs.readSync(descriptor, byte, 0, 1, cutoff - 1) === 1 && byte[0] === 0x0a;
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function pageAssessment(status, code = null, details = {}) {
  return {
    status,
    diagnostics: code ? [diagnostic(code, details)] : [],
  };
}

// A page successor is a veto, never an implicit source switch. SQLite designates the current page;
// this SQLite-free check can only prove that the bound page lost authority (or that lineage is too
// incomplete to certify). Records and cursors are therefore never carried onto another file.
export function assessRolloutPageSupersession(options = {}) {
  const threadId = String(options.threadId || "").toLowerCase();
  const rolloutPath = options.rolloutPath;
  const now = options.now || Date.now;
  const deadlineAt = options.deadlineAt ?? Number.POSITIVE_INFINITY;
  const unproven = (reason, details = {}) => pageAssessment(
    "unproven",
    "page-supersession-unproven",
    { reason, ...details },
  );

  if (!UUID_RE.test(threadId) || typeof rolloutPath !== "string" || rolloutPath.length === 0) {
    return unproven("bound-page-missing");
  }
  if (now() >= deadlineAt) return unproven("deadline-exceeded");

  const bound = validateCandidate(rolloutPath, threadId);
  if (!bound.ok || bound.firstRecordTerminated !== true) {
    return unproven("bound-page-invalid");
  }
  if (options.expectedIdentityKey && bound.identityKey !== options.expectedIdentityKey) {
    return unproven("bound-page-identity-changed");
  }
  // A live page is append-only: at the same identity, growth past the caller's snapshot whose end
  // is still a record boundary makes that snapshot stale, not the page's authority lost. The
  // successor scan below still runs, so a successor vetoes exactly as before; a clean scan reports
  // "stale" instead of "current", and no caller certifies on a stale snapshot. A shrink or a
  // non-boundary end stays unproven, and the reader's content anchor rechecks the prefix on the
  // caller's next read.
  let grewSinceSnapshot = false;
  if (Number.isSafeInteger(options.expectedSize) && bound.size !== options.expectedSize) {
    if (
      options.expectedSize < 0 ||
      bound.size < options.expectedSize ||
      !cutoffIsRecordBoundary(rolloutPath, options.expectedSize)
    ) {
      return unproven("bound-page-size-changed");
    }
    grewSinceSnapshot = true;
  }
  const boundPageId = bound.pageId || bound.ownerId;
  if (!UUID_RE.test(boundPageId || "")) return unproven("bound-page-id-invalid");

  const configuredRoot = options.sessionsRoot || path.join(os.homedir(), ".codex", "sessions");
  // A directory-local search cannot prove absence of a successor on another date. Require the
  // known discovery scope to contain the physical bound page before certifying its authority.
  try {
    if (typeof configuredRoot !== "string" || !fs.statSync(configuredRoot).isDirectory()) {
      return unproven("discovery-root-unavailable");
    }
    const physicalRoot = fs.realpathSync.native(configuredRoot);
    if (!pathIsWithin(bound.canonicalPath, physicalRoot)) {
      return unproven("discovery-root-mismatch");
    }
  } catch {
    return unproven("discovery-root-unavailable");
  }

  const discovered = findUuidCandidates(configuredRoot, threadId, { now, deadlineAt });
  if (discovered.deadlineExceeded) return unproven("deadline-exceeded");
  if (discovered.diagnostics.length > 0) {
    return unproven("candidate-set-unresolved", { issueCount: discovered.diagnostics.length });
  }

  const successors = [];
  const seenIdentities = new Set([bound.identityKey]);
  const sortedPaths = (paths) => [...paths].sort((left, right) => left.localeCompare(right));
  const pages = [
    ...sortedPaths(discovered.matches).map((candidatePath) => ({ candidatePath, archived: false })),
    ...sortedPaths(discovered.archives).map((candidatePath) => ({ candidatePath, archived: true })),
  ];
  for (const { candidatePath, archived } of pages) {
    if (now() >= deadlineAt) return unproven("deadline-exceeded");
    // Discovery includes the bound page itself. It was just revalidated above, so skip its
    // ordinary spelling (and any canonical alias) before opening candidates. This preserves the
    // post-read authority check without paying for a redundant fourth open on single-shot waits.
    if (canonicalPath(candidatePath) === bound.canonicalPath) continue;
    // Only the paginated filename grammar can carry a direct history_base successor claim.
    // Legacy siblings may be retained predecessors or unrelated fixtures; they cannot supersede
    // the bound page, so do not open or reclassify them during this narrow veto. The same holds
    // for archived (zstd) legacy siblings; an archived paginated page is read like any other.
    const name = archived ? parseRolloutArchiveBasename(candidatePath) : parseRolloutBasename(candidatePath);
    if (name?.paginated !== true) continue;
    const candidate = validateCandidate(candidatePath, threadId, { archived });
    if (!candidate.ok) {
      if (!archived) return unproven("candidate-invalid");
      return unproven(typeof zlib.zstdDecompressSync === "function" ? "archive-invalid" : "archive-unsupported");
    }
    if (seenIdentities.has(candidate.identityKey)) continue;
    seenIdentities.add(candidate.identityKey);
    if (candidate.firstRecordTerminated !== true) {
      return unproven("candidate-header-incomplete");
    }
    if (candidate.pageId === boundPageId) return unproven("page-self-link");
    if (candidate.historyBaseThreadId !== boundPageId) continue;

    const cutoff = candidate.historyBaseEndByteOffset;
    if (
      !Number.isSafeInteger(cutoff) ||
      cutoff < 0 ||
      cutoff > bound.size ||
      !cutoffIsRecordBoundary(rolloutPath, cutoff)
    ) {
      return unproven("history-cutoff-invalid", {
        successorPageId: candidate.pageId,
        endByteOffset: Number.isSafeInteger(cutoff) ? cutoff : null,
      });
    }
    successors.push({ candidate, cutoff });
  }

  if (successors.length === 0) {
    if (!grewSinceSnapshot) return pageAssessment("current");
    return pageAssessment("stale", "page-snapshot-stale", {
      reason: "bound-page-grew",
      expectedSize: options.expectedSize,
      size: bound.size,
    });
  }
  if (successors.length !== 1) {
    return unproven("successor-ambiguous", { successorCount: successors.length });
  }

  const [{ candidate: successor, cutoff }] = successors;
  const marker = options.dispatchMarkerByteOffset;
  if (marker !== null && marker !== undefined && !Number.isSafeInteger(marker)) {
    return unproven("dispatch-marker-offset-invalid");
  }
  if (Number.isSafeInteger(marker) && marker >= cutoff) {
    return pageAssessment("abandoned", "dispatch-history-abandoned", {
      boundPageId,
      successorPageId: successor.pageId,
      dispatchMarkerByteOffset: marker,
      endByteOffset: cutoff,
    });
  }
  return pageAssessment("superseded", "rollout-page-superseded", {
    boundPageId,
    successorPageId: successor.pageId,
    endByteOffset: cutoff,
  });
}

// A4 marker-proof consumer: a NAMED consumer over the ONE shared createTurnBoundaryAccumulator (no
// third boundary machine). Completion is turn-scoped / turnId-bound: a task_complete certifies the
// agent marker only when it CLOSES the SAME turn that carried that marker. This replaces the old
// pure line-order `lastTaskCompleteLine > lastAgentMarkerLine` relation, whose cross-turn blind spot
// returned a false-positive proof (agent marker in turn 1, task_complete in turn 2 → wrongly ok).
function createMarkerProofConsumer(marker, options = {}) {
  const accumulator = createTurnBoundaryAccumulator();
  const strict = typeof options.expectedTurnId === "string";
  const expectedTurnId = strict ? normalizedTurnId(options.expectedTurnId) : null;
  const buckets = new Map();
  let looseAgentMessages = [];
  let candidate = null;
  const integrityDiagnostics = [];
  const state = {
    exists: false,
    lineCount: 0,
    parseErrorCount: 0,
    lastUserMarkerLine: null,
    lastAgentMarkerLine: null,
    lastTaskCompleteLine: null,
    partialTail: false,
    error: null,
  };

  const bucketFor = (sequence) => {
    let bucket = buckets.get(sequence);
    if (!bucket) {
      bucket = { startLine: null, userMessages: [], agentMessages: [], terminal: null };
      buckets.set(sequence, bucket);
    }
    return bucket;
  };

  const appendAgentOnce = (items, item) => {
    if (items.some((current) => current.phase === item.phase && current.text === item.text)) return;
    items.push(item);
  };

  const ingest = (item, sequence) => {
    if (sequence === null || sequence === undefined || item.parseError) return;
    if (item.envelopeType !== "event_msg") return;
    const bucket = bucketFor(sequence);
    if (item.payloadType === "task_started") {
      bucket.startLine = item.line;
    } else if (item.payloadType === "user_message") {
      bucket.userMessages.push(item);
    } else if (item.payloadType === "agent_message") {
      appendAgentOnce(bucket.agentMessages, item);
    } else if (item.payloadType === "task_complete" || item.payloadType === "turn_aborted") {
      bucket.terminal = item;
    }
  };

  const processSnapshot = (snapshot) => {
    const bucket = buckets.get(snapshot.sequence);
    buckets.delete(snapshot.sequence);
    if (!bucket || snapshot.activity !== "closed" || snapshot.terminalType !== "task_complete") {
      return;
    }
    if (strict && (snapshot.boundaryMode !== "turn-id" || snapshot.turnId !== expectedTurnId)) {
      return;
    }
    const body = completionBodyDecision(
      bucket.agentMessages,
      bucket.terminal?.lastAgentMessage,
      { allowLegacyPhaseLess: false, requireTerminalCopy: true },
    );
    if (body.status !== "ok" || !body.selected.text.includes(marker)) return;
    const userMarker = bucket.userMessages.find(
      (item) => item.text.includes(marker) && item.line < body.selected.line,
    );
    const interveningUser = userMarker
      ? bucket.userMessages.find(
          (item) =>
            item.line > userMarker.line &&
            item.line < snapshot.terminalLine &&
            !sameLogicalUserDelivery(userMarker, item),
        )
      : null;
    if (strict && (!userMarker || interveningUser)) return;
    if (body.selected.line >= snapshot.terminalLine) return;
    candidate = {
      startLine: bucket.startLine,
      agentLine: body.selected.line,
      terminalLine: snapshot.terminalLine,
      turnId: snapshot.turnId,
    };
  };

  return {
    push(item) {
      if (item.parseError) {
        const { snapshots } = accumulator.push(item);
        for (const snapshot of snapshots) processSnapshot(snapshot);
        return;
      }
      const hasMarker = typeof item.text === "string" && item.text.includes(marker);
      if (
        hasMarker &&
        item.envelopeType === "event_msg" &&
        item.payloadType === "user_message"
      ) {
        state.lastUserMarkerLine = item.line;
      }
      const isAgentMarker =
        hasMarker &&
        !item.interAgent &&
        item.envelopeType === "event_msg" &&
        item.payloadType === "agent_message" &&
        item.phase === "final_answer";
      const isTaskComplete =
        item.envelopeType === "event_msg" && item.payloadType === "task_complete";
      if (item.envelopeType === "event_msg" && item.payloadType === "task_started") {
        looseAgentMessages = [];
      }
      const { sequence, snapshots } = accumulator.push(item);
      ingest(item, sequence);
      if (isAgentMarker) {
        state.lastAgentMarkerLine = item.line;
      }
      if (!strict && sequence === null && item.envelopeType === "event_msg" && item.payloadType === "agent_message") {
        appendAgentOnce(looseAgentMessages, item);
      }
      if (isTaskComplete) {
        state.lastTaskCompleteLine = item.line;
        if (!strict && (sequence === null || sequence === undefined)) {
          const body = completionBodyDecision(looseAgentMessages, item.lastAgentMessage, {
            allowLegacyPhaseLess: false,
            requireTerminalCopy: true,
          });
          if (body.status === "ok" && body.selected.text.includes(marker)) {
            candidate = {
              startLine: null,
              agentLine: body.selected.line,
              terminalLine: item.line,
              turnId: null,
            };
          }
        }
      }
      for (const snapshot of snapshots) processSnapshot(snapshot);
    },
    finish(parsed) {
      const snapshots = accumulator.finish(parsed?.diagnostics || []);
      for (const snapshot of snapshots) processSnapshot(snapshot);
    },
    observe(parsed) {
      if (parsed) {
        state.exists ||= parsed.reason !== "missing";
        state.lineCount = Math.max(
          state.lineCount,
          parsed.cursor?.lineNumber || parsed.records?.at(-1)?.line || 0,
        );
        state.parseErrorCount += parsed.parseErrorCount || 0;
        state.partialTail = parsed.partialTail || false;
        state.error = parsed.ok ? null : parsed.reason;
        for (const item of parsed.diagnostics || []) {
          if (
            (item.code === "schema-drift" || item.code === "malformed-json") &&
            typeof item.line === "number"
          ) {
            integrityDiagnostics.push(item);
          }
        }
      }
      const integrityViolation = Boolean(
        candidate &&
          integrityDiagnostics.some(
            (item) =>
              (candidate.startLine === null || item.line > candidate.startLine) &&
              item.line < candidate.terminalLine,
          ),
      );
      return {
        ...state,
        agentMarkerSeen: state.lastAgentMarkerLine !== null,
        taskCompleteAfterAgentMarker: Boolean(
          candidate && !integrityViolation && state.error === null,
        ),
        expectedTurnId,
        proofTurnId: candidate?.turnId || null,
      };
    },
  };
}

export function inspectRolloutMarker(rolloutPath, marker) {
  const consumer = createMarkerProofConsumer(marker);
  const parsed = readRolloutFile(rolloutPath);
  for (const item of parsed.records || []) consumer.push(item);
  consumer.finish(parsed);
  const observed = consumer.observe(parsed);
  if (parsed.ok && !isCompleteReaderCursor(parsed.cursor)) {
    return {
      ...observed,
      error: "rollout-read-not-at-eof",
      taskCompleteAfterAgentMarker: false,
    };
  }
  return observed;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isCompleteReaderCursor(cursor) {
  return Boolean(
    cursor &&
      typeof cursor.identityKey === "string" &&
      cursor.identityKey.length > 0 &&
      typeof cursor.canonicalPath === "string" &&
      cursor.canonicalPath.length > 0 &&
      Number.isSafeInteger(cursor.offset) &&
      cursor.offset > 0 &&
      Number.isSafeInteger(cursor.size) &&
      cursor.size === cursor.offset &&
      Number.isSafeInteger(cursor.lineNumber) &&
      cursor.lineNumber > 0 &&
      cursor.partialBase64 === "" &&
      Number.isSafeInteger(cursor.partialStart) &&
      cursor.partialStart === cursor.offset &&
      cursor.firstRecordSeen === true &&
      Number.isSafeInteger(cursor.firstRecordAnchorEndOffset) &&
      cursor.firstRecordAnchorEndOffset > 0 &&
      cursor.firstRecordAnchorEndOffset <= cursor.offset &&
      typeof cursor.firstRecordAnchorSha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(cursor.firstRecordAnchorSha256) &&
      UUID_RE.test(cursor.rolloutThreadId || "") &&
      Number.isSafeInteger(cursor.prefixEndOffset) &&
      cursor.prefixEndOffset === cursor.offset &&
      typeof cursor.prefixSha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(cursor.prefixSha256) &&
      forkHistoryStateValid(cursor.forkHistoryScope, true) &&
      Number.isSafeInteger(cursor.anchorEndOffset) &&
      cursor.anchorEndOffset === cursor.size &&
      typeof cursor.anchorSha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(cursor.anchorSha256)
  );
}

// Polling callers may use this metadata-only check to avoid re-hashing an unchanged rollout.
// It never certifies content: any growth, path rebinding, physical replacement, invalid cursor,
// or stat failure requires the caller to run the full reader and accept its fail-closed result.
export function inspectRolloutNoGrowth(filePath, cursor) {
  if (!isCompleteReaderCursor(cursor)) {
    return { unchanged: false, reason: "invalid-cursor" };
  }
  try {
    const stat = fs.statSync(filePath);
    const exactStat = fs.statSync(filePath, { bigint: true });
    if (!stat.isFile()) return { unchanged: false, reason: "not-regular-file" };
    const identity = fileIdentity(filePath, stat, exactStat);
    const unchanged =
      identity.canonicalPath === cursor.canonicalPath &&
      identity.key === cursor.identityKey &&
      identity.size === cursor.size;
    return {
      unchanged,
      reason: unchanged ? "unchanged" : "changed",
      canonicalPath: identity.canonicalPath,
      identityKey: identity.key,
      size: identity.size,
    };
  } catch (error) {
    return {
      unchanged: false,
      reason: error?.code === "ENOENT" ? "missing" : "unreadable",
    };
  }
}

export async function pollRolloutForMarker(
  rolloutPath,
  marker,
  pollMs,
  pollAttempts,
  injected = {},
) {
  const now = injected.now || Date.now;
  const sleep = injected.sleep || defaultSleep;
  const readRollout = injected.readRolloutFile || readRolloutFile;
  const inspectNoGrowth = injected.inspectRolloutNoGrowth || inspectRolloutNoGrowth;
  const startedAtMs = now();
  const startedAt = new Date(startedAtMs).toISOString();
  const attempts = Number.isSafeInteger(pollAttempts) && pollAttempts > 0 ? pollAttempts : 1;
  const interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 1;
  const deadlineAt = startedAtMs + interval * attempts;
  const strictRequested =
    Object.hasOwn(injected, "cursor") ||
    Object.hasOwn(injected, "expectedTurnId") ||
    Object.hasOwn(injected, "expectedThreadId");
  const expectedTurnId =
    typeof injected.expectedTurnId === "string"
      ? normalizedTurnId(injected.expectedTurnId)
      : null;
  const expectedThreadId =
    typeof injected.expectedThreadId === "string" ? injected.expectedThreadId : null;
  const initialCursor = injected.cursor || null;
  const strictErrors = [];
  if (strictRequested) {
    if (!UUID_RE.test(expectedTurnId || "")) strictErrors.push("invalid-expected-turn-id");
    if (!isCompleteReaderCursor(initialCursor)) strictErrors.push("invalid-initial-cursor");
    if (!UUID_RE.test(expectedThreadId || "")) {
      strictErrors.push("invalid-expected-thread-id");
    }
    if (
      expectedThreadId &&
      (!UUID_RE.test(initialCursor?.rolloutThreadId || "") ||
        initialCursor.rolloutThreadId.toLowerCase() !== expectedThreadId.toLowerCase())
    ) {
      strictErrors.push("cursor-thread-id-mismatch");
    }
  }
  if (!rolloutPath || !marker || strictErrors.length > 0) {
    return {
      ok: false,
      startedAt,
      finishedAt: new Date(now()).toISOString(),
      attempts: 0,
      rolloutPath,
      markerSha256: sha256(marker || ""),
      lastObservation: null,
      diagnostics: strictErrors,
      warnings: ["Marker proof prerequisites were not satisfied; rollout polling was not attempted."],
    };
  }
  let cursor = strictRequested ? initialCursor : null;
  const consumer = createMarkerProofConsumer(marker, { expectedTurnId });
  let lastObservation = null;
  let lastParsed = null;
  let attemptsMade = 0;
  const pollDiagnostics = [];

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const attemptStartedAt = attempt === 1 ? startedAtMs : now();
    if (attempt > 1 && attemptStartedAt >= deadlineAt) break;
    const forceCertifyingRead =
      attempt === attempts || attemptStartedAt + interval >= deadlineAt;
    if (cursor && !forceCertifyingRead && inspectNoGrowth(rolloutPath, cursor).unchanged) {
      // This is only a pending/wait optimization. It deliberately does not observe records,
      // advance the proof machine, or return success. A final scheduled attempt or a budget-edge
      // attempt that begins before the deadline runs the full reader. If the deadline elapses
      // during sleep, the poll returns unverified rather than performing a post-deadline read.
      attemptsMade = attempt;
      if (attempt < attempts) {
        const remaining = deadlineAt - now();
        if (remaining <= 0) break;
        await sleep(Math.min(interval, remaining));
      }
      continue;
    }
    // Collect this attempt's streamed records, but only feed them into the shared turn-scoped
    // accumulator once the read is trusted, so an integrity-failed read never advances the
    // boundary machine and a re-read from the retained cursor cannot double-push records.
    const attemptRecords = [];
    const parsed = readRollout(rolloutPath, {
      ...(cursor ? { cursor } : {}),
      ...(expectedThreadId ? { rolloutThreadId: expectedThreadId } : {}),
      deadlineAt,
      now,
      retainRecords: false,
      onRecord: (item) => attemptRecords.push(item),
    });
    lastParsed = parsed;
    attemptsMade = attempt;
    const deadlineExpired = parsed.reason === "deadline-exceeded";
    const missingRead = parsed.reason === "missing";
    const parsedThreadId =
      parsed.cursor?.rolloutThreadId ||
      (deadlineExpired || missingRead ? cursor?.rolloutThreadId : null) ||
      null;
    const ownerConflict = (parsed.diagnostics || []).some(
      (item) => item.reason === "rollout-thread-id-mismatch",
    );
    const threadBindingValid =
      !ownerConflict &&
      (!expectedThreadId ||
        (UUID_RE.test(parsedThreadId || "") &&
          parsedThreadId.toLowerCase() === expectedThreadId.toLowerCase()));
    if (deadlineExpired) pollDiagnostics.push("deadline-exceeded");
    if (!threadBindingValid) pollDiagnostics.push("rollout-thread-id-changed");
    const completeRead = parsed.ok && isCompleteReaderCursor(parsed.cursor);
    if (parsed.ok && !completeRead) pollDiagnostics.push("rollout-read-not-at-eof");
    const trustedRead =
      threadBindingValid &&
      (parsed.ok || (parsed.reason === "deadline-exceeded" && parsed.integrityValidated));
    if (trustedRead) {
      if (parsed.ok) cursor = parsed.cursor;
      for (const item of attemptRecords) consumer.push(item);
    }
    lastObservation = consumer.observe(parsed);
    if (
      trustedRead &&
      completeRead &&
      lastObservation.agentMarkerSeen &&
      lastObservation.taskCompleteAfterAgentMarker
    ) {
      return {
        ok: true,
        startedAt,
        finishedAt: new Date(now()).toISOString(),
        attempts: attempt,
        rolloutPath,
        markerSha256: sha256(marker),
        lastObservation,
      };
    }
    if (!threadBindingValid || (!parsed.ok && parsed.reason !== "missing")) break;
    if (attempt < attempts) {
      const remaining = deadlineAt - now();
      if (remaining <= 0) break;
      await sleep(Math.min(interval, remaining));
    }
  }
  if (lastParsed) {
    consumer.finish(lastParsed);
    lastObservation = consumer.observe();
  }
  return {
    ok: false,
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    attempts: attemptsMade,
    rolloutPath,
    markerSha256: sha256(marker),
    lastObservation,
    diagnostics: pollDiagnostics,
    warnings: [
      "Marker proof did not reach agent response plus later task_complete within the poll window.",
      "The turn may still be running. Negative bounded inspection cannot authorize a retry; require exact full-history non-admission or an explicit owner decision acknowledging duplicate-send risk.",
    ],
  };
}
