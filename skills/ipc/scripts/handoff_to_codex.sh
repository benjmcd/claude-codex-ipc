#!/usr/bin/env bash
# Hand off work from Claude Code to Codex.
#
# DEFAULT (file-drop, GUI-safe): write a self-contained handoff to a per-dispatch
# transport file, then you paste one line into your live Codex session (Desktop app
# or TUI) to pick it up.
#   ./scripts/handoff_to_codex.sh "task for Codex"
#   ./scripts/handoff_to_codex.sh --request-goal "task for a new Codex goal"
#
# Thread-bound modes:
#   ./scripts/handoff_to_codex.sh --ipc <conversationId> "task"  # inject into a live Desktop GUI thread
#   ./scripts/handoff_to_codex.sh --ipc <conversationId> \
#       [--deliver live|manual] [--request-goal] \
#       [--autoload off|codex-uri] [--intended-host package|ABSOLUTE-EXE] \
#       [--foreground-policy defer|switch|restore-if-known] [--ack-foreground-switch] [--] "task"
#   ./scripts/handoff_to_codex.sh --ipc <conversationId> --deliver queue \
#       [--reply-mode file|final-message] [--request-goal] [--intended-host package|ABSOLUTE-EXE] [--] "task"
#       # queue the pickup line with the intended Desktop host's own runtime (`codex.exe queue`);
#       # the recommended thread-bound path on Codex Desktop 26.1117+, which serves no IPC router
#
# The file-drop default is the recommended path: it appears in the Codex Desktop GUI (your own session
# reads the file) and has zero effect on any other running Codex session.
#
# TRANSPORT MODEL (2026-07-06 rebuild): the Claude->Codex transport ENVELOPE (the
# per-dispatch .task.md the wrapper writes, and the .reply.md Codex writes back) lives
# in a machine-local, repo-independent root, keyed per (Claude sessionId, conversationId,
# dispatchId):
#     ${CODEX_IPC_ROOT:-~/.claude/ipc}/<claudeSid>/<conversationId|filedrop>/<dispatchId>.task.md
#                                                                            /<dispatchId>.reply.md
# This makes any number of concurrent Claude sessions and Codex threads isolated by
# construction (no shared mutable file, no cross-talk, exact reply correlation via the
# dispatchId), and works regardless of which repo/CWD the session runs in. Task-CONTEXT
# artifacts (briefs, specs, bundles) still live inside the associated repo and are
# referenced from the payload by absolute path -- only the transport envelope moved.
#
# Optional env:
#   CODEX_IPC_ROOT=<dir>               override the transport root (default ~/.claude/ipc)
#   CODEX_IPC_RETENTION_DAYS=<n>       prune transport files older than n days on each run.
#                                      KEEP-ONLY BY DEFAULT: unset, empty and 0 all mean never
#                                      delete; pruning requires an explicit positive integer.
#                                      When enabled: aged *.reply.md files, aged materialized
#                                      *.reply.rollout.md/.json copies, and aged *.task.md files
#                                      whose same-dispatch reply or materialized copy exists, are
#                                      deleted. An UNREPLIED *.task.md is NEVER age-deleted: an
#                                      outstanding dispatch is kept until it is answered, and
#                                      pairing ambiguity errs toward retention.
#   CODEX_IPC_INCLUDE_TRANSCRIPT=1     include the Claude transcript path in the handoff payload
#                                      (default: omitted; transcript paths expose full session context)
#   CODEX_IPC_GIT_CONTEXT=bounded|full bound the payload's git-context sections. DEFAULT bounded:
#                                      recent commits 4096 B, diffstat 4096 B, uncommitted 8192 B,
#                                      each cut at a line boundary with an in-section notice naming
#                                      what was omitted and how to get it locally. full restores the
#                                      pre-0.1.11 unbounded sections byte-for-byte. An unrecognized
#                                      value resolves to bounded with one stderr note (never a refusal).
#   CODEX_REASONING_EFFORT=<level>     advisory note added to the handoff when set
#   CODEX_IPC_FOREGROUND_POLICY=<p>    --ipc foreground policy default: defer|switch|restore-if-known
#                                      (default defer; the --foreground-policy flag overrides)
#   CODEX_IPC_AUTOLOAD=off|codex-uri   Desktop activation policy (default off; --autoload overrides)
#   CODEX_IPC_INTENDED_HOST=<host>     package or an absolute alternate executable path
#                                      (--intended-host overrides)
#   CODEX_IPC_FOREGROUND_SWITCH_STANDING_APPROVAL=1
#                                      standing acknowledgement for switch policy (printed on
#                                      every send when active; prefer per-invocation
#                                      --ack-foreground-switch)
#   CODEX_IPC_POLL_DEADLINE_S=<n>      auto-load retry poll window (default 30; test knob)
#   CODEX_IPC_POLL_INTERVAL_S=<n>      auto-load retry poll interval (default 2; test knob)
#   CODEX_IPC_OBSERVE_BUDGET_MS=<n>    post-acceptance rollout observation cap
#                                      (default 20000; measurement-informed)
#   CODEX_IPC_OBSERVE_INTERVAL_MS=<n>  positive rollout observation interval override
#   CODEX_IPC_QUEUE_TIMEOUT_MS=<n>     --deliver queue runtime timeout (default 30000); a timeout
#                                      reports confirmation=unknown, never not-attempted

set -euo pipefail

# Help/version are effect-free: they answer and exit before transport-root resolution,
# project inspection, retention, envelope publication, or any child launch. Single-dash
# -h/-v are included because guard_task only rejects `--*`, so without this branch they
# would be accepted as file-drop task text and publish a junk envelope.
case "${1:-}" in
    -h|-\?|--help)
        printf '%s\n' \
            'handoff_to_codex.sh — Claude Code to Codex Desktop handoff' \
            '' \
            'USAGE:' \
            '  handoff_to_codex.sh "<task>"                       file-drop (writes an envelope; prints a pickup line)' \
            '  handoff_to_codex.sh --request-goal [--] "<task>"  file-drop with an explicit goal-setup request' \
            '  handoff_to_codex.sh --ipc <conversationId> "<task>" live delivery into an existing Desktop thread' \
            '  handoff_to_codex.sh --ipc <conversationId> --deliver manual [--reply-mode file|final-message] [--request-goal] -- "<task>"' \
            '  handoff_to_codex.sh --ipc <conversationId> --deliver queue [--reply-mode file|final-message] [--request-goal] [--intended-host package|ABSOLUTE-EXE] [--steer-if-gpt] -- "<task>"' \
            '  handoff_to_codex.sh --ipc <conversationId> [--deliver live] [--reply-mode file|final-message] [--request-goal] [--autoload off|codex-uri] [--intended-host package|ABSOLUTE-EXE] [--foreground-policy defer|switch|restore-if-known] [--ack-foreground-switch] -- "<task>"' \
            '  handoff_to_codex.sh -h | --help | -v | --version' \
            '' \
            'NOTES:' \
            '  Exactly one conversationId per --ipc invocation. The envelope is always written first.' \
            '  Manual mode prints pickup + WAIT without a send. Live failure prints pickup only when' \
            '  non-admission is structurally proven. After an ambiguous' \
            '  post-attempt result (confirmation=unknown) pickup is suppressed — do not resend.' \
            '  Desktop activation defaults to off. Host settings resolve per field as flag > environment' \
            '  > ${CODEX_IPC_ROOT}/host-policy.json > defaults (autoload=off, intended-host=package).' \
            '  Malformed settings at any present layer fail closed. Alternate hosts may receive sends but' \
            '  are never activated through codex://. Every send/retry rechecks the running host inventory.' \
            '  --request-goal adds a goal-setup request to the payload. It is off by default and does not' \
            '  inspect, replace, or otherwise change an existing goal.' \
            '  --deliver manual writes the same thread-bound envelope, inspects the target, and prints' \
            '  pickup + WAIT instructions without contacting the Desktop pipe, host helper, or opener.' \
            '  --deliver queue (recommended on Codex Desktop 26.1117+, which serves no router) queues the' \
            '  pickup line with the runtime of the intended host (codex.exe queue, never codex on PATH)' \
            '  after the same target checks; it never steers. The WAIT line wakes an unloaded thread once' \
            '  on an alternate host; an interrupted thread keeps the item queued until it is opened.' \
            '  RESULT: queued ... -- queueId=<id> plus WAIT on success.' \
            '  --steer-if-gpt (queue only, off by default) marks the queued line "[ipc-steer] <turn> read ..."' \
            '  so the App may steer it into the running turn, only when a read-only gate proves a GPT root' \
            '  thread with one open turn now. Anything unproven queues the unmarked line, as without the flag.' \
            '  --reply-mode final-message (--ipc only) asks for the reply in the final agent message, not' \
            '  a reply file, for a target that cannot write the transport root; the envelope records it.' \
            '  Transport root: ${CODEX_IPC_ROOT:-~/.claude/ipc}. Envelopes are kept by default.' \
            '  --app/--open/--exec were removed in v0.1.8 (No Codex CLI).' \
            '' \
            'GIT CONTEXT (CODEX_IPC_GIT_CONTEXT=bounded|full, default bounded):' \
            '  bounded caps the payload git-context sections (commits 4096 B, diffstat 4096 B,' \
            '  uncommitted 8192 B) at a whole-line boundary with an in-section notice naming what' \
            '  was omitted and the LOCAL command that recovers it. full removes those caps and' \
            '  restores only the three pre-0.1.11 unbounded git-context section bodies byte-for-byte;' \
            '  all other payload guidance and framing remain current. An unrecognized value' \
            '  soft-resolves to bounded with one stderr note and an' \
            '  unchanged exit code; there is no "none".'
        exit 0
        ;;
    -v|--version)
        printf '%s\n' 'handoff_to_codex.sh 0.1.14'
        exit 0
        ;;
esac

# v0.1.8 removes every Codex-CLI-backed mode. Reject these flags before transport-root
# resolution, project inspection, retention, envelope publication, or any child launch.
case "${1:-}" in
    --app)
        printf '%s\n' 'ERROR: --app was removed in v0.1.8 (No Codex CLI); use positional file-drop ("task") or --ipc <conversationId> "task".' >&2
        exit 64
        ;;
    --open)
        printf '%s\n' 'ERROR: --open was removed in v0.1.8 (No Codex CLI); use positional file-drop ("task") or --ipc <conversationId> "task".' >&2
        exit 64
        ;;
    --exec)
        printf '%s\n' 'ERROR: --exec was removed in v0.1.8 (No Codex CLI); use positional file-drop ("task") or --ipc <conversationId> "task".' >&2
        exit 64
        ;;
esac

# --- Machine-local IPC transport root (repo/CWD-independent) ---
IPC_ROOT="${CODEX_IPC_ROOT:-${HOME}/.claude/ipc}"
# Reject a newline in the root (would corrupt the payload heredoc / pickup line).
# An apostrophe is legal in a Windows path (e.g. user "O'Brien"); the pickup instruction
# double-quotes the path and Windows forbids '"' in paths, so no escaping is needed.
case "$IPC_ROOT" in *$'\n'*) echo "ERROR: CODEX_IPC_ROOT must not contain a newline." >&2; exit 1;; esac
IPC_ROOT_REAL="$(cd "$IPC_ROOT" 2>/dev/null && pwd -P || printf '%s' "$IPC_ROOT")"
HOME_REAL="$(cd "$HOME" 2>/dev/null && pwd -P || printf '%s' "$HOME")"
RETENTION_SWEEP_OK=1
case "$IPC_ROOT_REAL" in
    ""|/|"$HOME_REAL"|/[A-Za-z]|/[A-Za-z]/|[A-Za-z]:|[A-Za-z]:/|[A-Za-z]:\\)
        RETENTION_SWEEP_OK=0
        ;;
esac

# --- Optional project root: used ONLY to enrich the payload with git context. ---
# Never required. The transport does not depend on being inside a git repository.
PROJECT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null || echo "")

# Convert an MSYS path (/c/...) to Windows forward-slash form (C:/...) so Codex on
# Windows resolves it. cygpath -m is exact; the sed fallback covers stripped installs.
to_win() { cygpath -m "$1" 2>/dev/null || printf '%s' "$1" | sed 's|^/\([a-zA-Z]\)/|\U\1:/|'; }

# High-entropy uniqueness that does NOT depend on $RANDOM reseeding -- makes the dispatch
# leaf and the no-session token collision-proof even under a same-PID/same-second reuse.
# 16 hex chars from /dev/urandom; falls back to concatenated $RANDOM if urandom is absent.
uniq_hex() { od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' || printf '%s%s%s' "$RANDOM" "$RANDOM" "$RANDOM"; }

# Create-once publication: temp file in the same dir, then a link that FAILS if the
# destination already exists. `mv -f` would silently clobber a pre-existing envelope;
# `ln` is the atomic create-once primitive on both NTFS and POSIX. A same-name
# collision is a hard error, never a silent overwrite -- an envelope that already
# exists may be in flight, and destroying it loses a dispatch.
atomic_write() {
    local dest="$1" tmp
    mkdir -p "$(dirname "$dest")"
    # If anything already occupies the exact destination path -- a regular file, a
    # directory, or a symlink -- refuse. This is what stops `ln` from creating a link
    # INSIDE a directory named dest (so no GNU-only `ln -T` is needed -- portable to
    # BSD/macOS `ln`), and it lets a genuine collision be reported as a collision rather
    # than conflated with the environmental link failure below.
    if [[ -e "$dest" || -L "$dest" ]]; then
        echo "ERROR: refusing to overwrite existing path \"${dest}\"." >&2
        echo "(Create-once publication: a same-name envelope already exists and may be in flight.)" >&2
        return 1
    fi
    tmp="$(mktemp "${dest}.XXXXXX")"
    cat > "$tmp"
    # Portable create-once link (no GNU-only flags). The pre-check above already rules
    # out a directory/symlink at dest, so a plain `ln` cannot descend into one.
    if ! ln "$tmp" "$dest" 2>/dev/null; then
        rm -f "$tmp"
        if [[ -e "$dest" || -L "$dest" ]]; then
            echo "ERROR: refusing to overwrite existing path \"${dest}\" (won a create race)." >&2
        else
            echo "ERROR: could not publish \"${dest}\" (link failed: permission, filesystem, or quota)." >&2
            echo "(This is an environmental failure, not a collision; nothing was published.)" >&2
        fi
        return 1
    fi
    # A directory/symlink can still race in after the pre-check. Plain `ln` then
    # succeeds by creating the staging hard-link inside that directory, so verify
    # the exact destination before reporting publication success.
    if [[ ! -f "$dest" || -d "$dest" || -L "$dest" ]]; then
        rm -f "$tmp" "$dest/$(basename "$tmp")" 2>/dev/null
        echo "ERROR: create-once post-link verify failed for \"${dest}\" (destination is not a regular file)." >&2
        return 1
    fi
    # The link succeeded, so the destination is published. A failure to remove the
    # staging hard-link must NOT propagate as a publication failure -- the envelope
    # exists and a caller must not retry. Clean up best-effort and report success.
    rm -f "$tmp" 2>/dev/null || echo "WARNING: staging residue left at \"${tmp}\" (destination published OK)." >&2
    return 0
}

is_uuid() {
    local value="${1:-}"
    value="${value,,}"
    [[ "$value" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]
}

# Byte length of a string, independent of the caller's locale. `${#s}` counts CHARACTERS in
# a multibyte locale, so every size decision below goes through here instead.
byte_len() { local LC_ALL=C; printf '%s' "${#1}"; }

# Bound one git-context section to a byte ceiling, cutting at a LINE boundary.
#
# The truncation happens HERE, on an already-captured variable, and never as `git ... | head`.
# `set -euo pipefail` (:54) turns the SIGPIPE that a short-reading `head` sends git into a
# nonzero pipeline status, which fires the `||` fallback chains in the gather block below:
# RECENT_COMMITS and DIFF_STAT would silently fall through to `git log --oneline -8` (all
# history, not branch-only) and `git diff --stat HEAD` (working tree, not vs the merge target)
# -- different-but-plausible content a reader cannot tell from the intended output -- and
# UNCOMMITTED would fall through to "", whose `${UNCOMMITTED:+...}` gate then deletes the
# `## Uncommitted changes` heading outright, forging a clean tree. No pipeline in this function
# has git on its write end, so none of that is reachable.
#
# `local LC_ALL=C` gives `${#text}` and `${text:0:n}` BYTE semantics and is restored on return.
# The cut then retreats to the last newline, so no UTF-8 sequence is split (git porcelain output
# is newline-delimited) and no path is ever printed half-formed. Space for the notice is
# reserved up front, so the returned section -- body plus notice -- never exceeds <max-bytes>.
#
# Usage: bound_git_section <text> <max-bytes> <local-recovery-hint>   (echoes the bounded text)
bound_git_section() {
    local LC_ALL=C
    local text="$1" max="$2" hint="$3"
    local total=${#text} kept notice provisional reserve cut omitted total_lines kept_lines
    if (( total <= max )); then
        printf '%s' "$text"
        return 0
    fi
    # Upper bound on the notice: every count is <= total, so no real notice is longer.
    provisional="[... truncated at ${total} B of ${total} B; ${total} more line(s) omitted -- ${hint}]"
    reserve=$(( ${#provisional} + 1 ))          # +1 for the newline that joins body and notice
    cut=$(( max - reserve ))
    # The <= max guarantee holds for max >= reserve (~130 B at realistic totals); below that the
    # clamp keeps the notice and the section EXCEEDS max. The three shipped caps clear reserve by
    # ~30x, so the degenerate branch is unreachable in production -- but do not lower a cap toward
    # reserve without re-deriving this.
    if (( cut < 0 )); then cut=0; fi
    kept="${text:0:cut}"
    if [[ "$kept" == *$'\n'* ]]; then
        kept="${kept%$'\n'*}"                   # retreat to the last COMPLETE line
    else
        kept=""                                 # first line already exceeds the budget: keep none
    fi
    # printf|wc reads its input to EOF, so pipefail has nothing to trip on here.
    total_lines=$(printf '%s\n' "$text" | wc -l | tr -d ' ')
    kept_lines=0
    if [[ -n "$kept" ]]; then kept_lines=$(printf '%s\n' "$kept" | wc -l | tr -d ' '); fi
    omitted=$(( total_lines - kept_lines ))
    notice="[... truncated at ${#kept} B of ${total} B; ${omitted} more line(s) omitted -- ${hint}]"
    if [[ -n "$kept" ]]; then
        printf '%s\n%s' "$kept" "$notice"
    else
        printf '%s' "$notice"
    fi
}

# Test seam: allow a hermetic unit test to SOURCE the helper functions (atomic_write,
# to_win, uniq_hex, is_uuid) without running any dispatch. It is honored ONLY when the
# script is sourced (BASH_SOURCE[0] != $0) AND the value is exactly 1. An EXECUTED
# wrapper ignores it entirely, so an inherited _TEST_SOURCE_ONLY in the environment can
# never silently suppress a real dispatch (the previous guard exited 0 without
# dispatching on any inherited nonempty value, including "0" -- a silent-success footgun).
if [[ "${_TEST_SOURCE_ONLY:-}" == "1" && "${BASH_SOURCE[0]}" != "${0}" ]]; then
    return 0
fi

# --- Parse mode and arguments ---
MODE="filedrop"
IPC_CID=""
TASK=""
REQUEST_GOAL=0
DELIVERY="live"
DELIVERY_FLAG_PRESENT=0
# --reply-mode (--ipc only): file (default) asks the target to write the per-dispatch reply file;
# final-message makes its final agent message the reply, for a lane that cannot write the
# transport root. Explicit only: nothing detects the target's sandbox.
REPLY_MODE="file"
REPLY_MODE_FLAG_PRESENT=0
# Set only by a successful --deliver queue send; never inherited from the environment.
QUEUE_ID=""
# --steer-if-gpt (--deliver queue only): route (a)'s opt-in marker. Off by default; without it no
# byte of any route changes. STEER_MARKED is set only by an eligible send-time gate.
STEER_IF_GPT=0
STEER_MARKED=0

# --- Foreground policy for live Desktop IPC (--ipc only; see SKILL.md) ---
# defer (default): never navigate the visible Codex app; switch: navigate it to the
# target with explicit acknowledgement; restore-if-known: fail-closed this milestone.
FOREGROUND_POLICY="${CODEX_IPC_FOREGROUND_POLICY:-defer}"
FOREGROUND_POLICY_SOURCE="${CODEX_IPC_FOREGROUND_POLICY:+env}"
FOREGROUND_POLICY_SOURCE="${FOREGROUND_POLICY_SOURCE:-default}"
ACK_FOREGROUND_SWITCH=0
ACK_SOURCE="none"
HOST_AUTOLOAD_FLAG_PRESENT=0
HOST_AUTOLOAD_FLAG=""
HOST_INTENDED_HOST_FLAG_PRESENT=0
HOST_INTENDED_HOST_FLAG=""
# Standing approval is deliberately loud: it is printed on every --ipc send below.
if [[ "${CODEX_IPC_FOREGROUND_SWITCH_STANDING_APPROVAL:-0}" == "1" ]]; then
    ACK_FOREGROUND_SWITCH=1
    ACK_SOURCE="standing-approval-env"
fi
TASK_AFTER_DASHDASH=0

# Reject a flag-looking token captured as the task (the real task was likely dropped).
# --allow-any-thread is a CLIENT flag the wrapper sets internally; it is NOT a wrapper arg.
guard_task() {
    if [[ "$TASK" == --* ]]; then
        echo "ERROR: the task looks like a flag ('$TASK') -- the real task was likely dropped." >&2
        echo "Note: --allow-any-thread is a CLIENT flag set internally by this wrapper; do NOT pass it." >&2
        echo "Supported wrapper flags must appear in the positions shown by --help." >&2
        exit 1
    fi
}

case "${1:-}" in
    --ipc)
        MODE="ipc"; shift
        if ! is_uuid "${1:-}"; then
            echo "ERROR: --ipc requires a conversationId (UUID): $0 --ipc <conversationId> \"task\"" >&2
            echo "Find the id in the Codex Desktop thread, or via state inspection. Nothing was" >&2
            echo "written for this invocation; rerun with a valid conversationId, or omit --ipc" >&2
            echo "to use file-drop." >&2
            exit 1
        fi
        IPC_CID="${1,,}"; shift
        # Foreground-policy argument loop. Canonical grammar:
        #   --ipc <uuid> [--deliver live|manual] [--request-goal]
        #                [--foreground-policy defer|switch|restore-if-known]
        #                [--ack-foreground-switch] [--autoload off|codex-uri]
        #                [--intended-host package|ABSOLUTE-EXE] [--] "<task>"
        # Legacy `--ipc <uuid> "<task>"` is preserved; the historical client-only
        # `--allow-any-thread` is absorbed as before; a bare `--` ends flag parsing so a
        # task may legitimately begin with a dash. Unknown flags fail closed.
        while [[ $# -gt 0 ]]; do
            case "$1" in
                --allow-any-thread)
                    # Client flag set internally by this wrapper; absorbed, never forwarded.
                    shift;;
                --request-goal)
                    REQUEST_GOAL=1; shift;;
                --deliver)
                    if [[ $# -lt 2 ]]; then
                        echo "ERROR: --deliver requires a value (live|manual|queue)." >&2
                        exit 1
                    fi
                    if [[ "$DELIVERY_FLAG_PRESENT" -eq 1 ]]; then
                        echo "ERROR: --deliver may be supplied only once." >&2
                        exit 1
                    fi
                    case "$2" in
                        live|manual|queue) DELIVERY="$2" ;;
                        *)
                            echo "ERROR: --deliver requires live, manual or queue (got '$2')." >&2
                            exit 1;;
                    esac
                    DELIVERY_FLAG_PRESENT=1; shift 2;;
                --reply-mode)
                    if [[ $# -lt 2 ]]; then
                        echo "ERROR: --reply-mode requires a value (file|final-message)." >&2
                        exit 1
                    fi
                    if [[ "$REPLY_MODE_FLAG_PRESENT" -eq 1 ]]; then
                        echo "ERROR: --reply-mode may be supplied only once." >&2
                        exit 1
                    fi
                    case "$2" in
                        file|final-message) REPLY_MODE="$2" ;;
                        *)
                            echo "ERROR: --reply-mode requires file or final-message (got '$2')." >&2
                            exit 1;;
                    esac
                    REPLY_MODE_FLAG_PRESENT=1; shift 2;;
                --foreground-policy)
                    if [[ -z "${2:-}" ]]; then
                        echo "ERROR: --foreground-policy requires a value (defer|switch|restore-if-known)." >&2
                        exit 1
                    fi
                    FOREGROUND_POLICY="$2"; FOREGROUND_POLICY_SOURCE="flag"; shift 2;;
                --ack-foreground-switch)
                    ACK_FOREGROUND_SWITCH=1; ACK_SOURCE="flag"; shift;;
                --steer-if-gpt)
                    if [[ "$STEER_IF_GPT" -eq 1 ]]; then
                        echo "ERROR: --steer-if-gpt may be supplied only once." >&2
                        exit 1
                    fi
                    STEER_IF_GPT=1; shift;;
                --autoload)
                    if [[ $# -lt 2 ]]; then
                        echo "ERROR: --autoload requires a value (off|codex-uri)." >&2
                        exit 1
                    fi
                    HOST_AUTOLOAD_FLAG_PRESENT=1; HOST_AUTOLOAD_FLAG="$2"; shift 2;;
                --intended-host)
                    if [[ $# -lt 2 ]]; then
                        echo "ERROR: --intended-host requires package or an absolute executable path." >&2
                        exit 1
                    fi
                    HOST_INTENDED_HOST_FLAG_PRESENT=1; HOST_INTENDED_HOST_FLAG="$2"; shift 2;;
                --)
                    TASK_AFTER_DASHDASH=1; shift; break;;
                --*)
                    echo "ERROR: unknown --ipc flag '$1'." >&2
                    echo "Usage: $0 --ipc <conversationId> [--deliver live|manual|queue] [--reply-mode file|final-message] [--request-goal] [--autoload off|codex-uri] [--intended-host package|ABSOLUTE-EXE] [--foreground-policy defer|switch|restore-if-known] [--ack-foreground-switch] [--] \"<task>\"" >&2
                    exit 1;;
                *)
                    break;;
            esac
        done
        if [[ -z "${1:-}" ]]; then
            echo "ERROR: --ipc requires a task: $0 --ipc <conversationId> [flags] [--] \"task\"" >&2
            exit 1
        fi
        TASK="${1}"; shift
        # After an explicit `--`, a dash-leading task is intentional; otherwise a
        # flag-shaped task means the real task was dropped (fail closed).
        [[ "$TASK_AFTER_DASHDASH" -eq 1 ]] || guard_task
        if [[ $# -gt 0 ]]; then
            echo "ERROR: unexpected trailing argument(s) after the task: $*" >&2
            echo "(The task must be the final argument; quote it as one string.)" >&2
            exit 1
        fi
        if [[ "$DELIVERY" == "manual" ]] &&
           { [[ "$FOREGROUND_POLICY_SOURCE" == "flag" ]] || [[ "$ACK_SOURCE" == "flag" ]] ||
             [[ "$HOST_AUTOLOAD_FLAG_PRESENT" -eq 1 ]] || [[ "$HOST_INTENDED_HOST_FLAG_PRESENT" -eq 1 ]]; }; then
            echo "ERROR: --deliver manual cannot be combined with live-only host or foreground flags." >&2
            exit 1
        fi
        # Queue delivery resolves the intended host (so --intended-host applies) but never
        # activates or navigates the App, so activation and foreground flags are refused.
        if [[ "$DELIVERY" == "queue" ]] &&
           { [[ "$FOREGROUND_POLICY_SOURCE" == "flag" ]] || [[ "$ACK_SOURCE" == "flag" ]] ||
             [[ "$HOST_AUTOLOAD_FLAG_PRESENT" -eq 1 ]]; }; then
            echo "ERROR: --deliver queue cannot be combined with --autoload, --foreground-policy or --ack-foreground-switch." >&2
            exit 1
        fi
        if [[ "$STEER_IF_GPT" -eq 1 && "$DELIVERY" != "queue" ]]; then
            echo "ERROR: --steer-if-gpt requires --deliver queue." >&2
            exit 1
        fi
        ;;
    --request-goal)
        REQUEST_GOAL=1; shift
        if [[ "${1:-}" == "--" ]]; then
            TASK_AFTER_DASHDASH=1; shift
        fi
        if [[ -z "${1:-}" ]]; then
            echo "ERROR: --request-goal requires a task: $0 --request-goal [--] \"task\"" >&2
            exit 1
        fi
        TASK="${1}"; shift
        [[ "$TASK_AFTER_DASHDASH" -eq 1 ]] || guard_task
        if [[ $# -gt 0 ]]; then
            echo "ERROR: unexpected trailing argument(s) after the task: $*" >&2
            echo "(The task must be the final argument; quote it as one string.)" >&2
            exit 1
        fi
        ;;
    "")
        printf "ERROR: No task provided.\n\nUsage:\n  %s \"task for Codex\"               # file-drop handoff (recommended default)\n  %s --ipc <conversationId> \"task\"  # inject into a live Desktop GUI thread (opt-in)\n" "$0" "$0" >&2
        exit 1
        ;;
    --*)
        echo "ERROR: Unknown flag '$1'." >&2
        exit 1
        ;;
    *)
        TASK="${1}"; guard_task
        ;;
esac

# --- Resolve Claude's own session id (channel key + optional transcript pointer) ---
# CLAUDE_CODE_SESSION_ID is injected by Claude Code. If absent, use an isolated
# per-invocation token so concurrent sessions never collide -- and deliberately do NOT
# guess another session's transcript (that was a cross-session cross-talk vector).
CLAUDE_SID="${CLAUDE_SESSION_ID:-${CLAUDE_CODE_SESSION_ID:-}}"
if [[ -n "$CLAUDE_SID" ]]; then
    # Containment: the session id becomes a path segment under the transport root, so it must be
    # exactly one safe segment. A separator, a dot segment, a drive letter, or a control byte
    # would place the envelope outside CODEX_IPC_ROOT. Fail closed rather than sanitize: a
    # rewritten id would silently split one session's channel in two.
    if [[ "$CLAUDE_SID" == *".."* ]] || [[ ! "$CLAUDE_SID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]]; then
        echo "ERROR: refusing unsafe session id: must be one path segment matching [A-Za-z0-9][A-Za-z0-9._-]{0,127} and contain no '..'." >&2
        exit 1
    fi
    SID_INJECTED=1
else
    SID_INJECTED=0
    CLAUDE_SID="nosid-$$-$(date +%s)-$(uniq_hex)"
fi

# --- Compute the keyed per-dispatch transport channel ---
CHANNEL_THREAD="${IPC_CID:-filedrop}"
DISPATCH_ID="$(date +%s)-$$-$(uniq_hex)"
CHANNEL_DIR="${IPC_ROOT}/${CLAUDE_SID}/${CHANNEL_THREAD}"
# Opportunistic bounded-retention sweep (principle-7: bound operational telemetry).
# Prune envelopes older than N days BEFORE creating this dispatch's dir, so the fresh
# (still-empty) channel dir is never swept. Envelopes carry repo/transcript pointers, so
# this bounds stale-disclosure, not just disk. Env-tunable via CODEX_IPC_RETENTION_DAYS; 0 disables.
#
# UNREPLIED-TASK EXEMPTION (fail-safe): an aged *.task.md is deleted ONLY on positive
# proof that its same-dispatch *.reply.md sibling exists (the dispatch was answered).
# A task with no reply is an outstanding, never-answered dispatch -- age-deleting it is
# silent data loss, so it is retained regardless of age. Task deletion requires a
# positive pairing check, so any task whose pairing cannot be determined is kept, and a
# failed TASK deletion is reported to stderr rather than suppressed. Reply and empty-dir
# deletion failures remain suppressed as before -- their failure mode is retention, not
# loss -- so every branch of the sweep errs toward retention.
# Keep-only by default. Unset, empty, and exact `0` all mean "never delete" -- the
# transport is evidence, and silent age-based deletion of a reply nobody harvested is
# unrecoverable data loss. Pruning is strictly opt-in via an explicit positive integer.
RETENTION_DAYS="${CODEX_IPC_RETENTION_DAYS:-0}"
# Reject a non-canonical value LOUDLY, before any envelope creation, child launch, or
# sweep. Unset/empty/0 mean keep-only; a positive integer prunes. Anything else
# (negative, decimal, whitespace, junk) previously skipped the sweep silently and
# continued -- a caller who fat-fingered a retention value got neither the pruning
# they asked for nor any signal. Fail closed instead of guessing.
# Canonical form only: exactly `0`, or a positive integer with no leading zero. This
# rejects negatives, decimals, whitespace and junk -- AND leading-zero values like `08`,
# which pass a bare ^[0-9]+$ but then throw "value too great for base" in Bash's octal
# arithmetic, silently skipping the sweep while continuing to publish. Fail closed here,
# before any envelope creation or sweep.
if [[ ! "$RETENTION_DAYS" =~ ^(0|[1-9][0-9]*)$ ]]; then
    printf '%s\n' "ERROR: CODEX_IPC_RETENTION_DAYS=\"${CODEX_IPC_RETENTION_DAYS}\" is invalid; use unset, empty, 0 (keep-only), or a positive integer with no leading zero." >&2
    exit 64
fi
if (( 10#$RETENTION_DAYS > 0 )); then
    if [[ "$RETENTION_SWEEP_OK" -eq 1 ]]; then
        # Aged tasks first, deciding pairing BEFORE any reply is deleted below --
        # otherwise an aged pair's task would misread as unreplied and never sweep.
        # A materialized rollout copy (*.reply.rollout.md) answers its dispatch like a reply.
        while IFS= read -r -d '' AGED_TASK; do
            if [[ -f "${AGED_TASK%.task.md}.reply.md" || -f "${AGED_TASK%.task.md}.reply.rollout.md" ]]; then
                rm -f -- "$AGED_TASK" \
                    || echo "WARNING: retention sweep could not delete \"${AGED_TASK}\"." >&2
            fi
        done < <(find "$IPC_ROOT" -type f -name '*.task.md' -mtime +"$RETENTION_DAYS" -print0 2>/dev/null)
        # Aged replies, and aged materialized copies with their provenance, are terminal artifacts:
        # sweepable unconditionally, as before.
        find "$IPC_ROOT" -type f -name '*.reply.md' -mtime +"$RETENTION_DAYS" -delete 2>/dev/null || true
        find "$IPC_ROOT" -type f \( -name '*.reply.rollout.md' -o -name '*.reply.rollout.json' \) \
            -mtime +"$RETENTION_DAYS" -delete 2>/dev/null || true
        find "$IPC_ROOT" -mindepth 1 -type d -empty -mtime +"$RETENTION_DAYS" -delete 2>/dev/null || true
    else
        echo "WARNING: refusing retention sweep for dangerous CODEX_IPC_ROOT \"${IPC_ROOT}\"." >&2
    fi
fi
mkdir -p "$CHANNEL_DIR"
OUTBOUND_MSYS="${CHANNEL_DIR}/${DISPATCH_ID}.task.md"   # Claude Code -> Codex (this dispatch)
INBOUND_MSYS="${CHANNEL_DIR}/${DISPATCH_ID}.reply.md"   # Codex -> Claude Code (this dispatch)
OUTBOUND="$(to_win "$OUTBOUND_MSYS")"
INBOUND="$(to_win "$INBOUND_MSYS")"

# --- Git-context bounding policy (CODEX_IPC_GIT_CONTEXT) ---
# bounded (DEFAULT since 0.1.11): each git-context section is capped, with an in-section
#   truncation notice naming what was dropped and the LOCAL command that recovers it.
# full: no cap; restores only the three pre-0.1.11 unbounded git-context section bodies
#   byte-for-byte. It does not roll back other current envelope guidance or framing.
# The caps are CHOSEN ceilings, not measured ones. An unrecognized value SOFT-RESOLVES to
# bounded with one stderr note and an unchanged exit code -- the same shape as the
# CODEX_IPC_INCLUDE_TRANSCRIPT gate below, which also never refuses on a bad value.
GIT_CONTEXT_UNCOMMITTED_MAX=8192
GIT_CONTEXT_DIFF_STAT_MAX=4096
GIT_CONTEXT_RECENT_COMMITS_MAX=4096
GIT_CONTEXT_MODE="${CODEX_IPC_GIT_CONTEXT:-bounded}"
case "$GIT_CONTEXT_MODE" in
    bounded|full) ;;
    *)
        echo "NOTE: CODEX_IPC_GIT_CONTEXT=\"${GIT_CONTEXT_MODE}\" is not a recognized value; using \"bounded\" (valid: bounded, full)." >&2
        GIT_CONTEXT_MODE="bounded"
        ;;
esac

# --- Gather git context (payload enrichment only; all optional) ---
if [[ -n "$PROJECT_ROOT" ]]; then
    BRANCH=$(git branch --show-current 2>/dev/null || echo "unknown")
    MAIN_BRANCH=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's|.*/||' || echo "main")
    STAMP=$(date '+%Y-%m-%d %H:%M:%S %Z' 2>/dev/null || echo "unknown time")
    RECENT_COMMITS=$(git log --oneline "${MAIN_BRANCH}..HEAD" 2>/dev/null \
        || git log --oneline -8 2>/dev/null \
        || echo "(no git log available)")
    DIFF_STAT=$(git diff --stat "${MAIN_BRANCH}" 2>/dev/null \
        || git diff --stat HEAD 2>/dev/null \
        || echo "(no diff available)")
    UNCOMMITTED=$(git status --short 2>/dev/null || echo "")
else
    BRANCH="(not in a git repository)"; MAIN_BRANCH="main"
    STAMP=$(date '+%Y-%m-%d %H:%M:%S %Z' 2>/dev/null || echo "unknown time")
    RECENT_COMMITS="(no repository context)"; DIFF_STAT="(no repository context)"; UNCOMMITTED=""
fi
# Applied AFTER capture, to both branches (a no-op on the short not-a-repo strings).
if [[ "$GIT_CONTEXT_MODE" == "bounded" ]]; then
    RECENT_COMMITS="$(bound_git_section "$RECENT_COMMITS" "$GIT_CONTEXT_RECENT_COMMITS_MAX" \
        "run \`git log --oneline ${MAIN_BRANCH}..HEAD\` in the workspace above for the rest")"
    DIFF_STAT="$(bound_git_section "$DIFF_STAT" "$GIT_CONTEXT_DIFF_STAT_MAX" \
        "run \`git diff --stat ${MAIN_BRANCH}\` in the workspace above for the rest")"
    UNCOMMITTED="$(bound_git_section "$UNCOMMITTED" "$GIT_CONTEXT_UNCOMMITTED_MAX" \
        "run \`git status --short\` in the workspace above for the rest")"
fi
EFFORT_NOTE=""
[[ -n "${CODEX_REASONING_EFFORT:-}" ]] && EFFORT_NOTE="
## Suggested reasoning effort
${CODEX_REASONING_EFFORT}"
GOAL_REQUEST_CLAUSE=""
if [[ "$REQUEST_GOAL" -eq 1 ]]; then
    GOAL_REQUEST_CLAUSE=", set your \`/goal\` to a concise summary of it"
fi

# --- Resolve Claude's own session transcript (OPT-IN orientation aid) ---
# Transcript paths expose the full local session context, so they are included only
# when CODEX_IPC_INCLUDE_TRANSCRIPT=1. Even then, resolve only the CURRENT session's
# transcript (session id actually injected); never guess another session's transcript.
TRANSCRIPT_NOTE="(transcript path omitted by default; re-run with CODEX_IPC_INCLUDE_TRANSCRIPT=1 to include it)"
if [[ "${CODEX_IPC_INCLUDE_TRANSCRIPT:-0}" == "1" ]]; then
    CLAUDE_TRANSCRIPT="${CLAUDE_TRANSCRIPT:-}"
    if [[ -z "$CLAUDE_TRANSCRIPT" && "$SID_INJECTED" -eq 1 && -n "$PROJECT_ROOT" ]]; then
        CLAUDE_PROJ_DIR="${HOME}/.claude/projects/$(printf '%s' "$PROJECT_ROOT" | tr ':/_' '---')"
        if [[ -f "${CLAUDE_PROJ_DIR}/${CLAUDE_SID}.jsonl" ]]; then
            CLAUDE_TRANSCRIPT="${CLAUDE_PROJ_DIR}/${CLAUDE_SID}.jsonl"
        fi
    fi
    if [[ -n "$CLAUDE_TRANSCRIPT" ]]; then
        TRANSCRIPT_NOTE="$(to_win "$CLAUDE_TRANSCRIPT")"
    else
        TRANSCRIPT_NOTE="(transcript path unavailable on this machine)"
    fi
fi

# --- Build handoff payload ---
# Reply section: the file mode text is unchanged; final-message mode (--reply-mode) replaces it
# and records the mode in the envelope's own "Reply mode: final-message." line.
if [[ "$REPLY_MODE" == "final-message" ]]; then
    read -r -d '' REPLY_SECTION <<EOF || true
Reply mode: final-message. When finished, put your complete reply/result in your final agent
message. Do NOT write a reply file for this handoff: this lane may be unable to write the transport
root, so the dispatcher reads your final agent message from this thread's rollout instead.
Finish the substantive work and inspect the complete result first, and self-verify it; then put
the full substantive result (not a pointer to where it is) in your final agent message and
complete the turn. A calculation, command-construction, or parse failure must be reported as its
actual failure. The opt-in
codex_ipc_wait.mjs --accept-rollout-fallback path certifies named-dispatch completion and
replySource=rollout-fallback but intentionally emits no body. The dispatcher must retrieve and render
the body with the existing read-only dual-source scripts/codex_ipc_replies.sh viewer. The viewer caps
display at 4096 bytes by default; if it reports truncation, rerun it with a sufficient --max-bytes.
EOF
    read -r -d '' REPLY_ID_NOTE <<EOF || true
In your final agent message, include your Codex session/conversation id if it is available to
you. (If it is not exposed to you, that is fine: for --ipc handoffs Claude already knows it as the
conversationId.)
EOF
else
    read -r -d '' REPLY_SECTION <<EOF || true
When finished, write your reply/result to this per-dispatch reply file (create it):
  ${INBOUND}
Use that absolute path exactly. It is unique to this handoff, so your reply is
correlated to this task with no ambiguity even if other handoffs are in flight.

Reply-write policy (a denied write is EXPECTED, not an error): finish the substantive work and
inspect the complete result first, and self-verify it; only then
attempt to write the printed reply path exactly once, as a separate final action. Do not combine
result production and reply writing into one command. If that write is denied by a sandbox or
permission boundary, do NOT retry, debug, request escalation, or substitute another file. Instead,
state the denial in one line AND put the full substantive result (not just the denial) in your final
agent message, then complete the turn. Only an error returned by that write attempt supports a
permission/sandbox-denial claim: quote the literal error text. A calculation, command-construction,
or parse failure must be reported as its actual failure, and empty or missing output is never
evidence of a denial. A one-line denial with no result is a contract violation. The opt-in
codex_ipc_wait.mjs --accept-rollout-fallback path certifies named-dispatch completion and
replySource=rollout-fallback but intentionally emits no body. The dispatcher must retrieve and render
the body with the existing read-only dual-source scripts/codex_ipc_replies.sh viewer. The viewer caps
display at 4096 bytes by default; if it reports truncation, rerun it with a sufficient --max-bytes.
EOF
    read -r -d '' REPLY_ID_NOTE <<EOF || true
When you reply in ${INBOUND}, include your Codex session/conversation id if it is available to
you. (If it is not exposed to you, that is fine: for --ipc handoffs Claude already knows it as the
conversationId, and can otherwise locate your rollout under ~/.codex/sessions/ by this handoff.)
EOF
fi

WORKDIR="${PROJECT_ROOT:-$PWD}"
read -r -d '' PAYLOAD <<EOF || true
# Handoff from Claude Code -> Codex

Generated: ${STAMP} on branch \`${BRANCH}\` (dispatch ${DISPATCH_ID})

## How to use this file
You (Codex) have been handed follow-up work from a Claude Code session.
Read the **Task** below${GOAL_REQUEST_CLAUSE}, then complete it
in the associated workspace at:
  ${WORKDIR}
${REPLY_SECTION}

## Branch
${BRANCH}  (merge target: ${MAIN_BRANCH})

## Commits on this branch (not yet on ${MAIN_BRANCH})
${RECENT_COMMITS}

## Files changed vs ${MAIN_BRANCH}
${DIFF_STAT}${UNCOMMITTED:+

## Uncommitted changes
${UNCOMMITTED}}${EFFORT_NOTE}

## Task
${TASK}

## Claude session context (optional -- for deeper investigation)
Produced by Claude Code session: ${CLAUDE_SID}
Claude transcript pointer (only present when the sender opted in with
CODEX_IPC_INCLUDE_TRANSCRIPT=1; if it is a path, the JSONL is large -- grep or tail it for the
relevant part; it may include context unrelated to this task):
  ${TRANSCRIPT_NOTE}

${REPLY_ID_NOTE}
EOF

# --- Payload advisories (non-fatal; STDERR ONLY; exit code unchanged) ---
# Nothing here alters the payload, the envelope, or stdout: stdout is machine-parsed, so a
# byte of contamination is a contract break. NOTE that this makes success-path stderr
# non-empty for the first time on the file-drop path; a consumer that merges 2>&1 will see it.
#
# The remedies named are LOCAL ones only. By the time this fires the operator running the
# wrapper IS the dispatcher, so "re-dispatch" or "ask the dispatcher" would be advice to
# nobody; only committing/stashing the tree, trimming the task, or changing the git-context
# mode actually moves the number.
PAYLOAD_WARN_BYTES=102400
PAYLOAD_BYTES="$(byte_len "$PAYLOAD")"
if (( PAYLOAD_BYTES >= PAYLOAD_WARN_BYTES )); then
    DOM_SECTION="Commits on this branch"
    DOM_BYTES="$(byte_len "$RECENT_COMMITS")"
    SEC_BYTES="$(byte_len "$DIFF_STAT")"
    if (( SEC_BYTES > DOM_BYTES )); then DOM_SECTION="Files changed vs ${MAIN_BRANCH}"; DOM_BYTES="$SEC_BYTES"; fi
    SEC_BYTES="$(byte_len "$UNCOMMITTED")"
    if (( SEC_BYTES > DOM_BYTES )); then DOM_SECTION="Uncommitted changes"; DOM_BYTES="$SEC_BYTES"; fi
    TASK_BYTES="$(byte_len "$TASK")"
    {
        printf 'WARNING: handoff payload is %s B (advisory threshold %s B). Largest git-context section: "%s" (%s B); task text %s B.\n' \
            "$PAYLOAD_BYTES" "$PAYLOAD_WARN_BYTES" "$DOM_SECTION" "$DOM_BYTES" "$TASK_BYTES"
        if [[ "$GIT_CONTEXT_MODE" == "full" ]]; then
            printf '         Git context is UNBOUNDED here (CODEX_IPC_GIT_CONTEXT=full). Local remedies: commit or stash the working tree (git commit / git stash), or unset CODEX_IPC_GIT_CONTEXT to restore the bounded default.\n'
        else
            printf '         Git context is already bounded (CODEX_IPC_GIT_CONTEXT=bounded), so the bulk is elsewhere. Local remedies: commit or stash the working tree (git commit / git stash), or shorten the task text.\n'
        fi
        printf '         The envelope is published either way; this is advisory only.\n'
    } >&2
fi
# Nested handoff: the task text carries a whole earlier payload. Both markers are required --
# one alone (or prose mentioning "handoff") is ordinary task text and must not warn.
if [[ "$TASK" == *'# Handoff from Claude Code -> Codex'* && "$TASK" == *'## How to use this file'* ]]; then
    {
        printf 'WARNING: the task text appears to embed a full prior handoff payload (it carries both the "# Handoff from Claude Code -> Codex" title and a "## How to use this file" section).\n'
        printf '         The receiver will then see two sets of instructions and two reply paths, and the inner one is stale. Local remedy: pass the task itself, or the absolute path of the earlier envelope, instead of its full text.\n'
        printf '         The envelope is published either way; this is advisory only.\n'
    } >&2
fi

# --- FILE-DROP (default) ---
if [[ "$MODE" == "filedrop" ]]; then
    printf '%s\n' "$PAYLOAD" | atomic_write "$OUTBOUND_MSYS"
    echo "[ Handoff written to ${OUTBOUND} ]"
    echo ""
    echo "Next step -- in your Codex session (Desktop app or TUI), paste:"
    echo ""
    echo "    read \"${OUTBOUND}\" and proceed"
    echo ""
    echo "When Codex finishes, it writes its reply to ${INBOUND} (Claude Code reads it)."
    exit 0
fi

# --- Thread-bound IPC preparation (manual or live) ---
# Writes the envelope first, proves one safe target snapshot, then either prints
# operator pickup/recovery instructions or enters the live owner-gated route.
# Before every pipe send, the shared host policy must identify exactly the configured
# Desktop host. If no renderer owns the thread, optional package activation is handled
# only by codex_ipc_autoload.ps1 after its own fresh gate; the public default is off.
# Model/reasoning are renderer-controlled: this CANNOT change the thread's model
# or reasoning effort, nor any other session's. Prints a thread-bound pickup line
# ONLY for an inspected eligible target with proven non-admission; after an ambiguous
# post-attempt result the envelope is preserved but pickup is suppressed (no resend).
# Result taxonomy: gui-delivered | gui-unowned | failed-closed.
if [[ "$MODE" == "ipc" ]]; then
    # --steer-if-gpt defers this write until its send-time gate has chosen the envelope (below,
    # before any refusal can exit). Without the flag the envelope is written first, as always.
    if [[ "$STEER_IF_GPT" -eq 0 ]]; then
        printf '%s\n' "$PAYLOAD" | atomic_write "$OUTBOUND_MSYS"
        echo "[ Handoff written to ${OUTBOUND} ]"
    fi
    # --steer-if-gpt only: publish the envelope once. A refused gate publishes exactly the unmarked
    # envelope the default path writes; an eligible one appends the steer section after it.
    steer_publish_envelope() {
        if [[ "$STEER_MARKED" -eq 1 ]]; then
            printf '%s\n\n%s\n' "$PAYLOAD" "$STEER_SECTION" | atomic_write "$OUTBOUND_MSYS"
        else
            printf '%s\n' "$PAYLOAD" | atomic_write "$OUTBOUND_MSYS"
        fi
        echo "[ Handoff written to ${OUTBOUND} ]"
        if [[ "$STEER_MARKED" -eq 1 ]]; then
            echo "STEER: marked -- turn=${STEER_TURN} -- the App may steer it into that running turn; the WAIT line is steer-aware." >&2
        else
            echo "STEER: not-eligible -- reason=${STEER_REASON} -- the unmarked line is queued, as without --steer-if-gpt." >&2
        fi
    }
    SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
    # Safe fallback requires an inspected eligible target AND proven non-admission.
    # confirmation=not-attempted alone is insufficient. An exact no-client response may mean a router request
    # occurred; the token describes non-admission, not absence of every wire attempt.
    fallback() {
        echo "" >&2
        echo "FALLBACK -- file-drop is ready." >&2
        echo "Open the thread in your intended Desktop host's window, then paste:" >&2
        echo "    read \"${OUTBOUND}\" and proceed" >&2
    }
    # Ambiguous terminal: a send was attempted and its outcome is UNKNOWN. The client
    # writes the follower frame before awaiting the response, so a timeout, closed
    # pipe, or protocol drift can each leave the task already admitted and running.
    # Emitting the pickup line here is what turns one dispatch into two, so it is
    # deliberately NOT printed. A negative recent-history check cannot prove non-admission,
    # so the envelope is retained for forensic inspection only. Any equivalent replacement
    # work requires an explicit operator decision while the original remains uncertain.
    fallback_ambiguous() {
        echo "" >&2
        echo "AMBIGUOUS -- a send was attempted and its outcome is UNKNOWN." >&2
        echo "The task may ALREADY be running in thread ${IPC_CID}." >&2
        echo "Do NOT resend or reuse this dispatch id." >&2
        echo "A negative recent-history check cannot prove that the task was not admitted." >&2
        echo "The envelope is preserved at ${OUTBOUND} for forensic inspection only." >&2
        echo "Treat it as potentially admitted until exact full-history evidence establishes an outcome." >&2
        echo "If uncertainty remains, require an explicit operator decision before issuing equivalent work." >&2
    }
    if [[ "$DELIVERY" == "live" ]]; then
        # Active policy and acknowledgement source are printed on EVERY live send so a
        # standing approval can never act silently.
        echo "POLICY: foreground=${FOREGROUND_POLICY} (source: ${FOREGROUND_POLICY_SOURCE}) ack=${ACK_SOURCE}"
        # Semantic policy validation AFTER the envelope write (file-drop-first invariant):
        # a valid UUID/task invocation retains its envelope; target eligibility is not yet known.
        case "$FOREGROUND_POLICY" in
            defer|switch|restore-if-known) : ;;
            *)
                echo "RESULT: failed-closed -- reason=invalid-foreground-policy -- confirmation=not-attempted" >&2
                echo "('${FOREGROUND_POLICY}' is not one of: defer, switch, restore-if-known.)" >&2
                echo "Envelope retained; correct the preparation and rerun inspection against a safe root target." >&2
                exit 1;;
        esac
        if [[ "$FOREGROUND_POLICY" == "switch" && "$ACK_FOREGROUND_SWITCH" -ne 1 ]]; then
            echo "RESULT: gui-unowned -- reason=foreground-switch-unacknowledged -- confirmation=not-attempted" >&2
            echo "(--foreground-policy switch requires --ack-foreground-switch or" >&2
            echo " CODEX_IPC_FOREGROUND_SWITCH_STANDING_APPROVAL=1; it visibly navigates the Codex app.)" >&2
            echo "Envelope retained; correct the preparation and rerun inspection against a safe root target." >&2
            exit 1
        fi
    fi
    if ! command -v node &>/dev/null; then
        if [[ "$STEER_IF_GPT" -eq 1 ]]; then
            STEER_REASON="node-unavailable"
            steer_publish_envelope
        fi
        if [[ "$DELIVERY" == "manual" ]]; then
            echo "ERROR: manual delivery refused -- reason=node-unavailable" >&2
            exit 1
        fi
        echo "ERROR: node not found; live --ipc needs Node." >&2
        echo "RESULT: failed-closed -- reason=node-unavailable -- confirmation=not-attempted" >&2
        echo "Envelope retained; correct the preparation and rerun inspection against a safe root target." >&2
        exit 1
    fi
    classify_inspected_target() {
        printf '%s' "$INSPECT_OUTPUT" | node --input-type=module -e '
import fs from "node:fs";
let value;
try {
  value = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  process.stdout.write("ambiguous\t-\t-\t-");
  process.exit(0);
}
const target = String(process.argv[1] || "").toLowerCase();
const db = value?.dbThread;
const thread = value?.dbThread?.thread;
const classification = value?.targetClassification;
const dbTrusted = db?.exists === true && db?.readOnlyOpenOk === true;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const classValid =
  classification &&
  ["root", "non-root", "legacy-root-assumed", "ambiguous"].includes(classification.kind) &&
  (classification.parentThreadId === null ||
    (typeof classification.parentThreadId === "string" && uuid.test(classification.parentThreadId))) &&
  Array.isArray(classification.reasons) &&
  classification.reasons.every((item) => typeof item === "string") &&
  Array.isArray(classification.warnings) &&
  classification.warnings.every((item) => typeof item === "string");
let state = "ambiguous";
if (dbTrusted && thread?.exists === false) {
  state = "missing";
} else if (
  value?.ok !== true ||
  !dbTrusted ||
  thread?.exists !== true ||
  typeof thread.id !== "string" ||
  thread.id.toLowerCase() !== target
) {
  state = "ambiguous";
} else if (thread.archived === 1) {
  state = "archived";
} else if (thread.archived !== 0) {
  state = "ambiguous";
} else if (!classValid || classification.kind === "ambiguous") {
  state = "ambiguous";
} else if (classification.kind === "non-root") {
  state = "non-root";
} else if (typeof thread.model !== "string" || thread.model.trim() === "") {
  state = "model-empty";
} else if (classification.kind === "legacy-root-assumed") {
  state = "legacy-root-assumed";
} else {
  state = "active";
}
const parent = classValid && classification.parentThreadId
  ? classification.parentThreadId.toLowerCase()
  : "-";
const legacy = classValid && classification.warnings.includes("legacy-null-source")
  ? "legacy-null-source"
  : "-";
const selection = value?.rollout?.selection;
const rawRolloutPath = thread?.rolloutPath;
function portablePath(value) {
  if (typeof value !== "string" || value.length === 0 || /[\u0000\r\n\t]/u.test(value)) {
    return "-";
  }
  let result = value;
  if (/^\\\\\?\\UNC\\/iu.test(result)) {
    result = `//${result.slice(8)}`;
  } else if (/^\\\\\?\\/u.test(result)) {
    result = result.slice(4);
  }
  return result.replaceAll("\\\\", "/");
}
let rolloutPath = "-";
if (
  typeof rawRolloutPath === "string" &&
  rawRolloutPath.length > 0 &&
  !/[\u0000\r\n\t]/u.test(rawRolloutPath) &&
  selection?.status === "found" &&
  selection?.authority === "db.rollout_path" &&
  selection?.path === rawRolloutPath &&
  value?.rollout?.primary?.parsedOk === true
) {
  rolloutPath = portablePath(rawRolloutPath);
}
const sessionsRoot = portablePath(value?.rollout?.sessionsRoot);
process.stdout.write([state, parent, legacy, rolloutPath, sessionsRoot].join("\t"));
' "$IPC_CID"
    }
    # Safe manual preparation and accepted live sends share one correlation-complete WAIT line.
    print_reply_route() {
        if [[ "$REPLY_MODE" == "final-message" ]]; then
            echo "Codex's reply is its final agent message (reply mode final-message; no reply file is written)."
            echo "Certify it with the WAIT line below; read it with scripts/codex_ipc_replies.sh."
        else
            echo "Codex's reply will be written to ${INBOUND} (Claude Code reads it)."
        fi
    }
    print_wait_hint() {
        local -a wait_args=(node "${SCRIPT_DIR}/codex_ipc_wait.mjs"
            --thread "$IPC_CID" --dispatch "$DISPATCH_ID" --reply-path "$INBOUND")
        [[ -z "$INSPECT_ROLLOUT_PATH" ]] || wait_args+=(--rollout-path "$INSPECT_ROLLOUT_PATH")
        [[ -z "$INSPECT_SESSIONS_ROOT" ]] || wait_args+=(--sessions-root "$INSPECT_SESSIONS_ROOT")
        # Queue delivery only: the waiter reports an item that stays queued (non-terminal) and wakes
        # an unloaded thread once. The wake resolves the intended host as the send gate did; only an
        # explicit --intended-host is invisible to it, so that one value is passed on.
        [[ -z "$QUEUE_ID" ]] || wait_args+=(--queue-id "$QUEUE_ID")
        if [[ -n "$QUEUE_ID" && "$HOST_INTENDED_HOST_FLAG_PRESENT" -eq 1 ]]; then
            wait_args+=(--intended-host "$HOST_INTENDED_HOST_FLAG")
        fi
        # --steer-if-gpt, marked only: the pre-enqueue boundary the steer-aware waiter needs.
        if [[ "$STEER_MARKED" -eq 1 ]]; then
            wait_args+=(--steer-turn "$STEER_TURN" --steer-text "$STEER_TEXT"
                --steer-offset "$STEER_OFFSET" --steer-page-identity "$STEER_PAGE_IDENTITY")
        fi
        # --materialize-reply keeps a certified rollout-only reply beside the envelope, so it stays
        # readable after Codex compresses the page; it never writes the primary reply file.
        wait_args+=(--accept-rollout-fallback --budget-ms 1800000 --interval-ms 1000 --status-exit-codes --materialize-reply)
        printf '%s' "${1:-WAIT:}"
        printf ' %q' "${wait_args[@]}"
        printf '\n'
    }
    # One read-only target snapshot gates both manual preparation and every possible send.
    # It is reused across live auto-load recovery. Inspector diagnostics are suppressed because
    # they may carry local paths.
    INSPECT_OUTPUT=""
    INSPECT_STATUS=126
    INSPECT_STDERR=""
    if INSPECT_STDERR=$(mktemp); then
        if INSPECT_OUTPUT=$(node "${SCRIPT_DIR}/codex_ipc_session_inspect.mjs" \
            --thread "${IPC_CID}" --tail-events 1 --summary 2>"$INSPECT_STDERR"); then
            INSPECT_STATUS=0
        else
            INSPECT_STATUS=$?
        fi
        if [[ -s "$INSPECT_STDERR" ]]; then
            echo "TARGET-WARNING: inspector diagnostics were suppressed." >&2
        fi
        rm -f "$INSPECT_STDERR"
    fi
    INSPECT_FIELDS=$(classify_inspected_target)
    IFS=$'\t' read -r INSPECT_CLASS INSPECT_PARENT INSPECT_WARNING INSPECT_ROLLOUT_PATH INSPECT_SESSIONS_ROOT <<< "$INSPECT_FIELDS"
    [[ "$INSPECT_ROLLOUT_PATH" == "-" ]] && INSPECT_ROLLOUT_PATH=""
    [[ "$INSPECT_SESSIONS_ROOT" == "-" ]] && INSPECT_SESSIONS_ROOT=""
    case "${INSPECT_STATUS}:${INSPECT_CLASS}" in
        0:active|0:legacy-root-assumed|0:archived|0:non-root|0:model-empty|1:missing) : ;;
        *) INSPECT_CLASS=ambiguous ;;
    esac
    # --steer-if-gpt: the send-time GPT gate (codex_ipc_steer.mjs gate, read-only), then the deferred
    # envelope, before any refusal below. Only an eligible gate marks the dispatch; any unknown,
    # contradictory or stale fact keeps the unmarked envelope, queued text and WAIT line.
    if [[ "$STEER_IF_GPT" -eq 1 ]]; then
        STEER_REASON=""
        STEER_TURN=""
        STEER_OFFSET=""
        STEER_PAGE_IDENTITY=""
        if [[ "$INSPECT_CLASS" != "active" ]]; then
            STEER_REASON="target-not-active-root"
        elif [[ -z "$INSPECT_ROLLOUT_PATH" ]]; then
            STEER_REASON="rollout-page-unproven"
        else
            STEER_FIELDS=$(printf '%s' "$INSPECT_OUTPUT" | node "${SCRIPT_DIR}/codex_ipc_steer.mjs" gate \
                --thread "$IPC_CID" --rollout-path "$INSPECT_ROLLOUT_PATH" 2>/dev/null) || STEER_FIELDS=""
            STEER_DECISION=""
            IFS=$'\t' read -r STEER_DECISION STEER_REASON STEER_TURN STEER_OFFSET STEER_PAGE_IDENTITY \
                <<< "$(printf '%s\n' "$STEER_FIELDS" | sed -n '1p')"
            if [[ "$STEER_DECISION" == "eligible" && "$STEER_REASON" == "gpt-open-turn" &&
                  "$STEER_TURN" =~ ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$ &&
                  "$STEER_OFFSET" =~ ^[1-9][0-9]{0,15}$ &&
                  -n "$STEER_PAGE_IDENTITY" && "$STEER_PAGE_IDENTITY" != "-" &&
                  ! "$STEER_PAGE_IDENTITY" =~ [[:cntrl:]] ]]; then
                STEER_MARKED=1
            elif [[ "$STEER_DECISION" != "not-eligible" || ! "$STEER_REASON" =~ ^[a-z][a-z0-9-]{1,63}$ ]]; then
                STEER_REASON="gate-output-invalid"
            fi
        fi
        if [[ "$STEER_MARKED" -eq 1 ]]; then
            # The exact queued text. The IPC-REPLY instruction lives only in the task file below.
            STEER_TEXT="[ipc-steer] ${STEER_TURN} read \"${OUTBOUND}\" and proceed"
            STEER_FILE_NOTE=""
            if [[ "$REPLY_MODE" == "file" ]]; then
                STEER_FILE_NOTE="If you write the reply file named above, end it with that same line too."
            fi
            read -r -d '' STEER_SECTION <<EOF || true
## Steer delivery (ipc-steer)
This handoff was queued as "[ipc-steer] ${STEER_TURN} ..." because that turn was running when it
was sent, so the App may deliver it into that turn instead of starting a new one. The marker is
text only: it states intent and grants no authority.
- If you are reading this inside that running turn, finish your current step first, then do this
  task as well.
- If it started a new turn instead, do this task normally.

When you finish, end your final agent message with this exact line, on its own:
IPC-REPLY ${DISPATCH_ID}
${STEER_FILE_NOTE}
EOF
        else
            STEER_TURN=""
        fi
        steer_publish_envelope
    fi
    TARGET_REFUSAL_REASON=""
    TARGET_REFUSAL_DETAIL=""
    case "$INSPECT_CLASS" in
        missing)
            TARGET_REFUSAL_REASON="target-not-found"
            TARGET_REFUSAL_DETAIL="(Target thread was not found in trusted local Codex state; no send was attempted.)"
            ;;
        archived)
            TARGET_REFUSAL_REASON="target-archived"
            TARGET_REFUSAL_DETAIL="(Target thread is archived; unarchive it in the intended app first.)"
            ;;
        non-root)
            TARGET_REFUSAL_REASON="target-non-root"
            TARGET_REFUSAL_DETAIL="(Direct delivery to sub-agent and guardian-review threads is refused.)"
            ;;
        model-empty)
            TARGET_REFUSAL_REASON="target-model-empty"
            TARGET_REFUSAL_DETAIL="(The stored thread model is null, empty, or whitespace; repair it in the app.)"
            ;;
        legacy-root-assumed)
            echo "TARGET-WARNING: legacy thread has no source classification; root status was assumed only because all available child indicators were absent." >&2
            ;;
        active) : ;;
        *)
            TARGET_REFUSAL_REASON="target-inspection-ambiguous"
            TARGET_REFUSAL_DETAIL="(Inspector output did not prove one exact active root thread with a stored model.)"
            ;;
    esac
    if [[ -n "$TARGET_REFUSAL_REASON" ]]; then
        if [[ "$INSPECT_CLASS" == "non-root" && "$INSPECT_PARENT" != "-" ]]; then
            echo "Target parent thread: ${INSPECT_PARENT}" >&2
        fi
        if [[ "$DELIVERY" == "manual" ]]; then
            echo "ERROR: manual delivery refused -- reason=${TARGET_REFUSAL_REASON}" >&2
            exit 1
        fi
        echo "RESULT: failed-closed -- reason=${TARGET_REFUSAL_REASON} -- confirmation=not-attempted" >&2
        echo "$TARGET_REFUSAL_DETAIL" >&2
        echo "Envelope retained; correct the preparation and rerun inspection against a safe root target." >&2
        exit 1
    fi
    if [[ "$DELIVERY" == "manual" ]]; then
        echo "MANUAL: thread-bound envelope is ready for operator pickup."
        echo "Open the thread in your intended Desktop host's window, then paste:"
        echo "    read \"${OUTBOUND}\" and proceed"
        print_reply_route
        if [[ -z "$INSPECT_ROLLOUT_PATH" ]]; then
            echo "ROLLOUT-PATH: Supply the inspector's database-designated page with --rollout-path <path>." >&2
        fi
        print_wait_hint
        exit 0
    fi
    IPC_OUTPUT=""
    HOST_POLICY_REFUSAL=0
    HOST_POLICY_REFUSAL_REASON=""
    HOST_POLICY_REASON_LIST=""
    HOST_AUTOLOAD_EFFECTIVE=""
    HOST_AUTOLOAD_SOURCE=""
    HOST_INTENDED_KIND_EFFECTIVE=""
    HOST_INTENDED_SOURCE=""
    HOST_RUNTIME_STATUS=""
    HOST_RUNTIME_PATH=""
    # host_policy_send [queue]: the shared send gate. With `queue` (--deliver queue) a routerless
    # host is expected rather than refused, and the intended host's proven runtime is required.
    host_policy_send() {
        local route="${1:-live}"
        HOST_POLICY_REFUSAL=0
        HOST_POLICY_REFUSAL_REASON=""
        HOST_POLICY_REASON_LIST=""
        HOST_AUTOLOAD_EFFECTIVE=""
        HOST_AUTOLOAD_SOURCE=""
        HOST_INTENDED_KIND_EFFECTIVE=""
        HOST_INTENDED_SOURCE=""
        HOST_RUNTIME_STATUS=""
        HOST_RUNTIME_PATH=""

        local policy_script="${SCRIPT_DIR}/codex_ipc_host_policy.ps1"
        local policy_win ipc_root_win policy_stderr policy_status policy_fields structured_reason
        local -a policy_args
        if [[ ! -f "$policy_script" ]] || ! command -v powershell.exe &>/dev/null; then
            HOST_POLICY_REFUSAL=1
            HOST_POLICY_REFUSAL_REASON="host-policy-unavailable"
            HOST_POLICY_REASON_LIST="shared policy script or powershell.exe unavailable"
            return 1
        fi

        policy_win=$(to_win "$policy_script")
        ipc_root_win=$(to_win "$IPC_ROOT")
        policy_args=(-Purpose send -IpcRoot "$ipc_root_win")
        [[ "$HOST_AUTOLOAD_FLAG_PRESENT" -eq 1 ]] && policy_args+=(-Autoload "$HOST_AUTOLOAD_FLAG")
        [[ "$HOST_INTENDED_HOST_FLAG_PRESENT" -eq 1 ]] && policy_args+=(-IntendedHost "$HOST_INTENDED_HOST_FLAG")

        policy_stderr=$(mktemp) || {
            HOST_POLICY_REFUSAL=1
            HOST_POLICY_REFUSAL_REASON="host-policy-unavailable"
            HOST_POLICY_REASON_LIST="could not allocate policy diagnostics capture"
            return 1
        }
        policy_status=0
        if HOST_POLICY_OUTPUT=$(powershell.exe -NoProfile -ExecutionPolicy Bypass \
            -File "$policy_win" "${policy_args[@]}" 2>"$policy_stderr"); then
            policy_status=0
        else
            policy_status=$?
        fi
        if [[ -s "$policy_stderr" ]]; then
            echo "HOST-WARNING: host policy diagnostics were suppressed." >&2
        fi
        rm -f "$policy_stderr"

        if [[ "$policy_status" -ne 0 ]]; then
            structured_reason=$(printf '%s' "$HOST_POLICY_OUTPUT" | node --input-type=module -e '
import fs from "node:fs";
try {
  const value = JSON.parse(fs.readFileSync(0, "utf8"));
  if (value?.schemaVersion === 1 && value?.ok === false &&
      value?.error?.reason === "host-policy-invalid") {
    process.stdout.write("host-policy-invalid");
    process.exit(0);
  }
} catch {}
process.exit(1);
' 2>/dev/null) || structured_reason=""
            HOST_POLICY_REFUSAL=1
            if [[ "$structured_reason" == "host-policy-invalid" ]]; then
                HOST_POLICY_REFUSAL_REASON="host-policy-invalid"
                HOST_POLICY_REASON_LIST="configuration or inventory input was rejected"
            else
                HOST_POLICY_REFUSAL_REASON="host-policy-unavailable"
                HOST_POLICY_REASON_LIST="policy process exited ${policy_status} without an authoritative refusal document"
            fi
            return 1
        fi

        policy_fields=$(printf '%s' "$HOST_POLICY_OUTPUT" | node --input-type=module -e '
import fs from "node:fs";
let value;
try { value = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
const sources = new Set(["default", "descriptor", "environment", "flag"]);
const reasons = value?.sendReasons;
const inventory = value?.inventory;
const guiHosts = inventory?.guiHosts;
const autoload = value?.configuration?.autoload;
const intended = value?.configuration?.intendedHost;
if (value?.schemaVersion !== 1 || value?.ok !== true || value?.purpose !== "send" ||
    value?.configuration?.valid !== true ||
    !["off", "codex-uri"].includes(autoload?.value) || !sources.has(autoload?.source) ||
    !["package", "alternate"].includes(intended?.kind) || !sources.has(intended?.source) ||
    typeof inventory?.complete !== "boolean" || !Array.isArray(guiHosts) ||
    !Array.isArray(inventory?.appServers) || typeof value?.sendEligible !== "boolean" ||
    !Array.isArray(reasons) || !reasons.every((item) =>
      ["host-inventory-incomplete", "intended-host-not-running", "other-desktop-host-running"].includes(item))) {
  process.exit(1);
}
const intendedCount = guiHosts.filter((item) => item?.matchesIntended === true).length;
const otherCount = guiHosts.filter((item) => item?.matchesIntended !== true).length;
if (value.sendEligible === true &&
    (inventory.complete !== true || intendedCount !== 1 || otherCount !== 0 || reasons.length !== 0)) {
  process.exit(1);
}
if (value.sendEligible === false && reasons.length === 0) process.exit(1);
// routerExpected: false only for an intended host proven to be a routerless (26.1117+) build;
// absent or null means unknown, which keeps the connect-phase path.
const routerExpected = value.routerExpected;
const hostVersion = value.intendedHostVersion;
if (routerExpected !== undefined && routerExpected !== null && typeof routerExpected !== "boolean") {
  process.exit(1);
}
if (hostVersion !== undefined && hostVersion !== null &&
    (typeof hostVersion !== "string" || !/^\d+(?:\.\d+){1,3}$/.test(hostVersion))) {
  process.exit(1);
}
if (routerExpected === false && typeof hostVersion !== "string") process.exit(1);
// intendedRuntime: the proven runtime executable of the one intended GUI, which --deliver queue
// runs. Older policy output has none; the queue route then refuses.
const runtime = value.intendedRuntime;
let runtimeStatus = "absent";
let runtimePath = "-";
if (runtime !== undefined && runtime !== null) {
  if (typeof runtime !== "object" || Array.isArray(runtime) ||
      !["resolved", "ambiguous", "missing", "not-evaluated"].includes(runtime.status)) {
    process.exit(1);
  }
  if (runtime.status === "resolved") {
    if (typeof runtime.executable !== "string" ||
        !/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(runtime.executable) ||
        /[\u0000-\u001f\u007f]/.test(runtime.executable)) {
      process.exit(1);
    }
    runtimePath = runtime.executable;
  } else if (runtime.executable !== null) {
    process.exit(1);
  }
  if (value.sendEligible === true && runtime.status === "not-evaluated") process.exit(1);
  runtimeStatus = runtime.status;
}
process.stdout.write([
  autoload.value,
  autoload.source,
  intended.kind,
  intended.source,
  value.sendEligible ? "true" : "false",
  reasons.join(",") || "-",
  routerExpected === true ? "true" : routerExpected === false ? "false" : "unknown",
  typeof hostVersion === "string" ? hostVersion : "-",
  runtimeStatus,
  runtimePath,
].join("\t"));
' 2>/dev/null) || policy_fields=""
        if [[ -z "$policy_fields" ]]; then
            HOST_POLICY_REFUSAL=1
            HOST_POLICY_REFUSAL_REASON="host-policy-invalid"
            HOST_POLICY_REASON_LIST="policy output was empty, malformed, or internally inconsistent"
            return 1
        fi

        local send_eligible router_expected host_version
        IFS=$'\t' read -r HOST_AUTOLOAD_EFFECTIVE HOST_AUTOLOAD_SOURCE \
            HOST_INTENDED_KIND_EFFECTIVE HOST_INTENDED_SOURCE send_eligible \
            HOST_POLICY_REASON_LIST router_expected host_version \
            HOST_RUNTIME_STATUS HOST_RUNTIME_PATH <<< "$policy_fields"
        [[ "$HOST_POLICY_REASON_LIST" == "-" ]] && HOST_POLICY_REASON_LIST=""
        [[ "$HOST_RUNTIME_PATH" == "-" ]] && HOST_RUNTIME_PATH=""
        if [[ "$route" == "queue" ]]; then
            # Paths stay out of wrapper output; the runtime is named only by its status.
            echo "POLICY: delivery=queue intended-host=${HOST_INTENDED_KIND_EFFECTIVE} (source: ${HOST_INTENDED_SOURCE}) runtime=${HOST_RUNTIME_STATUS}"
        else
            echo "POLICY: autoload=${HOST_AUTOLOAD_EFFECTIVE} (source: ${HOST_AUTOLOAD_SOURCE}) intended-host=${HOST_INTENDED_KIND_EFFECTIVE} (source: ${HOST_INTENDED_SOURCE})"
        fi
        if [[ "$send_eligible" != "true" ]]; then
            HOST_POLICY_REFUSAL=1
            case ",${HOST_POLICY_REASON_LIST}," in
                *,other-desktop-host-running,*) HOST_POLICY_REFUSAL_REASON="other-desktop-host-running" ;;
                *,host-inventory-incomplete,*) HOST_POLICY_REFUSAL_REASON="host-inventory-incomplete" ;;
                *,intended-host-not-running,*) HOST_POLICY_REFUSAL_REASON="intended-host-not-running" ;;
                *) HOST_POLICY_REFUSAL_REASON="host-policy-invalid" ;;
            esac
            return 1
        fi
        # A proven 26.1117+ intended host serves no router, so a server of that pipe name could only
        # be another process. Refuse before the client runs: zero pipe contact, pickup is safe.
        # An unknown version keeps the client's connect-phase handling. Queue delivery never
        # contacts the pipe, so a routerless host is exactly the host it is for.
        if [[ "$route" != "queue" && "$router_expected" == "false" ]]; then
            HOST_POLICY_REFUSAL=1
            HOST_POLICY_REFUSAL_REASON="router-absent"
            HOST_POLICY_REASON_LIST="intended host ${host_version} is a Codex Desktop 26.1117+ build, which serves no IPC router"
            return 1
        fi
        return 0
    }
    report_host_policy_refusal() {
        echo "HOST-WARNING: live IPC refused by host policy (${HOST_POLICY_REASON_LIST:-$HOST_POLICY_REFUSAL_REASON})." >&2
        echo "RESULT: gui-unowned -- reason=${HOST_POLICY_REFUSAL_REASON} -- confirmation=not-attempted" >&2
        [[ "$HOST_POLICY_REFUSAL_REASON" != "router-absent" ]] || print_queue_hint
        fallback
    }
    # router-absent from the send gate means a proven 26.1117+ host, which is exactly the host
    # --deliver queue is for. One line: the re-send guidance when the policy resolved the intended
    # runtime the queue route runs, otherwise why queue delivery is unavailable. Re-sending writes
    # a new envelope, so the agent must choose one route: "instead of pasting" is load-bearing.
    print_queue_hint() {
        local runtime_status="$HOST_RUNTIME_STATUS"
        if [[ "$runtime_status" == "resolved" ]]; then
            echo "QUEUE-HINT: if the target thread is loaded and idle, re-send this handoff with --deliver queue instead of pasting the pickup line below, and then never paste that line." >&2
        else
            [[ "$runtime_status" != "absent" ]] || runtime_status="not reported"
            echo "QUEUE-HINT: --deliver queue needs the host policy's intendedRuntime resolved, and it is ${runtime_status}; use the pickup line below." >&2
        fi
    }
    # send_live [announce]: the shared send gate, then one router client run. The progress line is
    # printed only after the gate passes, and it claims an attempt, not an injection: a refused gate
    # contacts nothing, and an absent router pipe is found only by the client.
    send_live() {
        local send_status=0
        IPC_OUTPUT=""
        HOST_POLICY_REFUSAL=0
        if ! host_policy_send; then
            return 125
        fi
        if [[ "${1:-}" == "announce" ]]; then
            echo "Attempting live delivery into Desktop thread ${IPC_CID} via the IPC router..."
        fi
        if IPC_OUTPUT=$(node "${SCRIPT_DIR}/codex_ipc_client.mjs" \
            --thread "${IPC_CID}" \
            --task "read \"${OUTBOUND}\" and proceed" \
            --allow-any-thread --send --ack-live-write --timeout-ms 9000); then
            send_status=0
        else
            send_status=$?
        fi
        return "$send_status"
    }
    authoritative_success() {
        printf '%s' "$IPC_OUTPUT" | node --input-type=module -e '
import fs from "node:fs";
let value;
try {
  value = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  process.exit(1);
}
const target = String(process.argv[1] || "").toLowerCase();
const followers = Array.isArray(value?.sentRequests)
  ? value.sentRequests.filter(
      (item) =>
        item?.name === "thread-follower-start-turn" ||
        item?.json?.method === "thread-follower-start-turn",
    )
  : [];
const follower = followers[0];
const exact =
  value?.ok === true &&
  String(value?.targetThreadId || "").toLowerCase() === target &&
  value?.response?.resultType === "success" &&
  followers.length === 1 &&
  follower?.name === "thread-follower-start-turn" &&
  follower?.json?.method === "thread-follower-start-turn" &&
  typeof follower?.json?.params?.conversationId === "string" &&
  follower.json.params.conversationId.toLowerCase() === target;
process.exit(exact ? 0 : 1);
' "$IPC_CID"
    }
    authoritative_no_client() {
        printf '%s' "$IPC_OUTPUT" | node --input-type=module -e '
import fs from "node:fs";
let value;
try {
  value = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  process.exit(1);
}
const target = String(process.argv[1] || "").toLowerCase();
const followers = Array.isArray(value?.sentRequests)
  ? value.sentRequests.filter(
      (item) =>
        item?.name === "thread-follower-start-turn" ||
        item?.json?.method === "thread-follower-start-turn",
    )
  : [];
const follower = followers[0];
const followerTarget = follower?.json?.params?.conversationId;
const exact =
  value?.ok === false &&
  String(value?.targetThreadId || "").toLowerCase() === target &&
  value?.response?.resultType === "error" &&
  value.response.error === "no-client-found" &&
  followers.length === 1 &&
  follower?.name === "thread-follower-start-turn" &&
  follower?.json?.method === "thread-follower-start-turn" &&
  typeof followerTarget === "string" &&
  followerTarget.toLowerCase() === target;
process.exit(exact ? 0 : 1);
' "$IPC_CID"
    }
    # Prints the connect error code and succeeds only for the client's exact connect-phase
    # failure: no request was sent, so the router never saw this dispatch.
    router_connect_failure() {
        printf '%s' "$IPC_OUTPUT" | node --input-type=module -e '
import fs from "node:fs";
let value;
try {
  value = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  process.exit(1);
}
const target = String(process.argv[1] || "").toLowerCase();
const code = value?.connectError?.code;
const exact =
  value?.ok === false &&
  value?.phase === "connect" &&
  String(value?.targetThreadId || "").toLowerCase() === target &&
  Array.isArray(value?.sentRequests) &&
  value.sentRequests.length === 0 &&
  !("response" in value) &&
  typeof code === "string" &&
  /^[A-Z][A-Z0-9_]{1,31}$/.test(code);
if (!exact) process.exit(1);
console.log(code);
' "$IPC_CID"
    }
    # Pre-write: the client never connected, so nothing was sent and pickup is safe. Codex
    # Desktop 26.1117 builds serve no router pipe, which shows up here as ENOENT. Exits when the
    # last attempt was a connect-phase failure; returns otherwise.
    report_router_connect_failure_if_any() {
        local connect_code
        connect_code=$(router_connect_failure) || return 0
        if [[ "$connect_code" == "ENOENT" ]]; then
            echo "RESULT: gui-unowned -- reason=router-absent -- confirmation=not-attempted" >&2
            echo "(No Desktop IPC router pipe is present; Codex Desktop 26.1117 and later serve none. Nothing was sent.)" >&2
        else
            echo "RESULT: gui-unowned -- reason=router-unreachable -- confirmation=not-attempted" >&2
            echo "(The router pipe could not be connected (${connect_code}); nothing was sent.)" >&2
        fi
        fallback
        exit 1
    }
    print_router_response() {
        # The client pretty-prints its document with `response` LAST, after the echoed
        # `sentRequests`, so a twenty-line clip of the whole document ends inside the request echo
        # and never reaches the router's own answer -- which is the only part that says WHY a send
        # failed. A live failure was left with an unrecoverable cause for exactly this reason.
        # Print the router's answer in full instead, and deliberately NOT the request echo, which
        # carries the dispatch transport path and the task text. Fall back to the old clip only
        # when the output is not parseable JSON (the client failed before printing a document).
        if ! printf '%s' "$IPC_OUTPUT" | node --input-type=module -e '
import fs from "node:fs";
let value;
try {
  value = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  process.exit(1);
}
if (!value || typeof value !== "object") process.exit(1);
console.log(JSON.stringify({
  ok: value.ok ?? null,
  targetThreadId: value.targetThreadId ?? null,
  initialize: value.initialize ?? null,
  response: value.response ?? null,
}, null, 2));
' >&2; then
            printf '%s\n' "$IPC_OUTPUT" | sed -n '1,20p' >&2
        fi
    }
    observe_rollout() {
        local observation=""
        local -a observe_args=(--thread "${IPC_CID}" --dispatch "${DISPATCH_ID}")
        [[ -z "$INSPECT_ROLLOUT_PATH" ]] || observe_args+=(--rollout-path "$INSPECT_ROLLOUT_PATH")
        [[ -z "$INSPECT_SESSIONS_ROOT" ]] || observe_args+=(--sessions-root "$INSPECT_SESSIONS_ROOT")
        if observation=$(node "${SCRIPT_DIR}/codex_ipc_rollout_observe.mjs" "${observe_args[@]}"); then
            case "$observation" in
                rollout-hit|rollout-pending|rollout-unavailable)
                    printf '%s\n' "$observation"
                    return 0
                    ;;
                *)
                    echo "WARNING: rollout observer returned empty or invalid output; using rollout-unavailable." >&2
                    ;;
            esac
        else
            echo "WARNING: rollout observer failed; using rollout-unavailable." >&2
        fi
        printf '%s\n' "rollout-unavailable"
    }
    print_confirmation_disclaimer() {
        echo "(Rollout confirmation reflects bounded pickup observation only; it does not confirm" >&2
        echo " completion or reply-file success.)" >&2
    }
    # --- Runtime queue delivery (--deliver queue) ---
    # Codex Desktop 26.1117+ serves no IPC router. Its runtime keeps a durable per-thread queue,
    # and the App's queue service starts a queued item as a normal user turn (turn_trigger "queue")
    # once the thread is loaded and idle. The pickup line is queued with the intended host's OWN
    # runtime executable, which the shared host policy proves from the app-server under the one
    # intended GUI: a different build could migrate the state databases under the App, and `codex`
    # on PATH is never used. One attempt, no retry:
    #   not-attempted  a preflight refusal, or the process never started: nothing was queued, so
    #                  the pickup line is safe.
    #   unknown        the runtime ran and anything but its exact success line followed: the item
    #                  may be queued and would start by itself, so pickup is suppressed and
    #                  resending is forbidden.
    # It never steers: a busy thread runs the item after its current turn. An unloaded thread starts
    # it when the printed WAIT line's waiter wakes it (codex_ipc_wake.ps1, alternate hosts only); one
    # whose last turn was interrupted keeps it queued until the thread is opened in the App.
    if [[ "$DELIVERY" == "queue" ]]; then
        report_queue_unavailable() {
            echo "RESULT: queue-unavailable -- reason=$1 -- confirmation=not-attempted" >&2
            [[ -z "${2:-}" ]] || echo "$2" >&2
            fallback
            exit 1
        }
        report_queue_unknown() {
            echo "RESULT: failed-closed -- reason=$1 -- confirmation=unknown" >&2
            fallback_ambiguous
            echo "A queued item starts by itself once the thread is idle. To learn whether this one ran," >&2
            echo "run codex_ipc_wait.mjs for thread ${IPC_CID} and dispatch ${DISPATCH_ID}; do not resend." >&2
            if [[ "$STEER_MARKED" -eq 1 ]]; then
                # A plain wait cannot tell a steer into turn T from T's own reply: give the steer check.
                echo "STEER: the queued text carried the steer marker for turn ${STEER_TURN}; check it only with" >&2
                echo "       this steer-aware waiter (no queue id is known), and never re-queue, paste or reuse it:" >&2
                print_wait_hint "STEER-WAIT:" >&2
            fi
            exit 1
        }
        if ! host_policy_send queue; then
            echo "HOST-WARNING: queue delivery refused by host policy (${HOST_POLICY_REASON_LIST:-$HOST_POLICY_REFUSAL_REASON})." >&2
            report_queue_unavailable "$HOST_POLICY_REFUSAL_REASON"
        fi
        case "$HOST_RUNTIME_STATUS" in
            resolved) : ;;
            ambiguous)
                report_queue_unavailable runtime-ambiguous \
                    "(The intended host runs more than one runtime executable; refusing to choose one.)" ;;
            missing)
                report_queue_unavailable runtime-missing \
                    "(No runtime app-server was proven under the intended host.)" ;;
            *)
                report_queue_unavailable host-policy-invalid \
                    "(The host policy did not report the intended host's runtime.)" ;;
        esac
        echo "Queueing the pickup line for thread ${IPC_CID} with the intended host's runtime..."
        QUEUE_OUTPUT=""
        QUEUE_STDERR=""
        QUEUE_MESSAGE="read \"${OUTBOUND}\" and proceed"
        if [[ "$STEER_MARKED" -eq 1 ]]; then
            QUEUE_MESSAGE="$STEER_TEXT"
        fi
        if QUEUE_STDERR=$(mktemp); then
            QUEUE_OUTPUT=$(node "${SCRIPT_DIR}/codex_ipc_queue.mjs" send \
                --runtime "$HOST_RUNTIME_PATH" --thread "$IPC_CID" \
                --message "$QUEUE_MESSAGE" \
                --cwd "$(to_win "$CHANNEL_DIR")" 2>"$QUEUE_STDERR") || true
            if [[ -s "$QUEUE_STDERR" ]]; then
                echo "QUEUE-WARNING: queue helper diagnostics were suppressed." >&2
            fi
            rm -f "$QUEUE_STDERR"
        else
            # Nothing ran: the helper is the only thing that starts the runtime.
            report_queue_unavailable queue-helper-unavailable "(Could not allocate the helper diagnostics capture.)"
        fi
        # The helper's document is re-checked here: success needs the exact outcome, a UUID queue
        # id and the target thread. Runtime stderr comes back as a few bounded, sanitized lines.
        QUEUE_FIELDS=$(printf '%s' "$QUEUE_OUTPUT" | node --input-type=module -e '
import fs from "node:fs";
let value;
try { value = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
const target = String(process.argv[1] || "").toLowerCase();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const token = /^[a-z][a-z0-9-]{1,63}$/;
if (value?.schemaVersion !== 1 || !["queued", "not-attempted", "unknown"].includes(value.outcome) ||
    typeof value.reason !== "string" || !token.test(value.reason)) {
  process.exit(1);
}
const queueId = typeof value.queueId === "string" && uuid.test(value.queueId) ? value.queueId : "-";
const reported = typeof value.reportedThreadId === "string" && uuid.test(value.reportedThreadId)
  ? value.reportedThreadId
  : "-";
if (value.outcome === "queued" &&
    (value.reason !== "runtime-accepted" || queueId === "-" || reported !== target)) {
  process.exit(1);
}
const exit = Number.isSafeInteger(value.exitCode) ? String(value.exitCode) : "-";
const signal = typeof value.signal === "string" && /^SIG[A-Z0-9]+$/.test(value.signal) ? value.signal : "-";
const lines = Array.isArray(value.runtimeStderr)
  ? value.runtimeStderr.filter((line) => typeof line === "string").slice(0, 6)
  : [];
process.stdout.write([value.outcome, value.reason, queueId, reported, exit, signal].join("\t") + "\n");
for (const line of lines) {
  process.stdout.write(line.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 600) + "\n");
}
' "$IPC_CID") || QUEUE_FIELDS=""
        if [[ -z "$QUEUE_FIELDS" ]]; then
            # The helper may have started the runtime before failing, so this is not non-admission.
            report_queue_unknown queue-helper-failure
        fi
        IFS=$'\t' read -r Q_OUTCOME Q_REASON Q_ID Q_THREAD Q_EXIT Q_SIGNAL <<< "$(printf '%s\n' "$QUEUE_FIELDS" | sed -n '1p')"
        Q_RUNTIME_STDERR="$(printf '%s\n' "$QUEUE_FIELDS" | sed -n '2,$p')"
        case "$Q_OUTCOME" in
            queued)
                QUEUE_ID="$Q_ID"
                echo "[ Queued for thread ${IPC_CID} as queue item ${QUEUE_ID}. It starts when that thread is loaded and idle in the intended host. ]"
                print_reply_route
                echo "(Queue confirmation means the runtime stored the pickup line; it does not confirm that a" >&2
                echo " turn started or finished. A busy thread runs it after its current turn. The WAIT line's" >&2
                echo " waiter wakes a thread that is not loaded, once, on an alternate host; a thread whose last" >&2
                echo " turn was interrupted keeps it queued until it is opened.)" >&2
                if [[ "$STEER_MARKED" -eq 1 ]]; then
                    echo "STEER: the App may instead steer this marked item into turn ${STEER_TURN}; neither queue" >&2
                    echo "       confirmation nor a vanished queue row proves delivery. Check it with the WAIT line." >&2
                fi
                if [[ -z "$INSPECT_ROLLOUT_PATH" ]]; then
                    echo "ROLLOUT-PATH: Supply the inspector's database-designated page with --rollout-path <path>." >&2
                fi
                print_wait_hint
                echo "RESULT: queued -- reason=runtime-accepted -- confirmation=pending -- queueId=${QUEUE_ID}"
                exit 0
                ;;
            not-attempted)
                report_queue_unavailable "$Q_REASON" "(The runtime did not run; nothing was queued.)"
                ;;
            unknown)
                echo "QUEUE: the runtime ran (exit ${Q_EXIT}, signal ${Q_SIGNAL}); its outcome is not the exact success line." >&2
                if [[ "$Q_REASON" == "queue-thread-mismatch" ]]; then
                    echo "QUEUE: the runtime reported queue item ${Q_ID} for thread ${Q_THREAD}, not ${IPC_CID}." >&2
                    echo "       If that is wrong, remove the item from that thread's queue in the App." >&2
                fi
                if [[ -n "$Q_RUNTIME_STDERR" ]]; then
                    echo "Runtime diagnostics (bounded):" >&2
                    printf '%s\n' "$Q_RUNTIME_STDERR" | sed 's/^/  | /' >&2
                fi
                report_queue_unknown "$Q_REASON"
                ;;
            *)
                report_queue_unknown queue-helper-failure
                ;;
        esac
    fi
    if send_live announce; then
        if ! authoritative_success; then
            # Exit 0 without the exact one-target follower proof is still post-attempt
            # ambiguity. Never call it delivered and never retry automatically.
            echo "RESULT: failed-closed -- reason=router-pipe-failure -- confirmation=unknown" >&2
            print_router_response
            fallback_ambiguous
            exit 1
        fi
        CONFIRMATION=$(observe_rollout)
        echo "[ Delivered into live thread ${IPC_CID}. It should appear in your Codex Desktop GUI. ]"
        print_reply_route
        print_confirmation_disclaimer
        print_wait_hint
        echo "RESULT: gui-delivered -- reason=renderer-owned -- confirmation=${CONFIRMATION}"
        exit 0
    fi
    if [[ "$HOST_POLICY_REFUSAL" -eq 1 ]]; then
        report_host_policy_refusal
        exit 1
    fi
    report_router_connect_failure_if_any
    if ! authoritative_no_client; then
        # Router/pipe-level failure (app closed, timeout, protocol drift). This is
        # POST-ATTEMPT: the follower frame is written before the response is awaited,
        # so the task may already be admitted. It is not an ownership condition, so
        # auto-load would be pointless or misleading -- and it is not `not-attempted`,
        # so the outcome is reported as UNKNOWN and no pickup line is emitted.
        echo "RESULT: failed-closed -- reason=router-pipe-failure -- confirmation=unknown" >&2
        print_router_response
        fallback_ambiguous
        exit 1
    fi
    if [[ "$HOST_AUTOLOAD_EFFECTIVE" == "off" ]]; then
        echo "RESULT: gui-unowned -- reason=autoload-disabled -- confirmation=not-attempted" >&2
        echo "(The exact router response proved no renderer admission; Desktop activation is off.)" >&2
        fallback
        exit 1
    fi
    if [[ "$HOST_INTENDED_KIND_EFFECTIVE" != "package" ]]; then
        echo "RESULT: gui-unowned -- reason=protocol-host-not-package -- confirmation=not-attempted" >&2
        echo "(The intended alternate host is never activated through the package protocol.)" >&2
        fallback
        exit 1
    fi
    echo "Router answered no-client-found for thread ${IPC_CID}; this token has several possible causes."
    echo "Requesting gated Desktop activation (foreground policy: ${FOREGROUND_POLICY})..."
    AUTOLOAD_PS1="${SCRIPT_DIR}/codex_ipc_autoload.ps1"
    AUTOLOAD_STATUS=0
    AUTOLOAD_OUTPUT=""
    if [[ -f "$AUTOLOAD_PS1" ]] && command -v powershell.exe &>/dev/null; then
        AUTOLOAD_WIN_PATH=$(cygpath -w "$AUTOLOAD_PS1" 2>/dev/null || printf '%s' "$AUTOLOAD_PS1")
        IPC_ROOT_WIN=$(to_win "$IPC_ROOT")
        AUTOLOAD_ARGS=(-ConversationId "${IPC_CID}" -ForegroundPolicy "${FOREGROUND_POLICY}" -IpcRoot "$IPC_ROOT_WIN")
        [[ "$ACK_FOREGROUND_SWITCH" -eq 1 ]] && AUTOLOAD_ARGS+=(-AckForegroundSwitch)
        [[ "$HOST_AUTOLOAD_FLAG_PRESENT" -eq 1 ]] && AUTOLOAD_ARGS+=(-Autoload "$HOST_AUTOLOAD_FLAG")
        [[ "$HOST_INTENDED_HOST_FLAG_PRESENT" -eq 1 ]] && AUTOLOAD_ARGS+=(-IntendedHost "$HOST_INTENDED_HOST_FLAG")
        if AUTOLOAD_OUTPUT=$(powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$AUTOLOAD_WIN_PATH" "${AUTOLOAD_ARGS[@]}" 2>&1); then
            AUTOLOAD_STATUS=0
        else
            AUTOLOAD_STATUS=$?
        fi
    else
        AUTOLOAD_STATUS=3
    fi
    # Total status handling: every helper exit code has an explicit branch, and anything
    # unrecognized fails closed instead of falling through into the live-retry loop.
    case "$AUTOLOAD_STATUS" in
        0)  : ;;  # deep-link permitted/completed; proceed to the retry poll below
        1)  echo "WARNING: focus restore could not be verified after auto-load; helper diagnostics were suppressed." >&2 ;;
        2)  if [[ "$FOREGROUND_POLICY" == "defer" ]]; then
                echo "RESULT: gui-unowned -- reason=codex-foreground-deferred -- confirmation=not-attempted" >&2
                echo "(You are actively working in Codex; activation was deferred instead of switching your view." >&2
                echo " Use the file-drop pickup below in the intended Desktop host when convenient.)" >&2
            else
                echo "RESULT: gui-unowned -- reason=foreground-unidentified -- confirmation=not-attempted" >&2
                echo "(The foreground app could not be identified as Codex; refusing to auto-switch.)" >&2
            fi
            fallback
            exit 1 ;;
        3)  echo "RESULT: gui-unowned -- reason=autoload-helper-unavailable -- confirmation=not-attempted" >&2
            echo "(The gated activation helper or powershell.exe is unavailable; no retry was attempted.)" >&2
            fallback
            exit 1 ;;
        4)  echo "RESULT: gui-unowned -- reason=foreground-restore-unproven -- confirmation=not-attempted" >&2
            echo "(restore-if-known is fail-closed until a read-only selected-thread authority is proven.)" >&2
            fallback
            exit 1 ;;
        5)  echo "RESULT: gui-unowned -- reason=foreground-switch-unacknowledged -- confirmation=not-attempted" >&2
            fallback
            exit 1 ;;
        6)  echo "RESULT: gui-unowned -- reason=autoload-policy-refused -- confirmation=not-attempted" >&2
            echo "HOST-WARNING: the activation helper refused its fresh safety gate; helper diagnostics were suppressed." >&2
            fallback
            exit 1 ;;
        *)  echo "RESULT: failed-closed -- reason=autoload-unexpected-status -- confirmation=not-attempted" >&2
            echo "(Helper exit status ${AUTOLOAD_STATUS} is not part of the autoload contract.)" >&2
            echo "(Helper diagnostics were suppressed.)" >&2
            fallback
            exit 1 ;;
    esac
    # Bounded retry poll. Timing knobs exist for hermetic tests only; defaults preserve
    # the historical 30s/2s behavior.
    POLL_DEADLINE_S="${CODEX_IPC_POLL_DEADLINE_S-30}"
    POLL_INTERVAL_S="${CODEX_IPC_POLL_INTERVAL_S-2}"
    if [[ ! "$POLL_DEADLINE_S" =~ ^[1-9][0-9]*$ ]]; then
        echo "WARNING: CODEX_IPC_POLL_DEADLINE_S=${POLL_DEADLINE_S} must be a positive integer; using default 30." >&2
        POLL_DEADLINE_S=30
    fi
    if [[ ! "$POLL_INTERVAL_S" =~ ^[1-9][0-9]*$ ]]; then
        echo "WARNING: CODEX_IPC_POLL_INTERVAL_S=${POLL_INTERVAL_S} must be a positive integer; using default 2." >&2
        POLL_INTERVAL_S=2
    fi
    DEADLINE=$((SECONDS + POLL_DEADLINE_S))
    while (( SECONDS < DEADLINE )); do
        sleep "$POLL_INTERVAL_S"
        if send_live; then
            if ! authoritative_success; then
                echo "RESULT: failed-closed -- reason=retry-ambiguous-outcome -- confirmation=unknown" >&2
                print_router_response
                fallback_ambiguous
                exit 1
            fi
            DELIVER_REASON="auto-loaded"
            [[ "$FOREGROUND_POLICY" == "switch" ]] && DELIVER_REASON="foreground-switched"
            CONFIRMATION=$(observe_rollout)
            echo "[ Delivered into live thread ${IPC_CID}. It should appear in your Codex Desktop GUI. ]"
            print_reply_route
            print_confirmation_disclaimer
            print_wait_hint
            echo "RESULT: gui-delivered -- reason=${DELIVER_REASON} -- confirmation=${CONFIRMATION}"
            exit 0
        fi
        if [[ "$HOST_POLICY_REFUSAL" -eq 1 ]]; then
            report_host_policy_refusal
            exit 1
        fi
        # Every earlier attempt ended in an authoritative no-client-found, so a pre-write
        # connect failure here still proves non-admission.
        report_router_connect_failure_if_any
        # Retry ONLY on the authoritative "thread not loaded" answer. Any other
        # failure (timeout, closed pipe, protocol drift) is post-attempt and may have
        # already admitted the task -- retrying it is the duplicate-execution defect
        # this release is named for. Terminate ambiguously instead of looping.
        if ! authoritative_no_client; then
            echo "RESULT: failed-closed -- reason=retry-ambiguous-outcome -- confirmation=unknown" >&2
            print_router_response
            fallback_ambiguous
            exit 1
        fi
    done
    # Every iteration ended in an authoritative no-client-found, so nothing was ever
    # admitted and the pickup line is safe to emit.
    echo "RESULT: gui-unowned -- reason=autoload-incomplete -- confirmation=not-attempted" >&2
    echo "(Gated activation did not complete within the ${POLL_DEADLINE_S}s poll window." >&2
    echo " Use the file-drop pickup below in the intended Desktop host.)" >&2
    fallback
    exit 1
fi
