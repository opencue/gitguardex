#!/usr/bin/env bash
# Pre-flight verification gate for gitguardex-managed projects.
#
# Runs in the agent's worktree from `gx branch finish` BEFORE the push
# happens. Returns non-zero to refuse the push so a broken commit
# never reaches the PR / CI / merge funnel.
#
# Auto-detects the project's stack and runs conventional verification:
#   - Node/pnpm:   pnpm typecheck && pnpm lint && pnpm test (each only
#                  if the script exists in package.json)
#   - Node/npm:    npm test (only if defined)
#   - Rust:        cargo check
#   - Python:      ruff check (only if ruff is installed)
#
# Override per-project by replacing this file (delete the symlink under
# scripts/agent-preflight.sh and write your own).
#
# Skip a single run with `gx branch finish --no-preflight`.

set -euo pipefail

repo_root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
if [[ "${1:-}" == "--guardex-capabilities" ]]; then
  printf '%s\n' 'guardex-target-worktree-v1'
  exit 0
fi
if [[ "${1:-}" == "--guardex-target-worktree" ]]; then
  if [[ "$#" -ne 2 || -z "$2" ]]; then
    echo "[agent-preflight] --guardex-target-worktree requires exactly one path." >&2
    exit 1
  fi
  GUARDEX_PREFLIGHT_TARGET_WORKTREE="$2"
fi
if [[ -n "${GUARDEX_PREFLIGHT_TARGET_WORKTREE:-}" ]]; then
  repo_root="$(cd "$GUARDEX_PREFLIGHT_TARGET_WORKTREE" 2>/dev/null && pwd -P)" || {
    echo "[agent-preflight] Invalid GUARDEX_PREFLIGHT_TARGET_WORKTREE." >&2
    exit 1
  }
  target_git_root="$(git -C "$repo_root" rev-parse --show-toplevel 2>/dev/null || true)"
  if [[ -z "$target_git_root" || "$(cd "$target_git_root" && pwd -P)" != "$repo_root" ]]; then
    echo "[agent-preflight] Target is not a Git worktree root: $repo_root" >&2
    exit 1
  fi
fi
cd "$repo_root"

ran=0        # steps that PASSED
attempted=0  # steps that RAN (pass or fail) — drives stack detection
fail=0
# Quiet by default: a green `npm test` run can be hundreds of lines of TAP that
# floods the agent's context on every `gx branch finish`. Capture each step's
# output, print a one-line summary on success, and surface only the tail on
# failure (where it is actually useful). Stream full output live with
# GUARDEX_PREFLIGHT_VERBOSE=1.
GUARDEX_PREFLIGHT_FAIL_TAIL="${GUARDEX_PREFLIGHT_FAIL_TAIL:-40}"
run_verification_command() {
  env \
    -u ALLOW_BASH_ON_NON_AGENT_BRANCH \
    -u ALLOW_CODE_EDIT_ON_PROTECTED_BRANCH \
    -u ALLOW_CODE_EDIT_ON_PRIMARY_WORKTREE \
    -u ALLOW_COMMIT_ON_PROTECTED_BRANCH \
    -u ALLOW_PUSH_ON_PROTECTED_BRANCH \
    -u GUARDEX_CLI_ENTRY \
    -u GUARDEX_NODE_BIN \
    -u GUARDEX_FINISH_ACTIVE_CWD \
    -u GUARDEX_FINISH_CHECKLIST \
    -u GUARDEX_FINISH_GATE_DONE \
    -u GUARDEX_FINISH_REVIEWED_HEAD \
    -u GUARDEX_FINISH_REVIEWED_BASE \
    -u GUARDEX_FINISH_REQUIRE_PREFLIGHT \
    -u GUARDEX_PREFLIGHT_TARGET_WORKTREE \
    -u GUARDEX_FINISH_EVENT_FILE \
    -u GUARDEX_FINISH_RUN_ID \
    -u GUARDEX_FINISH_EVENT_BRANCH \
    -u GUARDEX_FINISH_EVENT_BASE \
    "$@"
}

summarize_failed_tests() {
  node -e '
    const fs = require("node:fs");
    const { stripVTControlCharacters } = require("node:util");
    const results = [];
    let streamStart = 0;
    let hasTapMarker = false;
    let bailedOut = false;
    let plannedResults = null;
    let completedPlan = null;
    let topLevelResults = 0;
    const plannedNumbers = new Set();
    let numberedResults = 0;
    let sequentialResults = true;
    let lastResult = null;
    let diagnosticIndent = null;
    let diagnosticFieldIndent = null;
    let hasSubtestMarker = false;
    // Node TAP indents direct subtest output four spaces past its marker.
    const subtestIndent = 4;
    const pendingSubtests = new Map();
    const closeSubtests = (depth) => {
      for (const markerDepth of pendingSubtests.keys()) {
        if (markerDepth >= depth) pendingSubtests.delete(markerDepth);
      }
    };
    const nestedResults = new Map();
    // A nested plan can validate a child even when the reporter never emits its parent result.
    const hasSubtestPlanEvidence = (result) =>
      result.scope?.hasSubtestPlan || result.validatedBySubtestPlan;
    const hasSubtestEvidence = () => hasSubtestMarker && results.slice(streamStart).some(
      (result, index, stream) => result.matchesSubtest || (result.markerDepth >= 0 &&
        ((result.closedAt === undefined && stream[index + 1]?.depth === 0) || hasSubtestPlanEvidence(result)))
    );
    const clearChildren = (depth) => {
      for (const nestedDepth of nestedResults.keys()) {
        if (nestedDepth > depth) nestedResults.delete(nestedDepth);
      }
    };
    const isChild = (result, depth) =>
      result.depth > depth && (result.closedAt ?? Infinity) > depth;
    const closeChildResults = (depth) => {
      for (let i = results.length - 1; i >= streamStart && isChild(results[i], depth); i--) {
        const result = results[i];
        if (result.markerDepth >= depth || hasSubtestPlanEvidence(result)) result.closedAt = depth;
      }
    };
    const discardNestedOrphans = (depth, scope) => {
      // Check the whole scope: an orphan can precede a later direct sibling.
      let parent;
      for (let i = results.length - 1; i >= streamStart && results[i].depth >= depth; i--) {
        const result = results[i];
        if (result.depth === depth) {
          if (result.scope !== scope) break;
          parent = result;
          continue;
        }
        const attached = parent && isChild(result, depth) && (
          result.markerDepth >= depth || result.scope?.size !== undefined ||
          parent.failureType === "subtestsFailed"
        );
        const interrupted = result.markerDepth === depth || hasSubtestPlanEvidence(result);
        if (!attached) {
          if (scope.numbers.size >= scope.size || !interrupted) {
            results.splice(i, 1);
          } else if (scope.hasSubtestPlan) {
            result.validatedBySubtestPlan = true;
          }
        }
      }
    };
    const discardUnownedTail = () => {
      // Unowned indented results need a subtest marker.
      for (let i = results.length - 1; i >= streamStart && results[i].depth > 0; i--) {
        if (results[i].markerDepth < 0) results.splice(i, 1);
      }
    };
    const discardUnconfirmedStream = () => {
      const subtestEvidence = hasSubtestEvidence();
      if ((completedPlan !== null && !subtestEvidence) ||
          (!hasTapMarker && (!sequentialResults || (numberedResults < 2 && !subtestEvidence)))) {
        results.length = streamStart;
      }
    };
    for (const line of fs.readFileSync(0, "utf8").split("\n")) {
      const text = stripVTControlCharacters(line).trimEnd();
      if (/^TAP version (?:13|14)$/.test(text)) {
        if (!bailedOut) discardUnconfirmedStream();
        discardUnownedTail();
        hasTapMarker = true;
        bailedOut = false;
        plannedResults = null;
        completedPlan = null;
        streamStart = results.length;
        topLevelResults = 0;
        numberedResults = 0;
        sequentialResults = true;
        lastResult = null;
        diagnosticIndent = null;
        hasSubtestMarker = false;
        pendingSubtests.clear();
        nestedResults.clear();
        plannedNumbers.clear();
        continue;
      }
      if (diagnosticIndent !== null) {
        if (text === diagnosticIndent + "...") {
          diagnosticIndent = null;
          lastResult = null;
          continue;
        }
        if (!text || text.startsWith(diagnosticIndent)) {
          const field = text.slice(diagnosticIndent.length).match(/^([ \t]*)([^# \t].*)$/);
          if (field) {
            diagnosticFieldIndent ??= field[1];
            if (field[1] === diagnosticFieldIndent) {
              const failureType = field[2]
                .match(/^(["\x27]?)failureType\1[ \t]*:[ \t]+(["\x27]?)(subtestsFailed|cancelledByParent)\2(?:[ \t]+#.*)?$/)?.[3];
              if (failureType) lastResult.failureType = failureType;
            }
          }
          continue;
        }
        diagnosticIndent = null;
        lastResult = null;
      }
      const diagnostic = text.match(/^([ \t]+)---$/);
      if (diagnostic && lastResult && diagnostic[1].length > lastResult.depth) {
        diagnosticIndent = diagnostic[1];
        diagnosticFieldIndent = null;
        continue;
      }
      // Only a diagnostic immediately following a result can belong to it.
      lastResult = null;
      if (/^[ \t]*Bail out!/i.test(text)) {
        // A bailout can precede both the enclosing subtest result and the plan.
        const hasInterruptedChild = results.slice(streamStart).some(
          (result) => result.markerDepth >= 0 && isChild(result, 0)
        );
        if (!hasTapMarker && !hasSubtestEvidence() && !hasInterruptedChild &&
            (!sequentialResults || topLevelResults === 0)) {
          results.length = streamStart;
        }
        discardUnownedTail();
        bailedOut = true;
        streamStart = results.length;
        hasTapMarker = false;
        plannedResults = null;
        completedPlan = null;
        topLevelResults = 0;
        numberedResults = 0;
        sequentialResults = true;
        hasSubtestMarker = false;
        pendingSubtests.clear();
        nestedResults.clear();
        continue;
      }
      const subtest = text.match(/^([ \t]*)# Subtest: (.+)$/s);
      if (subtest) {
        const depth = subtest[1].length;
        if (depth && !pendingSubtests.has(depth - subtestIndent)) continue;
        closeSubtests(depth);
        pendingSubtests.set(depth, subtest[2].trim());
        if (!subtest[1]) {
          discardUnownedTail();
          if (plannedResults !== null && topLevelResults >= plannedResults) {
            streamStart = results.length;
            hasTapMarker = false;
            plannedResults = null;
            completedPlan = "leading";
            topLevelResults = 0;
            numberedResults = 0;
            sequentialResults = true;
          }
          hasSubtestMarker = true;
        }
        // A new sibling cannot own results from a previous marked subtest, even without its plan.
        closeChildResults(depth);
        clearChildren(depth);
        continue;
      }
      const nestedPlan = text.match(/^([ \t]+)1\.\.(\d+)(?:[ \t]+#.*)?$/);
      if (nestedPlan) {
        const depth = nestedPlan[1].length;
        const markerDepth = Math.max(-1, ...Array.from(pendingSubtests.keys()).filter((marker) => marker < depth));
        if (markerDepth >= 0 && depth !== markerDepth + subtestIndent) continue;
        const scope = nestedResults.get(depth) ?? { numbers: new Set() };
        if (scope.size !== undefined) continue;
        clearChildren(depth);
        scope.size = Number(nestedPlan[2]);
        scope.hasSubtestPlan = markerDepth >= 0;
        // A trailing plan can invalidate already buffered results and their children.
        for (let i = results.length - 1; i >= streamStart && results[i].depth >= depth; i--) {
          const result = results[i];
          if (result.depth > depth) continue;
          if (result.scope !== scope) break;
          if (result.testNumber >= 1 && result.testNumber <= scope.size) continue;
          let start = i;
          while (start > streamStart && isChild(results[start - 1], depth)) start--;
          results.splice(start, i - start + 1);
          scope.numbers.delete(result.testNumber);
          i = start;
        }
        discardNestedOrphans(depth, scope);
        nestedResults.set(depth, scope);
        continue;
      }
      const plan = text.match(/^1\.\.(\d+)(?:[ \t]+#.*)?$/);
      const match = text.match(/^([ \t]*)(not ok|ok)(?:[ \t]+(.*))?$/s);
      const number = match?.[3]?.match(/^\d+(?:[ \t]+|$)/)?.[0] ?? "";
      if (bailedOut) {
        // A plan or a result starting a new sequence can begin a headerless stream.
        if (!plan && (!match || (match[1] && !hasSubtestMarker) || (number && Number(number) !== 1))) {
          continue;
        }
        bailedOut = false;
      }
      if (plan) {
        clearChildren(0);
        pendingSubtests.clear();
        // A stream with a leading plan already has its plan.
        if (plannedResults !== null) {
          streamStart = results.length;
          topLevelResults = 0;
        }
        const planSize = Number(plan[1]);
        let trailingPlan = false;
        // A skip-all plan cannot validate earlier result-shaped logs.
        if (planSize > 0 && results.length > streamStart) {
          const seen = new Set();
          const orphans = new Set();
          let sequentialSlots = true;
          let start = streamStart;
          let kept = streamStart;
          // A valid parent slot does not validate indented logs.
          for (let i = streamStart; i < results.length; i++) {
            const { depth, testNumber } = results[i];
            if (depth > 0) continue;
            const slot = testNumber ?? seen.size + 1;
            const validSlot = slot >= 1 && slot <= planSize && !seen.has(slot);
            for (let child = start; child < i; child++) {
              const result = results[child];
              if (!isChild(result, depth)) {
                // A closed child has no parent slot in this plan.
                orphans.add(result);
                results[kept++] = result;
              } else if (validSlot && result.markerDepth >= depth) {
                results[kept++] = result;
              }
            }
            if (validSlot) {
              if (slot !== seen.size + 1) sequentialSlots = false;
              seen.add(slot);
              results[kept++] = results[i];
            }
            start = i + 1;
          }
          // A nested plan or sibling marker can confirm a subtest whose parent result is missing.
          const tailStart = kept;
          for (let i = start; seen.size < planSize && i < results.length; i++) {
            const result = results[i];
            if (hasSubtestPlanEvidence(result) || (result.markerDepth === 0 && result.closedAt === 0)) {
              results[kept++] = result;
            }
          }
          const hasInterruptedSubtest = kept > tailStart;
          results.length = kept;
          if (seen.size === planSize && orphans.size) {
            kept = streamStart;
            for (let i = streamStart; i < results.length; i++) {
              if (!orphans.has(results[i])) results[kept++] = results[i];
            }
            results.length = kept;
          }
          // Infer plan placement from validated results. Headerless follow-up streams need
          // corroborating subtest evidence or a full sequence of valid slots.
          trailingPlan = hasInterruptedSubtest || hasSubtestEvidence() || (seen.size > 0 &&
            (hasTapMarker || (sequentialSlots && (seen.size === planSize || completedPlan === null))));
        }
        if (!trailingPlan) results.length = streamStart;
        hasTapMarker = true;
        completedPlan = trailingPlan || planSize === 0 ? "trailing" : null;
        // A trailing or empty plan ends this stream. The next one may omit its header.
        if (trailingPlan || planSize === 0) {
          streamStart = results.length;
          hasTapMarker = false;
          plannedResults = null;
          hasSubtestMarker = false;
        } else {
          plannedResults = planSize;
          plannedNumbers.clear();
        }
        topLevelResults = 0;
        numberedResults = 0;
        sequentialResults = true;
        continue;
      }
      if (!match) continue;
      const [, indent, status, description = ""] = match;
      // Rejected results still own their diagnostic blocks.
      const depth = indent.length;
      const markerDepth = Math.max(-1, ...Array.from(pendingSubtests.keys()).filter((marker) => marker < depth));
      const subtestName = pendingSubtests.get(depth);
      const name = description.slice(number.length).replace(/^-(?:[ \t]+|$)/, "");
      const markerName = name.replace(/[ \t]+#[ \t]*(?:TODO|SKIP)(?:[ \t].*)?$/i, "").trim();
      lastResult = { depth, markerDepth };
      if (markerDepth >= 0 && depth !== markerDepth + subtestIndent) continue;
      if (subtestName !== undefined && markerName !== subtestName) closeChildResults(depth);
      clearChildren(depth);
      closeSubtests(depth);
      if (plannedResults !== null && topLevelResults >= plannedResults) {
        if (indent || (number && Number(number) !== 1)) continue;
        // A new top-level sequence needs a matching trailing plan or bailout.
        streamStart = results.length;
        hasTapMarker = false;
        plannedResults = null;
        completedPlan = "leading";
        topLevelResults = 0;
        numberedResults = 0;
        sequentialResults = true;
      }
      if (indent) {
        if (Array.from(nestedResults).some(([parentDepth, scope]) =>
          parentDepth < depth && scope.size !== undefined &&
          (scope.numbers.size >= scope.size ||
            (scope.hasSubtestPlan && lastResult.markerDepth < parentDepth))
        )) continue;
        const scope = nestedResults.get(depth) ?? { numbers: new Set() };
        let testNumber = number ? Number(number) : scope.numbers.size + 1;
        if (!number && scope.size === undefined) {
          // A number beyond a trailing plan must not occupy an implicit slot.
          testNumber = scope.nextImplicitNumber ?? 1;
          while (scope.numbers.has(testNumber)) testNumber++;
          scope.nextImplicitNumber = testNumber + 1;
        }
        if (scope.numbers.has(testNumber) ||
            (scope.size !== undefined && (testNumber < 1 || testNumber > scope.size))) {
          while (results.length > streamStart && isChild(results.at(-1), depth)) results.pop();
          continue;
        }
        scope.numbers.add(testNumber);
        nestedResults.set(depth, scope);
        lastResult.scope = scope;
        lastResult.testNumber = testNumber;
        lastResult.validatedBySubtestPlan = nestedResults.get(markerDepth)?.hasSubtestPlan;
      } else {
        const testNumber = number ? Number(number) : topLevelResults + 1;
        if (plannedResults !== null || hasTapMarker) {
          // A trailing plan can recalculate implicit slots after rejecting out-of-range results.
          if ((plannedResults !== null && (testNumber < 1 || testNumber > plannedResults)) ||
              ((plannedResults !== null || number) && plannedNumbers.has(testNumber))) {
            while (results.length > streamStart && isChild(results.at(-1), depth)) results.pop();
            continue;
          }
          if (plannedResults !== null || number || sequentialResults) plannedNumbers.add(testNumber);
        }
        discardUnownedTail();
        lastResult.testNumber = number ? testNumber : null;
        topLevelResults += 1;
        if (topLevelResults === plannedResults) {
          // A complete plan excludes closed subtests with no enclosing result.
          let kept = streamStart;
          for (let i = streamStart; i < results.length; i++) {
            if (results[i].depth === 0 || isChild(results[i], 0)) results[kept++] = results[i];
          }
          results.length = kept;
          hasSubtestMarker = false;
        }
        if (number) numberedResults += 1;
        if (testNumber !== topLevelResults) sequentialResults = false;
      }
      lastResult.matchesSubtest = markerName === subtestName;
      const expected = /(?:^|[ \t])#[ \t]*(?:TODO|SKIP)(?:[ \t]|$)/i.test(name);
      // The result for an enclosing TAP subtest follows its children.
      if (expected) {
        while (results.length > streamStart && isChild(results.at(-1), depth)) results.pop();
      }
      const printableName = name.replace(/\\([\\#])/g, "$1").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
      const failedName = status === "not ok" && !expected
        ? printableName || (number ? "TAP test #" + number.trim() : "Unnamed TAP test")
        : "";
      const failedChildren = [];
      if (failedName) {
        for (let i = results.length - 1; i >= streamStart && isChild(results[i], depth); i--) {
          if (results[i].name) failedChildren.push(results[i]);
        }
      }
      lastResult.name = failedName;
      lastResult.failedChildren = failedChildren;
      results.push(lastResult);
      const scope = lastResult.scope;
      if (scope?.hasSubtestPlan && scope.numbers.size === scope.size) {
        discardNestedOrphans(depth, scope);
      }
    }
    discardUnconfirmedStream();
    discardUnownedTail();
    // Suppress a wrapper only when the reporter explicitly classified it as an aggregate.
    const retained = new Set(results);
    const names = results.filter(({ name, failedChildren, failureType }) => (
      name && !(failureType === "subtestsFailed" && failedChildren.some((child) => retained.has(child)))
    )).sort((a, b) => (
      Number(a.failureType === "cancelledByParent") - Number(b.failureType === "cancelledByParent")
    )).map(result => result.name);
    if (!names.length) process.exit(0);
    const failedTests = names.slice(0, 4).map(name => {
      const characters = Array.from(name);
      return characters.length > 160 ? characters.slice(0, 159).join("") + "…" : name;
    });
    const omitted = names.length - failedTests.length;
    const detail = "Failed tests: " + failedTests.join("; ") + (omitted ? " (+" + omitted + " more)" : "");
    console.error("[agent-preflight] " + detail);

    // Supplemental diagnostics only: the parent still records the gate outcome.
    const { GUARDEX_FINISH_EVENT_FILE: file, GUARDEX_FINISH_RUN_ID: runId,
      GUARDEX_FINISH_EVENT_BRANCH: branch, GUARDEX_FINISH_EVENT_BASE: baseBranch } = process.env;
    if (!file || !runId) process.exit(0);
    try {
      const { O_WRONLY, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
      const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_NOFOLLOW | O_NONBLOCK);
      try {
        if (fs.fstatSync(fd).isFile()) {
          fs.writeFileSync(fd, Buffer.from(JSON.stringify({
            schemaVersion: 1, runId, timestamp: new Date().toISOString(), branch, baseBranch,
            stage: "preflight", state: "failed", index: 2, total: 8, label: "Local preflight",
            kind: "preflight-test-summary", detail, failedTests, omitted,
          }) + "\n"));
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // A missing event stream must not change the result of the check.
    }
  '
}

run_step() {
  local label="$1"
  shift
  echo "[agent-preflight] -> $label"
  attempted=$((attempted + 1))
  if [[ "${GUARDEX_PREFLIGHT_VERBOSE:-0}" == "1" ]]; then
    if run_verification_command "$@"; then
      ran=$((ran + 1))
      echo "[agent-preflight]    ok"
    else
      echo "[agent-preflight] FAIL: $label" >&2
      fail=1
    fi
    return 0
  fi
  local out rc
  # `if` keeps `set -e` from aborting on a failing step before we capture rc.
  if out="$(run_verification_command "$@" 2>&1)"; then
    rc=0
  else
    rc=$?
  fi
  if [[ "$rc" -eq 0 ]]; then
    ran=$((ran + 1))
    echo "[agent-preflight]    ok ($(printf '%s\n' "$out" | wc -l | tr -d ' ') lines suppressed; GUARDEX_PREFLIGHT_VERBOSE=1 to show)"
  else
    echo "[agent-preflight] FAIL: $label (exit $rc) — last ${GUARDEX_PREFLIGHT_FAIL_TAIL} lines:" >&2
    printf '%s\n' "$out" | tail -n "$GUARDEX_PREFLIGHT_FAIL_TAIL" >&2
    if [[ "$label" == *" test" ]] && command -v node >/dev/null 2>&1; then
      printf '%s\n' "$out" | summarize_failed_tests || true
    fi
    fail=1
  fi
}

has_package_script() {
  local script_name="$1"
  [[ -f package.json ]] || return 1
  grep -E "\"${script_name}\"\\s*:" package.json >/dev/null 2>&1
}

# Node detection
if [[ -f package.json ]]; then
  pkg_manager=""
  if command -v pnpm >/dev/null 2>&1 && [[ -f pnpm-lock.yaml ]]; then
    pkg_manager="pnpm"
  elif command -v npm >/dev/null 2>&1 && [[ -f package-lock.json ]]; then
    pkg_manager="npm"
  fi

  case "$pkg_manager" in
    pnpm)
      has_package_script typecheck && run_step "pnpm typecheck" pnpm typecheck
      has_package_script lint && run_step "pnpm lint" pnpm lint
      has_package_script test && run_step "pnpm test" pnpm test
      ;;
    npm)
      has_package_script test && run_step "npm test" npm test
      ;;
  esac
fi

# Rust detection
if [[ -f Cargo.toml ]] && command -v cargo >/dev/null 2>&1; then
  run_step "cargo check" cargo check --quiet
fi

# Python detection (ruff if available; pytest is too project-specific to default)
if [[ -f pyproject.toml ]] && command -v ruff >/dev/null 2>&1; then
  run_step "ruff check" ruff check .
fi

if [[ "$attempted" -eq 0 ]]; then
  echo "[agent-preflight] No recognized project stack detected; skipping checks." >&2
  exit 0
fi

if [[ "$fail" -ne 0 ]]; then
  echo "[agent-preflight] Verification failed; refusing push." >&2
  echo "[agent-preflight] Fix the issues, or re-run with: gx branch finish --no-preflight ..." >&2
  exit 1
fi

echo "[agent-preflight] ${ran} step(s) passed."
exit 0
