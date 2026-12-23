#!/usr/bin/env python3
"""Per-file lock registry for concurrent agent branches.

Locks are scoped by *owner identity* = (branch, agent). The agent dimension is
optional: pass `--agent <id>` or set GUARDEX_AGENT_ID. It exists so that two
agents sharing ONE worktree (and therefore one branch) can still hold distinct
claims against each other — without it the owner is the branch alone, so
same-branch agents never conflict and silently overwrite each other. When no
agent identity is supplied anywhere, behavior is byte-identical to branch-only
locking (every identity collapses to (branch, "")).

Usage examples:
  gx locks claim --branch agent/a path/to/file1 path/to/file2
  gx locks claim --branch agent/a --agent alice path/to/file1
  gx locks claim --branch agent/a --allow-delete path/to/obsolete-file
  gx locks allow-delete --branch agent/a path/to/obsolete-file
  gx locks validate --branch agent/a --agent alice --staged
  gx locks release --branch agent/a
"""

from __future__ import annotations

import argparse
import errno
import hashlib
import json
import math
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from threading import Thread
from typing import Any, Callable, TypeVar
from uuid import uuid4

try:
    import fcntl
except ImportError:  # non-POSIX (e.g. Windows): cross-worktree locking degrades to best-effort
    fcntl = None


LOCK_FILE_RELATIVE = Path('.omx/state/agent-file-locks.json')
AGENT_ID_ENV = 'GUARDEX_AGENT_ID'
PANE_ID_ENV = 'TMUX_PANE'
CRITICAL_GUARDRAIL_PATHS = {
    'AGENTS.md',
    '.githooks/pre-commit',
    '.githooks/pre-push',
    '.githooks/post-merge',
    '.githooks/post-checkout',
    'scripts/guardex-env.sh',
}
ALLOW_GUARDRAIL_DELETE_ENV = 'AGENT_ALLOW_GUARDRAIL_DELETE'
LOCK_TTL_HOURS_ENV = 'GUARDEX_LOCK_TTL_HOURS'
LOCK_NOW_EPOCH_ENV = 'GUARDEX_LOCK_NOW_EPOCH'
# Generous default so an active long-running lane is never reaped; `reap` is an
# explicit, opt-in maintenance command, not an automatic background sweep.
DEFAULT_LOCK_TTL_HOURS = 168.0  # 7 days
CLAIM_CONTENT_TIMEOUT = 5.0
ADAPTIVE_SESSION_LEASE_SECONDS_ENV = 'GUARDEX_ADAPTIVE_SESSION_LEASE_SEC'
DEFAULT_ADAPTIVE_SESSION_LEASE_SECONDS = 900.0
# Override the `gh` binary path for testing or non-PATH installations.
LOCK_GH_BIN_ENV = 'GUARDEX_GH_BIN'
# Set to '0' to disable the gh/merge-base merged-branch check entirely.
LOCK_MERGED_CHECK_ENV = 'GUARDEX_LOCK_MERGED_CHECK'
SESSION_ENV = {'codex': 'CODEX_THREAD_ID', 'claude': 'CLAUDE_CODE_SESSION_ID'}


@dataclass
class LockEntry:
    branch: str
    claimed_at: str
    allow_delete: bool = False
    agent: str = ''
    pane: str = ''


@dataclass
class SessionReleaseInputs:
    config: str
    attrs: str
    metadata_stamps: dict[Path, tuple[int, int, int, int, int] | None]


class LockError(Exception):
    pass


class ClaimWorktreeUnavailable(LockError):
    pass


class ClaimWorktreeMoved(LockError):
    pass


@dataclass
class ClaimConflict(Exception):
    conflicts: list[tuple[str, dict[str, Any]]]
    agent: str
    stale: bool


def run_git(args: list[str], cwd: Path, *, env: dict[str, str] | None = None,
            stdin: str | None = None, timeout: float | None = None, path_output: bool = False) -> str:
    result = subprocess.run(
        ['git', *args],
        cwd=str(cwd),
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        input=None if stdin is None else os.fsencode(stdin),
        timeout=timeout,
    )
    if result.returncode != 0:
        raise LockError(os.fsdecode(result.stderr).strip() or f"git {' '.join(args)} failed")
    # Binary subprocess I/O preserves literal carriage returns in NUL-delimited paths.
    output = os.fsdecode(result.stdout)
    return output.removesuffix('\n') if path_output else output.strip()


def resolve_repo_root() -> Path:
    output = run_git(['rev-parse', '--show-toplevel'], cwd=Path.cwd(), path_output=True)
    return Path(output).resolve()


def normalize_repo_path(repo_root: Path, raw_path: str) -> str:
    joined = Path(raw_path)
    abs_path = joined if joined.is_absolute() else (repo_root / joined)
    normalized_abs = Path(os.path.normpath(str(abs_path)))
    try:
        relative = normalized_abs.relative_to(repo_root)
    except ValueError as exc:
        raise LockError(f"Path is outside repository: {raw_path}") from exc
    return relative.as_posix()


def lock_file_path(repo_root: Path) -> Path:
    return repo_root / LOCK_FILE_RELATIVE


def resolve_agent(args: argparse.Namespace) -> str:
    """Owner agent id: explicit --agent wins, else GUARDEX_AGENT_ID, else ''.

    Empty string means "no agent identity" — the legacy branch-only owner.
    """
    value = getattr(args, 'agent', None)
    if not value:
        value = os.environ.get(AGENT_ID_ENV, '')
    return (value or '').strip()


def resolve_session_id() -> str:
    return (
        os.environ.get('CODEX_THREAD_ID')
        or os.environ.get('OMX_SESSION_ID')
        or os.environ.get('CLAUDE_CODE_SESSION_ID')
        or ''
    ).strip()


def session_lock_owner() -> str:
    # Do not infer identity from a pane, branch, or a wrapper's session ID.
    owners = [f'{client}:{value}' for client, env in SESSION_ENV.items()
              if (value := os.environ.get(env, '').strip())]
    return owners[0] if len(owners) == 1 else ''


def resolve_pane() -> str:
    """Return the caller's tmux pane when it has the canonical `%<number>` form."""
    value = os.environ.get(PANE_ID_ENV, '').strip()
    return value if re.fullmatch(r'%\d+', value) else ''


def owner_label(entry: dict[str, Any]) -> str:
    branch = str(entry.get('branch', ''))
    agent = str(entry.get('agent', ''))
    return f'{branch} as {agent}' if agent else branch


def owner_description(entry: dict[str, Any]) -> str:
    details: list[str] = []
    pane = str(entry.get('pane', '')).strip()
    worktree = str(entry.get('_worktree', '')).strip()
    if pane:
        details.append(f'pane {pane}')
    if worktree:
        details.append(f'worktree {worktree}')
    suffix = f"; {'; '.join(details)}" if details else ''
    return f'{owner_label(entry)}{suffix}'


def owner_matches(entry: dict[str, Any], branch: str, agent: str) -> bool:
    """Does this branch+agent own the entry?

    Branch must always match. The agent dimension is a *refinement*: when either
    side is unscoped (agent == '' — the legacy branch-only owner) ownership falls
    back to branch level, so anonymous callers and branch-wide operations keep
    working and a named agent can adopt a pre-existing anonymous lock on its own
    branch. Two DIFFERENT named agents on the same branch do not match — that is
    the mutual exclusion this feature adds.
    """
    if str(entry.get('branch', '')) != branch:
        return False
    entry_agent = str(entry.get('agent', ''))
    if not agent or not entry_agent:
        return True
    return entry_agent == agent


def load_state(repo_root: Path) -> dict[str, Any]:
    path = lock_file_path(repo_root)
    if not path.exists():
        return {'locks': {}}
    try:
        data = json.loads(path.read_text())
    except json.JSONDecodeError as exc:
        raise LockError(f'Lock file is invalid JSON: {path}') from exc

    if not isinstance(data, dict):
        return {'locks': {}}
    locks = data.get('locks', {})
    if not isinstance(locks, dict):
        return {'locks': {}}

    # Backward-compat normalization for older lock schemas (no `agent`/`pane` fields).
    normalized_locks: dict[str, dict[str, Any]] = {}
    for file_path, entry in locks.items():
        if not isinstance(entry, dict):
            continue
        branch = str(entry.get('branch', ''))
        claimed_at = str(entry.get('claimed_at', ''))
        allow_delete = bool(entry.get('allow_delete', False))
        agent = str(entry.get('agent', ''))
        pane = str(entry.get('pane', ''))
        normalized_locks[str(file_path)] = {
            'branch': branch,
            'claimed_at': claimed_at,
            'allow_delete': allow_delete,
            'agent': agent,
            'pane': pane,
            **{key: entry[key] for key in ('handoff_id', 'handoff_commit', 'handoff_check',
                                           'session_owner', 'session_release')
               if key in entry},
        }

    return {'locks': normalized_locks}


def exclude_lock_file(repo_root: Path) -> None:
    """Hide a new registry from `git add -A`: once committed, every checkout inherits its claims.

    Uses the repository's own exclude file, so no tracked file changes. Best effort: a claim must not fail on it.
    """
    try:
        run_git(['check-ignore', '-q', '--', LOCK_FILE_RELATIVE.as_posix()], cwd=repo_root, timeout=5)
        return
    except LockError:
        pass  # not ignored yet
    except (OSError, subprocess.TimeoutExpired):
        return
    try:
        exclude = common_git_dir(repo_root) / 'info' / 'exclude'
        exclude.parent.mkdir(exist_ok=True)
        text = exclude.read_bytes() if exclude.exists() else b''
        line = f'/{LOCK_FILE_RELATIVE.as_posix()}\n'.encode()
        if line in text.splitlines(keepends=True):
            return
        with exclude.open('ab') as handle:
            handle.write((b'' if not text or text.endswith(b'\n') else b'\n') + line)
    except (OSError, LockError):
        pass


def write_state(repo_root: Path, state: dict[str, Any]) -> None:
    # Preserve an interrupted transfer's receipt before the recipient can
    # release, reap, or replace its only durable completion marker.
    for file_path, existing in load_state(repo_root)['locks'].items():
        request_id = existing.get('handoff_id')
        replacement = state['locks'].get(file_path, {})
        if (not isinstance(request_id, str) or not re.fullmatch(r'[a-f0-9]{32}', request_id)
                or replacement.get('handoff_id') == request_id):
            continue
        receipt = handoff_dir(repo_root) / f'{request_id}.json'
        request = read_handoff(receipt)
        if request.get('commit'):
            continue
        owner = request['owner']
        source = Path(owner['_worktree'])
        source_entry = load_state(source)['locks'].get(file_path)
        if not source_entry or (source == repo_root and source_entry.get('handoff_id') == request_id):
            record_handoff(receipt, request, existing)
    path = lock_file_path(repo_root)
    if not path.exists():
        exclude_lock_file(repo_root)
    # Create registry directories without recreating a moved checkout.
    path.parent.parent.mkdir(exist_ok=True)
    path.parent.mkdir(exist_ok=True)
    replace_json(path, state)


def write_json(path: Path, state: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    replace_json(path, state)


def replace_json(path: Path, state: dict[str, Any]) -> None:
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(state, indent=2, sort_keys=True) + '\n')
    try:
        tmp.replace(path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def now_iso() -> str:
    return datetime.fromtimestamp(now_epoch(), tz=timezone.utc).isoformat()


def env_truthy(value: str | None) -> bool:
    if value is None:
        return False
    return value.strip().lower() in {'1', 'true', 'yes', 'on'}


def now_epoch() -> float:
    """Current unix time, overridable via GUARDEX_LOCK_NOW_EPOCH for tests."""
    override = os.environ.get(LOCK_NOW_EPOCH_ENV)
    if override:
        try:
            return float(override)
        except ValueError:
            pass
    return datetime.now(timezone.utc).timestamp()


def parse_iso_epoch(value: str) -> float | None:
    """Parse a `claimed_at` ISO-8601 stamp to a unix epoch, or None if unset
    or unparseable. Naive stamps are assumed UTC (claims are written in UTC)."""
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def has_live_process_in_worktree(worktree: Path) -> bool:
    """True when any running process has its cwd inside `worktree` (Linux /proc
    only; best-effort no elsewhere). Guards reap from touching an active lane."""
    proc = Path('/proc')
    if not proc.is_dir():
        return False
    wt = str(worktree)
    try:
        entries = list(proc.iterdir())
    except OSError:
        return False
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            target = os.readlink(entry / 'cwd')
        except OSError:
            continue
        if target.endswith(' (deleted)'):
            target = target[: -len(' (deleted)')]
        if target == wt or target.startswith(wt + os.sep):
            return True
    return False


def resolve_ttl_hours(args: argparse.Namespace) -> float:
    """Reap TTL in hours: --ttl-hours wins, then GUARDEX_LOCK_TTL_HOURS, then
    the 7-day default."""
    explicit = getattr(args, 'ttl_hours', None)
    if explicit is not None:
        return float(explicit)
    env = os.environ.get(LOCK_TTL_HOURS_ENV)
    if env:
        try:
            return float(env)
        except ValueError:
            pass
    return DEFAULT_LOCK_TTL_HOURS


def get_worktree_branch(worktree: Path) -> str | None:
    """Return the branch name currently checked out in `worktree`, or None on error or detached HEAD."""
    try:
        branch = run_git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd=worktree)
        return branch if branch and branch != 'HEAD' else None
    except LockError:
        return None


def open_pr_links(repo_root: Path, branches: set[str]) -> dict[str, str]:
    """Best-effort hints only; a forge outage never grants ownership."""
    gh = os.environ.get(LOCK_GH_BIN_ENV) or shutil.which('gh')
    if not gh:
        return {}
    try:
        run_git(['remote', 'get-url', 'origin'], cwd=repo_root)
        result = subprocess.run(
            [gh, 'pr', 'list', '--state', 'open', '--limit', '100', '--json', 'headRefName,url,isCrossRepository'],
            capture_output=True, text=True, cwd=repo_root, timeout=2, check=False,
        )
        if result.returncode != 0:
            return {}
        rows = json.loads(result.stdout)
        return {
            row['headRefName']: row['url'] for row in rows
            if isinstance(row, dict) and isinstance(row.get('headRefName'), str) and row['headRefName'] in branches
            and row.get('isCrossRepository') is False
            and isinstance(row.get('url'), str) and re.fullmatch(r'https://[^\s]+', row['url'])
        } if isinstance(rows, list) else {}
    except (LockError, OSError, subprocess.TimeoutExpired, ValueError):
        return {}


def is_branch_merged_via_gh(branch: str, gh_bin: str) -> bool | None:
    """Ask the forge whether `branch` has at least one merged PR.

    Returns True  — forge confirmed ≥1 merged PR for this branch.
    Returns False — forge confirmed no merged PR.
    Returns None  — gh unavailable, not authenticated, network error, or
                    unexpected output: caller must treat as "unknown" (fail safe).
    """
    try:
        result = subprocess.run(
            [gh_bin, 'pr', 'list', '--head', branch, '--state', 'merged',
             '--json', 'state', '--jq', 'length'],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    txt = result.stdout.strip()
    if txt.isdigit():
        return int(txt) > 0
    return None


def is_branch_merged_via_git(branch: str, repo_root: Path) -> bool | None:
    """Fall back to git merge-base when gh is unavailable.

    Returns True  — the branch tip is an ancestor of the inferred base
                    (origin/<base>), meaning it has been merged.
    Returns False — the branch tip is NOT an ancestor of the base.
    Returns None  — cannot determine (missing refs, error).
    """
    # Resolve branch tip.
    try:
        tip = run_git(['rev-parse', '--verify', f'refs/heads/{branch}'], cwd=repo_root)
    except LockError:
        tip = None
    if not tip:
        # Try the remote ref instead.
        try:
            tip = run_git(['rev-parse', '--verify', f'refs/remotes/origin/{branch}'], cwd=repo_root)
        except LockError:
            return None

    # Discover base: respect GUARDEX_BASE_BRANCH, then origin/HEAD, then 'main'.
    base = os.environ.get('GUARDEX_BASE_BRANCH', '').strip()
    if not base:
        try:
            head = run_git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], cwd=repo_root)
            if head.startswith('origin/'):
                base = head[len('origin/'):]
        except LockError:
            pass
    if not base:
        base = 'main'

    base_ref = f'origin/{base}'
    try:
        run_git(['rev-parse', '--verify', base_ref], cwd=repo_root)
    except LockError:
        return None  # base ref doesn't exist locally

    try:
        result = subprocess.run(
            ['git', 'merge-base', '--is-ancestor', tip, base_ref],
            cwd=str(repo_root),
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if result.returncode == 0:
            return True
        if result.returncode == 1:
            return False
    except OSError:
        pass
    return None


def is_branch_merged(branch: str, repo_root: Path, gh_bin: str, gh_warned: list[bool]) -> bool | None:
    """Determine whether `branch` is merged, using gh then git as fallback.

    Fail safe: returns None (unknown / keep lock) on any error.
    Warns once per reap run when gh is unavailable or fails.
    """
    # Try gh first.
    merged = is_branch_merged_via_gh(branch, gh_bin)
    if merged is not None:
        return merged

    # gh failed or is unavailable — warn once, then try git fallback.
    if not gh_warned[0]:
        print(
            '[agent-file-locks] reap: gh unavailable or failed; '
            'falling back to git merge-base for merged-branch detection.',
            file=sys.stderr,
        )
        gh_warned[0] = True

    return is_branch_merged_via_git(branch, repo_root)


def staged_changes(repo_root: Path) -> list[tuple[str, str]]:
    out = run_git(['diff', '--cached', '--name-status', '--diff-filter=ACMRDTUXB'], cwd=repo_root)
    if not out:
        return []

    results: list[tuple[str, str]] = []
    for raw_line in out.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split('\t')
        status_token = parts[0]
        status = status_token[0]
        if status in {'R', 'C'}:
            if len(parts) < 3:
                continue
            path = parts[-1]
        else:
            if len(parts) < 2:
                continue
            path = parts[1]
        normalized = normalize_repo_path(repo_root, path)
        results.append((status, normalized))
    return results


def list_worktree_roots(repo_root: Path, *, git_dir: Path | None = None) -> list[Path]:
    """Every worktree path for this repo (porcelain), ALWAYS including the
    caller's own repo_root. Submodules checked out inside a LINKED worktree
    report their gitdir (<parent>/.git/worktrees/<wt>/modules/<sub>) as the
    worktree path, not the actual working tree — repo_root (resolved via
    --show-toplevel) is where claims are written, so it must be in the list
    or claim/validate/status never see this checkout's own lock file. Lock
    enforcement fails closed when Git cannot enumerate every sibling."""
    try:
        git_args = [f'--git-dir={git_dir}'] if git_dir is not None else []
        out = run_git([*git_args, 'worktree', 'list', '--porcelain', '-z'], cwd=git_dir or repo_root)
    except LockError as exc:
        raise LockError(
            'cannot safely enumerate sibling worktrees; lock operation blocked'
        ) from exc
    roots: list[Path] = []
    for field in out.split('\0'):
        if field.startswith('worktree '):
            roots.append(Path(field.removeprefix('worktree ')).resolve())
    if roots and (roots[0] / 'config').is_file() and (roots[0] / 'HEAD').is_file():
        checkout = primary_claim_checkout(roots[0])
        if checkout is not None and checkout not in roots:
            roots.append(checkout)
    if repo_root not in roots:
        roots.append(repo_root)
    return roots


def known_branch_names(repo_root: Path) -> set[str]:
    """Local and remote branch names plus branches attached to worktrees."""
    names: set[str] = set()
    worktrees = run_git(['worktree', 'list', '--porcelain'], cwd=repo_root)
    for line in worktrees.splitlines():
        if line.startswith('branch refs/heads/'):
            names.add(line[len('branch refs/heads/'):].strip())

    refs = run_git(
        ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'],
        cwd=repo_root,
    )
    for ref in refs.splitlines():
        if ref.startswith('refs/heads/'):
            names.add(ref[len('refs/heads/'):])
            continue
        if not ref.startswith('refs/remotes/'):
            continue
        remote_and_branch = ref[len('refs/remotes/'):]
        _, separator, branch = remote_and_branch.partition('/')
        if separator and branch:
            names.add(branch)
    return names


def git_common_dir_identity(cwd: Path) -> Path:
    top = Path(run_git(['rev-parse', '--show-toplevel'], cwd=cwd))
    common = Path(run_git(['rev-parse', '--git-common-dir'], cwd=cwd))
    return common.resolve() if common.is_absolute() else (top / common).resolve()


def pane_still_owns_branch(repo_root: Path, pane: str, branch: str) -> bool | None:
    """True/False when tmux proves pane ownership; None means fail closed."""
    if not re.fullmatch(r'%\d+', pane) or shutil.which('tmux') is None:
        return None
    try:
        result = subprocess.run(
            ['tmux', 'display-message', '-p', '-t', pane, '#{pane_current_path}'],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=3,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    pane_cwd = Path(result.stdout.strip())
    if not result.stdout.strip() or not pane_cwd.exists():
        return None
    try:
        if git_common_dir_identity(pane_cwd) != git_common_dir_identity(repo_root):
            return None
        pane_branch = run_git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd=pane_cwd)
    except LockError:
        return None
    if not pane_branch or pane_branch == 'HEAD':
        return None
    return pane_branch == branch


def is_orphaned_local_lock(
    repo_root: Path,
    entry: dict[str, Any],
    known_branches: set[str],
) -> bool:
    """Ignore only ownership disproved by both Git refs and live pane state."""
    branch = str(entry.get('branch', ''))
    if not branch or branch in known_branches:
        return False
    pane = str(entry.get('pane', ''))
    return pane_still_owns_branch(repo_root, pane, branch) is False


def load_all_locks(repo_root: Path) -> dict[str, list[dict[str, Any]]]:
    """Union of EVERY worktree's lock map: file path -> list of owner entries
    (one per worktree that claims it). Each worktree owns a separate lock file on
    disk, so a file's full ownership is only visible by reading them all. With a
    single worktree this is exactly that worktree's own locks (unchanged)."""
    merged: dict[str, list[dict[str, Any]]] = {}
    known_branches = known_branch_names(repo_root)
    for root in list_worktree_roots(repo_root):
        try:
            state = load_state(root)
        except LockError as exc:
            raise LockError(
                f'cannot safely inspect sibling lock registry in {root}; '
                'lock operation blocked'
            ) from exc
        for file_path, entry in state['locks'].items():
            if is_orphaned_local_lock(repo_root, entry, known_branches):
                continue
            merged.setdefault(file_path, []).append({**entry, '_worktree': str(root)})
    return merged


def common_git_dir(repo_root: Path) -> Path:
    """Absolute git common dir — shared by every worktree of the repo."""
    try:
        common = run_git(['rev-parse', '--git-common-dir'], cwd=repo_root, timeout=5, path_output=True)
    except subprocess.TimeoutExpired as exc:
        raise LockError(f'timed out discovering the common Git directory for {repo_root}') from exc
    path = Path(common)
    if not path.is_absolute():
        path = repo_root / path
    return path.resolve()


def worktree_directory_id(root: Path) -> tuple[int, int]:
    directory = root.stat()
    if not stat.S_ISDIR(directory.st_mode):
        raise NotADirectoryError(root)
    return directory.st_dev, directory.st_ino


def worktree_git_dir(root: Path) -> Path:
    try:
        top = run_git(['rev-parse', '--show-toplevel'], cwd=root, timeout=5, path_output=True)
        if Path(top).resolve() != root.resolve():
            raise LockError(f'Git resolved a different checkout for {root}')
        git_dir = run_git(['rev-parse', '--absolute-git-dir'], cwd=root, timeout=5, path_output=True)
        return Path(git_dir).resolve()
    except subprocess.TimeoutExpired as exc:
        raise LockError(f'timed out discovering the Git directory for {root}') from exc


def primary_claim_checkout(git_dir: Path) -> Path | None:
    # A submodule in a linked worktree can list its common Git directory
    # first. Keep that legacy fence anchor and discover the real checkout.
    try:
        worktree = run_git(['config', '--file', str(git_dir / 'config'), '--get', 'core.worktree'],
                           cwd=git_dir, timeout=5, path_output=True)
        root = (git_dir / worktree).resolve()
        if (root / '.git').is_file() and worktree_git_dir(root) == git_dir:
            return root
    except (LockError, OSError, subprocess.TimeoutExpired):
        pass
    return None


def linked_claim_root(git_dir: Path) -> Path:
    # Git updates this backlink on worktree move or repair.
    marker = git_dir / os.fsdecode((git_dir / 'gitdir').read_bytes().removesuffix(b'\n'))
    return marker.parent.resolve()


def claim_recovery_root(repo_root: Path, common: Path, registration: dict[str, Any]) -> Path | None:
    relative = Path(registration['git_dir'])
    if relative == Path('.'):
        root = repo_root
        if not (root / '.git').exists() or worktree_git_dir(root) != common:
            root = list_worktree_roots(repo_root, git_dir=common)[0]
            if root == common:
                root = primary_claim_checkout(common) or root
        git_dir = common
    elif len(relative.parts) == 2 and relative.parent == Path('worktrees') and relative.name != '..':
        git_dir = common / relative
        try:
            identity = worktree_directory_id(git_dir)
        except FileNotFoundError:
            return None
        if list(identity) != registration['id']:
            return None  # The old Git registration was replaced.
        try:
            root = linked_claim_root(git_dir)
        except OSError as exc:
            raise ClaimWorktreeUnavailable('cannot recover the interrupted claim: a worktree is unavailable') from exc
    else:
        raise ValueError('invalid worktree registration')
    try:
        if (root / '.git').exists() and worktree_git_dir(root) == git_dir:
            return root
    except LockError:
        pass  # A broken Git marker can leave a registered worktree unavailable.
    raise ClaimWorktreeUnavailable('cannot recover the interrupted claim: a worktree is unavailable')


def claim_barrier(transfer_id: str) -> dict[str, Any]:
    # Journal-unaware helpers treat this as a foreign lock. There is no branch
    # or timestamp for the legacy orphan and TTL checks to reap.
    return LockEntry(branch='', claimed_at='', allow_delete=False,
                     agent=f'guardex-transfer-{transfer_id}', pane='').__dict__


def shared_claim_root(repo_root: Path, common: Path) -> Path:
    # Legacy clients always enumerate the primary worktree (or bare repo).
    # Require it to contain the common Git dir so a missing anchor also
    # prevents legacy clients from acquiring the shared mutex.
    root = list_worktree_roots(repo_root, git_dir=common)[0]
    if common not in (root, root / '.git'):
        raise LockError('automatic claim transfer needs a primary registry in the common checkout')
    return root


def claim_worktree_registration(root: Path, anchor: Path, common: Path) -> dict[str, Any] | None:
    if root == anchor:
        return None
    git_dir = worktree_git_dir(root)
    if anchor == common and git_dir == common and primary_claim_checkout(common) == root:
        return {'git_dir': '.'}
    if git_dir.parent != common / 'worktrees':
        raise LockError(f'{root} is not a linked worktree of this repository')
    registration = {'git_dir': str(git_dir.relative_to(common)), 'id': list(worktree_directory_id(git_dir))}
    if linked_claim_root(git_dir) != root:
        raise LockError(f'{root} does not match its linked worktree registration')
    return registration


def recover_fenced_claim(repo_root: Path, journal: Path, pending: dict[str, Any],
                         committed: bool, allow_pending: bool, require_destination: bool,
                         validate_sources: Callable[[], None] | None) -> set[str]:
    transfer_id = pending['barrier_id']
    if not re.fullmatch(r'[a-f0-9]{32}', transfer_id):
        raise ValueError('invalid claim barrier ID')
    barrier = claim_barrier(transfer_id)
    files = pending['paths']
    if not isinstance(files, list) or not files or any(not isinstance(path, str) for path in files):
        raise ValueError('invalid claim paths')
    paths = set(files)
    anchor = shared_claim_root(repo_root, journal.parent)
    targets = []
    blocked: set[str] = set()
    # The journal lists the anchor last. Check every linked registration
    # before replacing its fence.
    fences = pending['fences']
    if (not isinstance(fences, list) or not fences
            or any(not isinstance(item, list) or len(item) != 4 for item in fences)
            or fences[-1][0] is not None or any(item[0] is None for item in fences[:-1])):
        raise ValueError('invalid shared claim anchor')
    for registration, before, scope, after in fences:
        if (not isinstance(before, dict) or not isinstance(after, dict)
                or not isinstance(scope, list) or not paths.issuperset(scope)):
            raise ValueError('invalid path-scoped claim registry')
        try:
            root = (anchor if registration is None else
                    claim_recovery_root(repo_root, journal.parent, registration))
            if root is not None:
                targets.append((root, worktree_directory_id(root), registration, scope, before, after))
        except ClaimWorktreeUnavailable as exc:
            if registration == pending.get('destination'):
                if not before:
                    # Destination held no prior claims before the transfer; skip it
                    # and let rollback of the sources proceed.
                    continue
                # Destination had claims before the transfer; fail closed so the
                # operator can decide.  Tell them exactly which registration to prune.
                git_dir = (journal.parent / registration['git_dir']
                           if isinstance(registration, dict) and 'git_dir' in registration
                           else None)
                hint = (f" Run 'git worktree prune' to remove the stale registration"
                        f" and unblock recovery (git_dir: {git_dir})." if git_dir else '')
                raise ClaimWorktreeUnavailable(
                    'cannot recover the interrupted claim: destination worktree unavailable'
                    f' — its checkout is gone but the registration still exists.{hint}'
                ) from exc.__cause__
            if not allow_pending:
                raise
            blocked.update(paths, before)
    if blocked:
        return blocked

    publish = committed and not pending.get('validation_pending', False)
    destination = None
    staged_registry = journal.with_suffix(f'.{transfer_id}.publication')
    publication_completed = pending.get('publication_completed', False)
    if publish and pending.get('publication_staged'):
        # Publication consumes the staged registry in the shared Git directory.
        # The evidence survives removal or replacement of the destination.
        try:
            staged_registry.lstat()
        except FileNotFoundError:
            publication_completed = True
    if 'destination' in pending:
        destination = next((target for target in targets if target[2] == pending['destination']), None)
        publish = publish and (destination is not None or publication_completed)
    local_stage = (lock_file_path(destination[0]).with_name(staged_registry.name)
                   if destination is not None else None)
    if (publish and pending.get('validate_before_publication')
            and not publication_completed and destination is not None):
        root, _, _, scope, _, _ = destination
        current = read_claim_input(lambda: load_state(root), 'lock registry')['locks']
        if any(current.get(path) == barrier for path in scope):
            publish = validate_sources is not None
            if publish:
                # The destination registry is the first durable publication.
                # A crash while it is still fenced must restore every source.
                targets.remove(destination)
                targets.insert(0, destination)
    if (committed and not publish and pending.get('validate_before_publication')
            and not pending.get('validation_pending')):
        # Restoring the destination also removes its fence. Record rollback
        # before doing so, so a restart cannot mistake it for publication.
        write_json(journal.with_suffix('.cleanup'), {**pending, 'validation_pending': True})
        pending['validation_pending'] = True
    if not publish:
        destination = None

    def check_target(root, identity, registration):
        resolved = (shared_claim_root(repo_root, journal.parent) if registration is None else
                    claim_recovery_root(repo_root, journal.parent, registration))
        if resolved is None and destination is not None and registration == destination[2]:
            raise FileNotFoundError(root)  # Retry recovery with the recipient absent.
        if resolved != root or worktree_directory_id(root) != identity:
            if publish and registration is not None:
                raise ClaimWorktreeMoved()
            raise LockError('cannot recover the interrupted claim: a worktree moved')

    for root, identity, registration, scope, before, after in targets:
        check_target(root, identity, registration)
        locks = read_claim_input(lambda: load_state(root), 'lock registry')['locks']
        affected = {path for path in scope if locks.get(path) == barrier}
        if affected:
            # Preserve legacy releases and approvals on a published destination.
            replacement = after if publish else before
            for path in affected:
                locks.pop(path, None)
                if path in replacement:
                    locks[path] = replacement[path]
            if registration is None:
                for other, other_id, other_registration, *_ in targets:
                    if other_registration is not None:
                        check_target(other, other_id, other_registration)
            if (validate_sources is not None and not publication_completed
                    and destination is not None and registration == destination[2]):
                # Only barriers change here, so no handoff receipt needs preservation.
                write_json(staged_registry, {'locks': locks})
                write_json(journal.with_suffix('.cleanup'), {**pending, 'publication_staged': True})
                pending['publication_staged'] = True
                registry = lock_file_path(root)
                directory_fd = os.open(registry.parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    check_target(root, identity, registration)
                    directory = os.fstat(directory_fd)

                    def check_publication() -> None:
                        validate_sources()
                        if not os.path.samestat(directory, registry.parent.stat()):
                            raise ClaimWorktreeMoved()

                    check_publication()
                    try:
                        os.replace(staged_registry, registry.name, dst_dir_fd=directory_fd)
                    except OSError as exc:
                        if exc.errno != errno.EXDEV:
                            raise
                        # Keep the common stage until the journal records publication.
                        # If interrupted, the destination's fences show whether it landed.
                        def open_local_stage(name: str, flags: int) -> int:
                            return os.open(name, flags | os.O_NOFOLLOW, 0o666, dir_fd=directory_fd)

                        with staged_registry.open('rb') as source, open(
                            local_stage.name, 'wb', opener=open_local_stage
                        ) as target:
                            shutil.copyfileobj(source, target)
                        check_publication()
                        os.replace(local_stage.name, registry.name,
                                   src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
                finally:
                    os.close(directory_fd)
            else:
                if (publish and not publication_completed and destination is not None
                        and registration != destination[2]):
                    # Recheck each released source under the mutex right before its
                    # registry is written; an edit since validate_sources aborts the
                    # transfer. After a committed publication the destination owns the
                    # claim, so a later edit is blocked by the owner check instead.
                    for path in affected:
                        orig = before.get(path)
                        if (isinstance(orig, dict) and isinstance(orig.get('session_release'), dict)
                                and not session_release_ready(root, path, orig)):
                            raise ClaimConflict([(path, orig)], str(orig.get('agent', '')), False)
                write_state(root, {'locks': locks})
        if not publication_completed and destination is not None and registration == destination[2]:
            # A committed destination's fences are gone after the atomic write,
            # including on retry after a journal-unaware release.
            if not affected:
                check_target(root, identity, registration)
            write_json(journal.with_suffix('.cleanup'), {**pending, 'publication_completed': True})
            pending['publication_completed'] = True
            publication_completed = True
        if affected:
            check_target(root, identity, registration)
    if destination is not None:
        root, identity, registration, _, _, claimed = destination
        actual = read_claim_input(lambda: load_state(root), 'lock registry')['locks'] if require_destination else None
        # Keep the journal until the recipient survives primary fence retirement.
        check_target(root, identity, registration)
        if actual is not None and any(actual.get(path) != entry for path, entry in claimed.items()):
            raise LockError('the destination moved or was removed during claim transfer')
    for stage in (local_stage, staged_registry):
        if stage is not None:
            stage.with_suffix('.publication.tmp').unlink(missing_ok=True)
            stage.unlink(missing_ok=True)
    (journal.with_suffix('.cleanup') if committed else journal).unlink()
    if require_destination and destination is None:
        raise LockError('the destination moved or was removed during claim transfer')
    return set()


def recover_claim(repo_root: Path, journal: Path, *, allow_pending: bool = False,
                  require_destination: bool = False,
                  validate_sources: Callable[[], None] | None = None) -> set[str]:
    cleanup = journal.with_suffix('.cleanup')
    committed = False
    paths = None
    barrier = None
    try:
        try:
            pending = json.loads(cleanup.read_text())
            committed = True
        except FileNotFoundError:
            pending = json.loads(journal.read_text())
        if 'fences' in pending:
            original = None
        elif 'path_registries' in pending or 'barrier_registries' in pending:
            files = pending['paths']
            if not isinstance(files, list) or not files or any(not isinstance(path, str) for path in files):
                raise ValueError('invalid claim paths')
            paths = set(files)
            if 'barrier_registries' in pending:
                transfer_id = pending['barrier_id']
                if not re.fullmatch(r'[a-f0-9]{32}', transfer_id):
                    raise ValueError('invalid claim barrier ID')
                barrier = claim_barrier(transfer_id)
                original = pending['barrier_registries']
            else:
                original = pending['path_registries']
        else:
            original = pending['registries']
    except FileNotFoundError:
        return set()
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise LockError(f'cannot read the interrupted claim journal: {exc}') from exc

    try:
        if original is None:
            if 'fences' not in pending:
                raise ValueError('invalid claim journal')
            while True:
                try:
                    return recover_fenced_claim(repo_root, journal, pending, committed, allow_pending,
                                                require_destination, validate_sources)
                except ClaimWorktreeMoved:
                    # Resume committed cleanup using the current Git backlinks.
                    continue
        if 'destination_branch' in pending:
            destination, *sources = original
            if not committed:
                try:
                    root = claim_recovery_root(repo_root, journal.parent, destination[0])
                except ClaimWorktreeUnavailable:
                    if not allow_pending:
                        raise
                    return paths | set(destination[1]['locks'])
                # The destination registry is published atomically. Before it
                # is published, a lost or interrupted destination rolls back.
                if root is not None:
                    current = read_claim_input(lambda: load_state(root), 'lock registry')['locks']
                    committed = all(current.get(path) != barrier for path in paths) and any(
                        current.get(path, {}).get('branch') == pending['destination_branch']
                        for path in paths)
                if committed:
                    # Retire rollback before removing any source fence.
                    # Cleanup can never publish or restore a destination claim.
                    journal.replace(cleanup)
            if committed:
                original = sources
        roots_by_path = {}
        roots_by_id = {}
        registered = (list_worktree_roots(repo_root, git_dir=journal.parent)
                      if any(not isinstance(worktree, dict) for worktree, _ in original) else [])
        for root in registered:
            try:
                identity = worktree_directory_id(root)
            except (FileNotFoundError, NotADirectoryError):
                continue
            roots_by_path[str(root)] = (root, identity)
            roots_by_id[identity] = (root, identity)

        # Find every rollback target before withdrawing the destination claim.
        # An offline worktree may return with its source claim still removed.
        restore = []
        blocked_paths: set[str] = set()
        for worktree, state in reversed(original):
            if paths is not None and (not isinstance(worktree, dict) or not isinstance(state['locks'], dict)):
                raise ValueError('invalid path-scoped claim registry')
            if isinstance(worktree, dict):
                try:
                    root = claim_recovery_root(repo_root, journal.parent, worktree)
                except ClaimWorktreeUnavailable:
                    if not allow_pending or paths is None:
                        raise
                    # Preserve the transfer and other known locks in the offline registry.
                    blocked_paths.update(paths, state['locks'])
                    continue
                if root is not None:
                    restore.append((root, worktree_directory_id(root), state))
                continue
            # Legacy journals recorded a checkout path or directory inode.
            if isinstance(worktree, str):
                target = roots_by_path.get(worktree)
            else:
                device, inode = worktree
                if type(device) is not int or type(inode) is not int:
                    raise ValueError('invalid worktree directory ID')
                target = roots_by_id.get((device, inode))
            if target is None:
                if isinstance(worktree, str):
                    if state == {'locks': {}} and Path(worktree) not in registered:
                        continue
                # If every registered checkout is present, the missing ID
                # belongs to an unregistered checkout.
                elif all(str(root) in roots_by_path
                         and (root == journal.parent or (root / '.git').exists())
                         for root in registered):
                    continue
                raise LockError('cannot recover the interrupted claim: a worktree is unavailable')
            root, identity = target
            restore.append((root, identity, state))
        if blocked_paths:
            return blocked_paths
        discard_sources = committed
        if committed and any(
            entry == barrier for root, _, _ in restore
            for path, entry in read_claim_input(lambda: load_state(root), 'lock registry')['locks'].items() if path in paths
        ):
            try:
                # Keep the remaining fences if the published claim is offline.
                discard_sources = claim_recovery_root(repo_root, journal.parent, destination[0]) is not None
            except ClaimWorktreeUnavailable:
                if not allow_pending:
                    raise
                return paths
        # Publish or restore claims before removing barriers that have no
        # replacement, so a journal-unaware helper cannot see an unlocked gap.
        for remove_barriers in ((False, True) if barrier is not None else (True,)):
            for root, identity, state in restore:
                if worktree_directory_id(root) != identity:
                    raise LockError('cannot recover the interrupted claim: a worktree moved')
                current = read_claim_input(lambda: load_state(root), 'lock registry')
                if discard_sources:
                    state = {'locks': {}}
                if paths is not None:
                    # Preserve changes a journal-unaware helper made outside a barrier.
                    affected = (paths if barrier is None else {
                        path for path in paths if current['locks'].get(path) == barrier
                        and (remove_barriers or path in state['locks'])
                    })
                    locks = {path: entry for path, entry in current['locks'].items() if path not in affected}
                    locks.update((path, entry) for path, entry in state['locks'].items() if path in affected)
                    state = {'locks': locks}
                if current != state:
                    write_state(root, state)
        if any(worktree_directory_id(root) != identity for root, identity, _ in restore):
            raise LockError('cannot recover the interrupted claim: a worktree moved')
        (cleanup if committed else journal).unlink()
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise LockError(f'cannot recover the interrupted claim: {exc}') from exc
    return set()


@contextmanager
def cross_worktree_lock(repo_root: Path, *, blocking: bool = True, allow_pending: bool = False):
    """Exclusive OS lock shared by ALL worktrees of the repo (it lives in the
    common git dir), so concurrent claim/release/validate runs — in the same or
    different worktrees — are serialized. Without it, two claims race on the
    read-modify-write of separate lock files and can both win the same path or
    drop each other's writes. Mutual exclusion is a safety boundary: unavailable
    OS locking or an inaccessible common lock file blocks the command."""
    if fcntl is None:
        raise LockError('OS file locking is unavailable; lock operation blocked')
    try:
        lock_path = common_git_dir(repo_root) / 'agent-file-locks.lock'
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        handle = open(lock_path, 'w')
    except (OSError, LockError) as exc:
        raise LockError('cannot open the shared worktree lock; operation blocked') from exc
    acquired = False
    try:
        try:
            mode = fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB
            fcntl.flock(handle.fileno(), mode)
            acquired = True
        except BlockingIOError as exc:
            if blocking:
                raise LockError('cannot acquire the shared worktree lock; operation blocked') from exc
            yield None
            return
        except OSError as exc:
            raise LockError('cannot acquire the shared worktree lock; operation blocked') from exc
        journal = lock_path.with_suffix('.pending.json')
        pending = recover_claim(repo_root, journal, allow_pending=allow_pending)
        yield journal, pending
    finally:
        try:
            if acquired:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        finally:
            handle.close()


@contextmanager
def adaptive_direct_owner_lock(repo_root: Path):
    """Yield the live primary-checkout owner while holding its OS lock."""
    if fcntl is None:
        raise LockError('OS file locking is unavailable; lock operation blocked')
    state_dir = common_git_dir(repo_root) / 'gitguardex'
    lease_path = state_dir / 'adaptive-direct-session.json'
    lease_lock_path = state_dir / 'adaptive-direct-session.lock'
    try:
        state_dir.mkdir(parents=True, exist_ok=True)
        handle = open(lease_lock_path, 'a+')
    except OSError as exc:
        raise LockError('cannot open the adaptive direct-session lock; claim blocked') from exc
    acquired = False
    contended = False
    try:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            acquired = True
        except BlockingIOError:
            contended = True
        except OSError as exc:
            raise LockError('cannot acquire the adaptive direct-session lock; claim blocked') from exc
        try:
            lease = json.loads(lease_path.read_text())
        except FileNotFoundError:
            yield ''
            return
        except (OSError, json.JSONDecodeError, ValueError) as exc:
            raise LockError('adaptive direct-session lease is unreadable; claim blocked') from exc
        if not isinstance(lease, dict):
            raise LockError('adaptive direct-session lease is malformed; claim blocked')
        owner = lease.get('session_id')
        last_seen = lease.get('last_seen_epoch')
        if not isinstance(owner, str) or not owner.strip():
            raise LockError('adaptive direct-session owner is malformed; claim blocked')
        if isinstance(last_seen, bool) or not isinstance(last_seen, (int, float)):
            raise LockError('adaptive direct-session timestamp is malformed; claim blocked')
        raw_ttl = os.environ.get(ADAPTIVE_SESSION_LEASE_SECONDS_ENV, '').strip()
        try:
            ttl_seconds = float(raw_ttl) if raw_ttl else DEFAULT_ADAPTIVE_SESSION_LEASE_SECONDS
        except ValueError as exc:
            raise LockError('adaptive direct-session TTL is invalid; claim blocked') from exc
        if ttl_seconds <= 0 or not math.isfinite(ttl_seconds):
            raise LockError('adaptive direct-session TTL is invalid; claim blocked')
        yield owner if contended or now_epoch() - float(last_seen) < ttl_seconds else ''
    finally:
        try:
            if acquired:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        finally:
            handle.close()


def cmd_claim(args: argparse.Namespace, repo_root: Path, adaptive_owner: str, journal: Path,
              all_locks: dict[str, list[dict[str, Any]]],
              prepared: dict[tuple[Path, str], tuple[dict[str, Any], SessionReleaseInputs, bytes | None]],
              pending_paths: set[str]) -> int:
    worktree_ids = {}
    if prepared:
        try:
            worktree_ids[repo_root] = worktree_directory_id(repo_root)
        except OSError as exc:
            raise LockError(f'cannot identify the destination worktree: {exc}') from exc
    state = load_state(repo_root)
    locks: dict[str, dict[str, Any]] = state['locks']

    claim_agent = resolve_agent(args)
    claim_session = resolve_session_id()
    session_owner = session_lock_owner()
    claim_pane = resolve_pane()
    files = [normalize_repo_path(repo_root, p) for p in args.files]
    check_pending_claim_paths(pending_paths, files)
    if adaptive_owner and adaptive_owner != claim_session:
        print(
            '[agent-file-locks] Cannot claim files while adaptive direct work owns '
            f'the primary checkout as {adaptive_owner}.',
            file=sys.stderr,
        )
        return 1
    conflicts: list[tuple[str, dict[str, Any]]] = []

    # Conflict detection spans EVERY worktree of the repo, not just this one: a
    # file claimed by another owner in a sibling worktree must still block this
    # claim (each worktree keeps a separate lock file). The write below still
    # records the claim in THIS worktree's lock file.
    ttl_seconds = resolve_ttl_hours(args) * 3600.0
    now = now_epoch()
    any_stale = False
    reusable: list[tuple[str, dict[str, Any]]] = []
    pending = None
    can_transfer_local = None
    for file_path in dict.fromkeys(files):
        foreign = []
        for entry in all_locks.get(file_path, []):
            root = Path(entry['_worktree'])
            compatible = owner_matches(entry, args.branch, claim_agent)
            if (candidate := prepared.get((root, file_path))) and candidate[0] == entry:
                if compatible and root == repo_root:
                    if can_transfer_local is None:
                        try:
                            anchor = shared_claim_root(repo_root, journal.parent)
                            claim_worktree_registration(root, anchor, journal.parent)
                            can_transfer_local = True
                        except (LockError, OSError):
                            can_transfer_local = False
                    if not can_transfer_local:
                        continue  # Refresh the compatible entry without transferring it.
                if pending is None:
                    pending = session_pending_handoffs(repo_root)
                if entry not in pending.get(file_path, []):
                    reusable.append((file_path, entry))
                    continue
            if not compatible:
                foreign.append(entry)
        if foreign:
            conflicts.append((file_path, foreign[0]))
            claimed = parse_iso_epoch(str(foreign[0].get('claimed_at', '')))
            if claimed is not None and (now - claimed) >= ttl_seconds:
                any_stale = True

    if conflicts:
        raise ClaimConflict(conflicts, claim_agent, any_stale)

    before_claims = dict(locks)
    local_releases = {file_path for file_path, entry in reusable if Path(entry['_worktree']) == repo_root}
    for file_path in files:
        previous = locks.get(file_path, {})
        existing = {} if file_path in local_releases else previous
        existing_allow_delete = bool(existing.get('allow_delete', False))
        # A named claim adopts/upgrades the entry's agent; an anonymous claim
        # keeps any existing agent rather than silently downgrading it.
        compatible_owner = previous if owner_matches(previous, args.branch, claim_agent) else existing
        resolved_owner_agent = claim_agent or str(compatible_owner.get('agent', ''))
        resolved_owner_pane = claim_pane or str(existing.get('pane', ''))
        locks[file_path] = LockEntry(
            branch=args.branch,
            claimed_at=now_iso(),
            allow_delete=args.allow_delete or existing_allow_delete,
            agent=resolved_owner_agent,
            pane=resolved_owner_pane,
        ).__dict__
        # A compatible re-claim shares the existing protection; it is not an
        # ownership transfer. Never adopt a legacy, shared or handed-off lock.
        if session_owner and (not existing or existing.get('session_owner') == session_owner):
            # Claims on paths Git cannot verify stay locked even if later removed.
            try:
                stamp = session_file_stamp(repo_root / file_path)
                if stamp is None:
                    tracked = run_git(['--literal-pathspecs', 'ls-files', '--stage', '-z',
                                       '--', file_path], cwd=repo_root, timeout=5)
                    if any(entry.startswith('160000 ') or entry.partition('\t')[2] != file_path
                           for entry in tracked.split('\0') if entry):
                        continue  # An absent directory or gitlink can still be tracked.
                    # The index has no entry once deletion is staged. Remember
                    # the committed type while HEAD can still distinguish it.
                    try:
                        committed = run_git(['--literal-pathspecs', 'ls-tree', '-z', 'HEAD',
                                             '--', file_path], cwd=repo_root, timeout=5)
                    except LockError:
                        if session_head(repo_root)[1]:
                            raise
                        committed = ''
                    if committed.startswith(('040000 tree ', '160000 commit ')):
                        continue
            except (LockError, OSError, subprocess.TimeoutExpired):
                continue  # Keep the claim out of session cleanup if its type is unknown.
            if stamp is None or stat.S_ISREG(stamp[0]) or stat.S_ISLNK(stamp[0]):
                locks[file_path]['session_owner'] = session_owner

    releases: dict[Path, list[tuple[str, dict[str, Any]]]] = {}
    for file_path, entry in reusable:
        releases.setdefault(Path(entry['_worktree']), []).append((file_path, entry))

    def changed_releases() -> list[tuple[str, dict[str, Any]]]:
        changed = []
        for root, candidates in releases.items():
            for file_path, entry in candidates:
                inputs = prepared[(root, file_path)][1]
                # Git status ran before taking the mutex. Recheck the inputs
                # that made its result safe to use during publication.
                if (not session_release_ready(root, file_path, entry)
                        or session_release_inputs(root, file_path) != inputs):
                    changed.append((file_path, entry))
        return changed

    def check_releases() -> None:
        changed = read_claim_input(changed_releases, 'source release inputs')
        if changed:
            raise ClaimConflict(changed, claim_agent, False)

    if reusable:
        if pending_paths:
            raise LockError('cannot start another claim transfer while a worktree is unavailable')
        try:
            anchor = shared_claim_root(repo_root, journal.parent)
            for root in releases:
                if root != repo_root:
                    worktree_ids[root] = worktree_directory_id(root)
            worktree_ids.setdefault(anchor, worktree_directory_id(anchor))
            check_releases()
            # Fence the anchor first and retire it last. Source and recipient
            # registries may disappear independently if their worktrees move.
            linked_roots = [root for root in dict.fromkeys((repo_root, *releases)) if root != anchor]
            fences = {}
            for root in (*linked_roots, anchor):
                before = before_claims if root == repo_root else load_state(root)['locks']
                released = {path for path, _ in releases.get(root, [])}
                scope = files if root in (repo_root, anchor) else sorted(released)
                after = ({path: locks[path] for path in scope} if root == repo_root else
                         {path: before[path] for path in scope if path in before and path not in released})
                registration = claim_worktree_registration(root, anchor, journal.parent)
                fences[root] = (registration, before, scope, after)
                if worktree_directory_id(root) != worktree_ids[root]:
                    raise LockError(f'worktree moved during claim: {root}')
            transfer_id = uuid4().hex
            barrier = claim_barrier(transfer_id)
            # No prospective ownership in the rollback phase.
            rollback = {'paths': files, 'barrier_id': transfer_id, 'fences': [
                (registration, before, scope, {}) for registration, before, scope, _ in fences.values()]}
            write_json(journal, rollback)
            # Publish while the journal is visible, before any registry changes.
            try:
                write_json(journal.with_suffix('.generation'), {'id': transfer_id})
            except OSError:
                journal.unlink()
                raise
        except OSError as exc:
            raise LockError(f'cannot write the claim journal: {exc}') from exc
    try:
        if reusable:
            for root in (anchor, *linked_roots):
                if worktree_directory_id(root) != worktree_ids[root]:
                    raise LockError(f'worktree moved during claim: {root}')
                _, before, scope, _ = fences[root]
                write_state(root, {'locks': {**before, **dict.fromkeys(scope, barrier)}})
            check_releases()
            # Recheck source metadata across the batch while the journal is pending.
            registry_parents = {lock_file_path(root).parent for root in releases}

            def metadata_stamp(path: Path):
                return session_file_stamp(path, directory_times=path not in registry_parents)

            def read_metadata():
                metadata = set()
                for root, candidates in releases.items():
                    inputs = prepared[(root, candidates[0][0])][1]
                    for path in claim_metadata_paths(root, journal.parent, candidates, inputs.config):
                        metadata.add((path, metadata_stamp(path)))
                    for file_path, _ in candidates:
                        metadata.update(prepared[(root, file_path)][1].metadata_stamps.items())
                return metadata

            metadata = read_claim_input(read_metadata, 'source metadata')
            check_releases()
            registration = fences[repo_root][0]
            intent = {**rollback, 'fences': list(fences.values()), 'destination': registration}
            write_json(journal, {**intent, 'validation_pending': True})
            # Detect changes to Git's inputs after an earlier source was checked,
            # without starting more Git subprocesses in the sweep.
            changed = []

            def check_source_contents() -> None:
                for root, candidates in releases.items():
                    for file_path, entry in candidates:
                        path = root / file_path
                        _, _, content = prepared[(root, file_path)]
                        if (session_file_content(path) != content
                                or list(session_file_stamp(path) or ()) != entry['session_release']['file']):
                            changed.append((file_path, entry))

            def metadata_changed() -> bool:
                # Recovery validates the destination independently and follows its current backlink.
                return (any(worktree_directory_id(root) != worktree_ids[root] for root in releases)
                        or any(metadata_stamp(path) != stamp for path, stamp in metadata)
                        or any(list(session_file_stamp(root / file_path) or ()) != entry['session_release']['file']
                               for root, candidates in releases.items() for file_path, entry in candidates))

            def validate_sources() -> None:
                read_claim_input(check_source_contents)
                if changed:
                    raise ClaimConflict(changed, claim_agent, False)
                if read_claim_input(metadata_changed, 'source metadata'):
                    raise ClaimConflict(reusable, claim_agent, False)

            validate_sources()
            cleanup = journal.with_suffix('.cleanup')
            # Keep rollback recoverable through the cleanup journal write
            # and the subsequent source check.
            journal.replace(cleanup)
            write_json(cleanup, {**intent, 'validate_before_publication': True})
            try:
                recover_claim(repo_root, journal, require_destination=True, validate_sources=validate_sources)
            except LockError as exc:
                if not isinstance(exc.__cause__, OSError):
                    raise
                recover_claim(repo_root, journal, require_destination=True, validate_sources=validate_sources)
        else:
            write_state(repo_root, state)
    except (ClaimConflict, LockError, OSError, subprocess.TimeoutExpired) as exc:
        if reusable and (journal.exists() or journal.with_suffix('.cleanup').exists()):
            recover_claim(repo_root, journal)
        if isinstance(exc, (OSError, subprocess.TimeoutExpired)):
            raise LockError(f'cannot publish the claim: {exc}') from exc
        raise
    delete_note = ' (delete-approved)' if args.allow_delete else ''
    agent_note = f' as {claim_agent}' if claim_agent else ''
    print(f"[agent-file-locks] Claimed {len(files)} file(s) for {args.branch}{agent_note}{delete_note}.")
    return 0


def report_claim_conflict(repo_root: Path, conflict: ClaimConflict) -> int:
    # The conflict snapshot is advisory; do not hold any worktree locks while calling GitHub.
    prs = open_pr_links(repo_root, {owner['branch'] for _, owner in conflict.conflicts})
    print('[agent-file-locks] Cannot claim files already locked by another owner:', file=sys.stderr)
    identity = f'{AGENT_ID_ENV}={shlex.quote(conflict.agent)} ' if conflict.agent else ''
    for file_path, owner in conflict.conflicts:
        pr = f"; PR {prs[owner['branch']]}" if owner['branch'] in prs else ''
        print(f'  - {file_path} (locked by {owner_description(owner)}{pr})', file=sys.stderr)
        print(f'    Request owner approval: {identity}gx locks handoff-request -- {shlex.quote(file_path)}', file=sys.stderr)
    print('[agent-file-locks] Or wait for the owner PR and retry the claim after the lock is released.', file=sys.stderr)
    if conflict.stale:
        print(
            '[agent-file-locks] Some blocking locks are past the staleness TTL; if their '
            'lane is abandoned, run `gx locks reap` to clear them.',
            file=sys.stderr,
        )
    return 1


def handoff_dir(repo_root: Path) -> Path:
    return common_git_dir(repo_root) / 'agent-file-lock-handoffs'


def read_handoff(path: Path) -> dict[str, Any]:
    try:
        request = json.loads(path.read_text())
        if (not isinstance(request, dict) or request.get('id') != path.stem
                or not re.fullmatch(r'[a-f0-9]{32}', path.stem)
                or not isinstance(request.get('file'), str)
                or not isinstance(request.get('owner'), dict) or not isinstance(request.get('recipient'), dict)):
            raise ValueError('invalid request')
        return request
    except (OSError, ValueError) as exc:
        raise LockError(f'Cannot read handoff {path.stem}') from exc


def handoff_lane(repo_root: Path) -> dict[str, str]:
    branch = get_worktree_branch(repo_root)
    if not branch:
        raise LockError('Handoffs require a checked-out branch')
    return {'branch': branch, 'agent': os.environ.get(AGENT_ID_ENV, '').strip(), '_worktree': str(repo_root)}


def matches_handoff_lane(entry: dict[str, Any], lane: dict[str, Any]) -> bool:
    # Unlike legacy branch-wide maintenance commands, handoffs require an exact lane.
    return all(entry.get(key, '') == lane.get(key, '') for key in ('branch', 'agent', '_worktree'))


def cmd_handoff_request(args: argparse.Namespace, repo_root: Path) -> int:
    file_path = normalize_repo_path(repo_root, args.file)
    recipient = handoff_lane(repo_root)
    owners = load_all_locks(repo_root).get(file_path, [])
    if len(owners) != 1 or owner_matches(owners[0], recipient['branch'], recipient['agent']):
        raise LockError('Handoff requires one lock held by another lane')
    owner = owners[0]
    if get_worktree_branch(Path(owner['_worktree'])) != owner['branch']:
        raise LockError('The lock owner is not currently checked out in its worktree')
    directory = handoff_dir(repo_root)
    for path in directory.glob('*.json'):
        request = read_handoff(path)
        if (not request.get('commit') and request.get('file') == file_path
                and request['owner'] == owner and request['recipient'] == recipient):
            print(f"Handoff {request['id']} is already pending. The current lock is unchanged.")
            return 0
    request_id = uuid4().hex
    write_json(directory / f'{request_id}.json', {
        'id': request_id, 'file': file_path, 'owner': owner, 'recipient': recipient,
        'pane': resolve_pane(),
    })
    print(f'Handoff {request_id} pending for {file_path}. The current lock is unchanged.')
    identity = f'{AGENT_ID_ENV}={shlex.quote(owner["agent"])} ' if owner['agent'] else ''
    print(f'Owner ({owner_description(owner)}): {identity}gx locks handoff-approve {request_id}')
    return 0


def cmd_handoffs(args: argparse.Namespace, repo_root: Path) -> int:
    paths = sorted(handoff_dir(repo_root).glob('*.json'))
    if not paths:
        if args.json:
            print('[]')
        return 0
    lane = handoff_lane(repo_root) if args.mine else None
    locks = load_all_locks(repo_root)
    rows = []
    for path in paths:
        try:
            entry = read_handoff(path)
        except LockError as exc:
            if not args.mine:
                raise
            print(f'[agent-file-locks] {exc}; skipping unreadable handoff', file=sys.stderr)
            continue
        commit = entry.get('commit')
        check = entry.get('check')
        owners = locks.get(entry['file'], [])
        stale = entry['owner'] not in owners
        if lane and (commit or stale or not matches_handoff_lane(entry['owner'], lane)):
            continue
        if args.json:
            rows.append({
                'id': entry['id'],
                'file': entry['file'],
                'requester': owner_label(entry['recipient']),
                'acknowledged': bool(entry.get('acknowledged')),
            })
            continue
        source_still_locked = any(
            lock['_worktree'] == entry['owner']['_worktree'] and lock.get('handoff_id') != entry['id']
            for lock in owners
        )
        if not commit and not source_still_locked:
            # A process may have moved the lock without writing the receipt yet.
            transferred = next((lock for lock in owners if lock.get('handoff_id') == entry['id']), {})
            commit = transferred.get('handoff_commit')
            check = transferred.get('handoff_check')
        status = f'approved at {commit}' if commit else ('stale (owner lock changed)' if stale else 'pending')
        if not commit and not stale and entry.get('acknowledged'):
            status += ' (acknowledged)'
        print(f"{entry['id']} {status}: {entry['file']} — {owner_label(entry['owner'])} → {owner_label(entry['recipient'])}")
        if check:
            print(f"  Verify: {check}")
    if args.json:
        print(json.dumps(rows))
    return 0


def cmd_handoff_ack(args: argparse.Namespace, repo_root: Path) -> int:
    if not re.fullmatch(r'[a-f0-9]{32}', args.id):
        raise LockError('Invalid handoff id')
    path = handoff_dir(repo_root) / f'{args.id}.json'
    entry = read_handoff(path)
    if not matches_handoff_lane(entry['owner'], handoff_lane(repo_root)):
        raise LockError('Only the lock owner may acknowledge this handoff')
    if entry.get('commit') or entry['owner'] not in load_all_locks(repo_root).get(entry['file'], []):
        raise LockError('This handoff is no longer pending')
    if not entry.get('acknowledged'):
        write_json(path, {**entry, 'acknowledged': True})
    print(f'Handoff {args.id} acknowledged. The current lock is unchanged.')
    return 0


def record_handoff(path: Path, request: dict[str, Any], entry: dict[str, Any]) -> None:
    write_json(path, {**request, 'commit': entry['handoff_commit'], 'check': entry.get('handoff_check')})


def cmd_handoff_approve(args: argparse.Namespace, repo_root: Path) -> int:
    if not re.fullmatch(r'[a-f0-9]{32}', args.id):
        raise LockError('Invalid handoff id')
    path = handoff_dir(repo_root) / f'{args.id}.json'
    request = read_handoff(path)
    owner = request['owner']
    if not matches_handoff_lane(owner, handoff_lane(repo_root)):
        raise LockError('Only the current owner branch and agent can approve from its worktree')
    if request.get('commit'):
        print(f"Handoff {args.id} was already approved at {request['commit']}.")
        return 0

    file_path = normalize_repo_path(repo_root, request['file'])
    recipient = request['recipient']
    target = Path(recipient['_worktree'])
    if target not in list_worktree_roots(repo_root) or get_worktree_branch(target) != recipient['branch']:
        raise LockError('Recipient must still have its branch checked out in the requesting worktree')
    source_state = load_state(repo_root)
    source_entry = source_state['locks'].get(file_path)
    target_state = source_state if target == repo_root else load_state(target)
    target_entry = target_state['locks'].get(file_path)
    if any(
        entry != owner and not (matches_handoff_lane(entry, recipient) and entry.get('handoff_id') == args.id)
        for entry in load_all_locks(repo_root).get(file_path, [])
    ):
        raise LockError('An unrelated lock exists for this file; cannot safely transfer ownership')
    # A retry can complete the receipt if the locks were moved before the process exited.
    if target_entry and target_entry.get('handoff_id') == args.id and (
            not source_entry or target == repo_root):
        record_handoff(path, request, target_entry)
        print(f"Handoff {args.id} already transferred at {target_entry['handoff_commit']}.")
        return 0
    if not source_entry or {**source_entry, '_worktree': str(repo_root)} != owner:
        raise LockError('The owner lock changed; request a new handoff')
    if target != repo_root and target_entry and target_entry.get('handoff_id') != args.id:
        raise LockError('The recipient already has a different lock')
    for cwd in {repo_root, target}:
        tracked = run_git(['--literal-pathspecs', 'ls-files', '-v', '--', file_path], cwd=cwd)
        if any(line[0] == 'S' or line[0].islower() for line in tracked.splitlines() if line):
            raise LockError(f'Cannot hand off {file_path}: skip-worktree or assume-unchanged set in {cwd}')
        if run_git(['--literal-pathspecs', 'status', '--porcelain', '--untracked-files=all',
                    '--ignored=matching', '--ignore-submodules=none', '--', file_path], cwd=cwd):
            raise LockError(f'Cannot hand off {file_path}: uncommitted changes in {cwd}')
    resumed = target_entry and target_entry.get('handoff_id') == args.id
    commit = target_entry['handoff_commit'] if resumed else run_git(['rev-parse', 'HEAD'], cwd=repo_root)
    if resumed:
        try:
            run_git(['--literal-pathspecs', 'diff', '--quiet', '--ignore-submodules=none', commit, 'HEAD',
                     '--', file_path], cwd=repo_root)
        except LockError as exc:
            raise LockError(f'Cannot resume: {file_path} changed after recorded handoff commit {commit}') from exc
    try:
        run_git(['merge-base', '--is-ancestor', commit, 'HEAD'], cwd=target)
    except LockError as exc:
        raise LockError(f"Recipient {recipient['branch']} does not contain {commit}; update it and retry") from exc

    # Write destination first. If interrupted across worktrees, both claims
    # block one another; rerun the same approval to finish. No unlocked gap.
    check = args.check
    if check is None and resumed:
        check = target_entry.get('handoff_check')
    target_state['locks'][file_path] = {
        **LockEntry(recipient['branch'], now_iso(), agent=recipient['agent'], pane=request.get('pane', '')).__dict__,
        'handoff_id': args.id, 'handoff_commit': commit, 'handoff_check': check,
    }
    write_state(target, target_state)
    if target != repo_root:
        del source_state['locks'][file_path]
        write_state(repo_root, source_state)
    record_handoff(path, request, target_state['locks'][file_path])
    print(f"Handoff {args.id} approved for {owner_label(recipient)} at {commit}.")
    return 0


def cmd_allow_delete(args: argparse.Namespace, repo_root: Path, pending: set[str]) -> int:
    # Operates on THIS worktree's lock file only — run it from the worktree where
    # the claim was made. (claim/validate union across worktrees; the write side
    # stays local.)
    state = load_state(repo_root)
    locks: dict[str, dict[str, Any]] = state['locks']
    files = [normalize_repo_path(repo_root, p) for p in args.files]
    check_pending_claim_paths(pending, files)
    agent = resolve_agent(args)
    session_owner = session_lock_owner()

    missing: list[str] = []
    foreign: list[tuple[str, str]] = []
    for file_path in files:
        entry = locks.get(file_path)
        if not entry:
            missing.append(file_path)
            continue
        if not owner_matches(entry, args.branch, agent):
            foreign.append((file_path, owner_label(entry)))
            continue
        entry['allow_delete'] = True
        entry.pop('session_release', None)
        if entry.get('session_owner') != session_owner:
            entry.pop('session_owner', None)
        elif session_owner:
            # A close hook that predates this approval must skip the renewed claim.
            entry['claimed_at'] = now_iso()

    if missing or foreign:
        if missing:
            print('[agent-file-locks] Cannot enable delete: files are not claimed yet:', file=sys.stderr)
            for file_path in missing:
                print(f'  - {file_path}', file=sys.stderr)
        if foreign:
            print('[agent-file-locks] Cannot enable delete: files are owned by another owner:', file=sys.stderr)
            for file_path, owner in foreign:
                print(f'  - {file_path} (owner: {owner})', file=sys.stderr)
        return 1

    write_state(repo_root, state)
    print(f"[agent-file-locks] Enabled delete approval for {len(files)} file(s) on {args.branch}.")
    return 0


def cmd_release(args: argparse.Namespace, repo_root: Path, pending: set[str]) -> int:
    # Spans EVERY worktree of the repo, like claim/validate: a claim lives in the
    # lock file of the worktree that made it, so a release run anywhere else used
    # to report "Released 0" while the claim kept blocking. Naming the owner
    # branch (+ agent) is the explicit intent; only its entries are removed.
    agent = resolve_agent(args)
    files = [normalize_repo_path(repo_root, p) for p in args.files]
    check_pending_claim_paths(pending, files)
    requested = set(files) if files else None

    released: list[tuple[Path, int]] = []
    for root in list_worktree_roots(repo_root):
        try:
            state = load_state(root)
        except LockError as exc:
            raise LockError(
                f'cannot safely inspect sibling lock registry in {root}; '
                'release operation blocked'
            ) from exc
        locks: dict[str, dict[str, Any]] = state['locks']
        candidates = requested if requested is not None else set(locks)
        to_release = {p for p in candidates if p in locks and owner_matches(locks[p], args.branch, agent)}
        if not to_release:
            continue
        for file_path in to_release:
            locks.pop(file_path, None)
        write_state(root, state)
        released.append((root, len(to_release)))

    total = sum(count for _, count in released)
    print(f"[agent-file-locks] Released {total} file(s) for {args.branch}.")
    for root, count in released:
        if root != repo_root:
            print(f'  - {count} from worktree {root}')
    return 0


def session_sparse_excluded(root: Path, file_path: str) -> bool:
    return (run_git(['config', '--bool', '--default=false', 'core.sparseCheckout'],
                    cwd=root, timeout=5) == 'true'
            and not run_git(['sparse-checkout', 'check-rules', '-z'], cwd=root,
                            stdin=f'{file_path}\0', timeout=5))


def session_file_is_clean(root: Path, file_path: str, head: str) -> bool:
    status_args = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
                   'status', '--porcelain', '--no-renames', '--untracked-files=all',
                   '--ignored=matching', '--ignore-submodules=none', '--', file_path]
    # Git filters and index reads may stall. Bound these checks so the worker
    # keeps that claim and goes on to check the remaining paths.
    check_timeout = 5
    if run_git(status_args, cwd=root, timeout=check_timeout):
        return False
    tracked = run_git(['--literal-pathspecs', '-c', 'core.sparseCheckout=false',
                       'ls-files', '-v', '-z', '--', file_path], cwd=root, timeout=check_timeout)
    if not head:
        return not tracked and session_file_stamp(root / file_path) is None
    if tracked:
        entry = run_git(['--literal-pathspecs', 'ls-tree', '-z', head, '--', file_path],
                        cwd=root, timeout=check_timeout)
        if not entry.startswith(('100644 blob ', '100755 blob ', '120000 blob ')):
            return False
        if tracked in (f'S {file_path}\0', f's {file_path}\0') and not os.path.lexists(root / file_path):
            try:
                if session_sparse_excluded(root, file_path):
                    return True
            except LockError:
                pass  # Fall back to the fresh index when sparse rules cannot be verified.
        # Index flags and cached stat data can hide edits. Seed a fresh index
        # for the claimed path, preserving Git's staged attribute fallback.
        attr_paths = [(parent / '.gitattributes').as_posix() for parent in Path(file_path).parents]
        attrs = run_git(['--literal-pathspecs', '-c', 'core.sparseCheckout=false',
                         'ls-files', '--stage', '-z', '--', *attr_paths], cwd=root, timeout=5)
        with tempfile.TemporaryDirectory() as temp_dir:
            env = {**os.environ, 'GIT_INDEX_FILE': str(Path(temp_dir) / 'index')}
            settings = ['-c', 'core.sparseCheckout=false', '-c', 'core.splitIndex=false',
                        '-c', 'core.ignoreStat=false']
            run_git([*settings, 'update-index', '-z', '--index-info'], cwd=root, env=env,
                    stdin=attrs + entry, timeout=check_timeout)
            return not run_git([*settings, *status_args], cwd=root, env=env, timeout=check_timeout)
    # A superproject pathspec does not inspect files inside a submodule.
    # Keep existing unindexed paths and absent paths below a committed gitlink.
    if session_file_stamp(root / file_path) is not None:
        return False
    parents = [parent.as_posix() for parent in Path(file_path).parents if parent != Path('.')]
    if parents:
        entries = run_git(['--literal-pathspecs', 'ls-tree', '-z', head, '--', *parents],
                          cwd=root, timeout=check_timeout)
        if any(entry.startswith('160000 commit ') for entry in entries.split('\0')):
            return False
    return True


def session_file_stamp(path: Path, *, directory_times: bool = True) -> tuple[int, int, int, int, int] | None:
    try:
        info = path.lstat()
    except (FileNotFoundError, NotADirectoryError):
        return None
    times = (info.st_mtime_ns, info.st_ctime_ns) if directory_times or not stat.S_ISDIR(info.st_mode) else (0, 0)
    return info.st_mode, info.st_dev, info.st_ino, *times


def session_file_content(path: Path) -> bytes | None:
    stamp = session_file_stamp(path)
    if stamp is None:
        return None
    if stat.S_ISLNK(stamp[0]):
        return os.fsencode(os.readlink(path))
    if not stat.S_ISREG(stamp[0]):
        raise LockError(f'not a regular file: {path}')
    # A replacement FIFO must not block publication while the mutex is held.
    flags = getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_NOFOLLOW', 0)
    with open(path, 'rb', opener=lambda name, mode: os.open(name, mode | flags)) as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise LockError(f'not a regular file: {path}')
        digest = hashlib.sha256()
        for chunk in iter(lambda: handle.read(64 * 1024), b''):
            digest.update(chunk)
    return digest.digest()


ContentResult = TypeVar('ContentResult')


def read_claim_input(read: Callable[[], ContentResult], description: str = 'source file contents') -> ContentResult:
    result: ContentResult
    read_error = None

    def run() -> None:
        nonlocal result, read_error
        try:
            result = read()
        except Exception as exc:
            read_error = exc

    # Filesystem metadata and regular-file reads can stall. The read-only
    # daemon can be left behind while the claim exits.
    reader = Thread(target=run, daemon=True)
    try:
        reader.start()
    except RuntimeError as exc:
        raise LockError(f'cannot start checking {description}: {exc}') from exc
    reader.join(CLAIM_CONTENT_TIMEOUT)
    if reader.is_alive():
        raise LockError(f'timed out checking {description}')
    if read_error is not None:
        raise LockError(f'cannot check {description}: {read_error}') from read_error
    return result


def claim_metadata_paths(root: Path, common: Path, candidates: list[tuple[str, dict[str, Any]]],
                         config: str) -> set[Path]:
    git_dir = worktree_git_dir(root)
    paths = {git_dir / 'HEAD', git_dir / 'index', common / 'packed-refs',
             git_dir / 'reftable' / 'tables.list', common / 'reftable' / 'tables.list',
             common / 'config', git_dir / 'config.worktree', common / 'info' / 'attributes',
             git_dir / 'info' / 'sparse-checkout'}
    # Config origins cover files Git read. Include directives also name files
    # that could gain settings during the sweep (including empty or absent files).
    fields = config.split('\0')
    attributes_file = ''
    for origin, setting in zip(fields[::2], fields[1::2]):
        key, _, value = setting.partition('\n')
        if key == 'core.attributesfile':
            attributes_file = value
        if not origin.startswith('file:'):
            continue
        config_path = root / origin.removeprefix('file:')
        paths.add(config_path)
        if value and (key == 'include.path' or (key.startswith('includeif.') and key.endswith('.path'))):
            paths.add(config_path.parent / os.path.expanduser(value))
    git_vars = set()
    for line in run_git(['var', '-l'], cwd=root, timeout=5).splitlines():
        name, _, value = line.partition('=')
        if value and name in ('GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_ATTR_SYSTEM', 'GIT_ATTR_GLOBAL'):
            git_vars.add(name)
            paths.add(root / value)
    # Older Git versions omit the global paths from git var.
    xdg_git = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config') / 'git'
    if 'GIT_CONFIG_GLOBAL' not in git_vars:
        override = os.environ.get('GIT_CONFIG_GLOBAL')
        paths.update([root / override] if override else [xdg_git / 'config', Path.home() / '.gitconfig'])
    if 'GIT_ATTR_GLOBAL' not in git_vars:
        paths.add(root / os.path.expanduser(attributes_file) if attributes_file else xdg_git / 'attributes')
    for file_path, entry in candidates:
        paths.update(root / parent / '.gitattributes' for parent in Path(file_path).parents)
        branch = entry['session_release']['branch']
        if branch.startswith('refs/heads/'):
            paths.add(common / branch)
    # Inactive includes may point at symlink loops that Git never opens.
    return paths | {Path(os.path.realpath(path)) for path in paths}


def session_index_entry(root: Path, file_path: str) -> str:
    # A Git status can refresh unrelated index stat data. Compare this path's
    # staged object and flags instead of treating every index write as an edit.
    return run_git(['--literal-pathspecs', '-c', 'core.sparseCheckout=false',
                    'ls-files', '-v', '--stage', '-z', '--', file_path], cwd=root, timeout=5)


def session_head(root: Path) -> tuple[str, str]:
    try:
        branch = run_git(['rev-parse', '--symbolic-full-name', '--verify', 'HEAD'], cwd=root, timeout=5)
        head = run_git(['rev-parse', '--verify', 'HEAD'], cwd=root, timeout=5)
        return branch, head
    except LockError:
        branch = run_git(['symbolic-ref', '--quiet', 'HEAD'], cwd=root, timeout=5)
        ref = subprocess.run(['git', 'for-each-ref', '--format=%(refname)', branch],
                             cwd=root, capture_output=True, timeout=5)
        if ref.returncode or ref.stdout or ref.stderr:
            raise
        return branch, ''


def session_release_ready(root: Path, file_path: str, entry: dict[str, Any],
                          *, check_clean: bool = False) -> bool:
    proof = entry.get('session_release')
    if not isinstance(proof, dict):
        return False
    try:
        # A caller's alternate index or worktree must never prove that the
        # source checkout can give up its claim.
        overrides = run_git(['rev-parse', '--local-env-vars'], cwd=root, timeout=5).splitlines()
        if any(name in os.environ for name in overrides):
            return False
        worktree_git_dir(root)
        if check_clean:
            _, head = session_head(root)
            if head != proof.get('head') or not session_file_is_clean(root, file_path, head):
                return False
        branch, head = session_head(root)
        if branch != proof.get('branch') or head != proof.get('head'):
            return False
        index = session_index_entry(root, file_path)
        stamp = session_file_stamp(root / file_path)
        return (index == proof.get('index') and list(stamp or ()) == proof.get('file')
                and (stamp is not None or not index.startswith(('S ', 's '))
                     or session_sparse_excluded(root, file_path)))
    except (LockError, OSError, subprocess.TimeoutExpired):
        return False


def session_release_inputs(root: Path, file_path: str) -> SessionReleaseInputs | None:
    # Config, attributes and replacement refs can change Git cleanliness
    # without changing the reported HEAD, index entry or file stamp.
    try:
        marker = root / '.git'
        marker_stamp = session_file_stamp(marker)
        if marker_stamp is None:
            return None
        config = run_git(['config', '--null', '--includes', '--show-origin', '--list'], cwd=root, timeout=5)
        attrs = run_git(['check-attr', '--all', '-z', '--', file_path], cwd=root, timeout=5)
        fields = attrs.split('\0')
        driver = dict(zip(fields[1::3], fields[2::3])).get('filter')
        if driver is not None:
            commands = (f'filter.{driver}.clean', f'filter.{driver}.process')
            # External filters can read arbitrary state, including staged files
            # outside the temporary index, so their result cannot prove a release.
            for item in config.split('\0')[1::2]:
                key, _, value = item.partition('\n')
                if key in commands and value:
                    return None
        # Snapshot both ref backends before checking cleanliness. Directory
        # stamps also let the final sweep detect newly created loose refs.
        common = Path(run_git(['rev-parse', '--path-format=absolute', '--git-common-dir'],
                              cwd=root, timeout=5, path_output=True)).resolve()
        packed = common / 'packed-refs'
        tables = common / 'reftable' / 'tables.list'
        metadata_stamps = {packed: session_file_stamp(packed), tables: session_file_stamp(tables)}
        # A linked marker can be replaced without moving the checkout. The
        # primary .git directory itself changes when we publish the journal.
        if not stat.S_ISDIR(marker_stamp[0]):
            metadata_stamps[marker] = marker_stamp
        pending = [common / 'refs' / 'replace']
        while pending:
            path = pending.pop()
            stamp = session_file_stamp(path)
            metadata_stamps[path] = stamp
            if stamp is not None and stat.S_ISDIR(stamp[0]):
                pending.extend(path.iterdir())
        # A symlinked ancestor can preserve the file stamp while hiding the path from Git.
        for parent in Path(file_path).parents:
            if parent != Path('.'):
                path = root / parent
                # Writing a fence changes the registry directory's timestamps.
                metadata_stamps[path] = session_file_stamp(path, directory_times=path != lock_file_path(root).parent)
        return SessionReleaseInputs(config, attrs, metadata_stamps)
    except (LockError, OSError, subprocess.TimeoutExpired):
        return None


def session_clean_inputs(root: Path, file_path: str,
                         entry: dict[str, Any]) -> tuple[SessionReleaseInputs, bytes | None] | None:
    if not session_release_ready(root, file_path, entry):
        return None
    before = session_release_inputs(root, file_path)
    if before is not None:
        # Coarse timestamps can miss an in-place edit after Git reads the file.
        path = root / file_path
        try:
            content = read_claim_input(lambda: session_file_content(path))
            if (session_release_ready(root, file_path, entry, check_clean=True)
                    and before == session_release_inputs(root, file_path)
                    and content == read_claim_input(lambda: session_file_content(path))):
                return before, content
        except (LockError, OSError):
            pass
    return None


def prepare_claim_releases(
    args: argparse.Namespace, repo_root: Path, all_locks: dict[str, list[dict[str, Any]]],
) -> dict[tuple[Path, str], tuple[dict[str, Any], SessionReleaseInputs, bytes | None]]:
    # Git status can run external filters; this check must be outside the mutex.
    agent = resolve_agent(args)
    session_owner = session_lock_owner()
    prepared = {}
    for file_path in {normalize_repo_path(repo_root, file) for file in args.files}:
        for entry in all_locks.get(file_path, []):
            root = Path(entry['_worktree'])
            if not entry.get('session_release'):
                continue
            if (root == repo_root and owner_matches(entry, args.branch, agent)
                    and (not session_owner or entry.get('session_owner') == session_owner)):
                continue
            inputs = session_clean_inputs(root, file_path, entry)
            if inputs is not None:
                prepared[(root, file_path)] = (entry, *inputs)
    return prepared


def session_pending_handoffs(repo_root: Path) -> dict[str, list[dict[str, Any]]]:
    pending: dict[str, list[dict[str, Any]]] = {}
    try:
        requests = list(handoff_dir(repo_root).iterdir())
    except FileNotFoundError:
        return pending
    for path in requests:
        if path.suffix == '.json':
            request = read_handoff(path)
            if not request.get('commit'):
                pending.setdefault(request['file'], []).append(request['owner'])
    return pending


def session_release_file(repo_root: Path, root: Path, file_path: str,
                         claim: dict[str, Any]) -> None:
    path = root / file_path
    try:
        before = session_file_stamp(path)
        # Git cannot verify special files or directories (including submodules).
        if before is not None and not (stat.S_ISREG(before[0]) or stat.S_ISLNK(before[0])):
            return
        branch, head = session_head(root)
        index = Path(run_git(['rev-parse', '--path-format=absolute', '--git-path', 'index'],
                             cwd=root, path_output=True))
        index_before = session_file_stamp(index)
        tracked = session_index_entry(root, file_path)

        # Inspect Git status outside the shared mutex.
        if session_release_inputs(root, file_path) is None or not session_file_is_clean(root, file_path, head):
            return
        # Check the live staged diff in case a soft reset raced the HEAD read.
        if run_git(['--literal-pathspecs', 'diff', '--cached', '--name-only',
                    '--no-renames', '-z', *(['HEAD'] if head else []), '--', file_path], cwd=root, timeout=5):
            return

        with cross_worktree_lock(repo_root) as (journal, _):
            state = load_state(root)
            locks = state['locks']
            if (locks.get(file_path) != claim
                    or {**claim, '_worktree': str(root)} in session_pending_handoffs(repo_root).get(file_path, [])
                    or session_file_stamp(index) != index_before):
                return
            # Publishing an intent, not deleting a claim, lets the next
            # acquirer reject it if an edit races this rename or the worker dies.
            proof = {
                'branch': branch,
                'head': head,
                'index': tracked,
                'file': list(before or ()),
            }
            candidate = {**claim, 'session_release': proof}
            if (candidate != claim and session_release_ready(root, file_path, candidate)
                    and common_git_dir(root) == journal.parent):
                locks[file_path] = candidate
                write_state(root, state)
    except (LockError, OSError, subprocess.TimeoutExpired) as exc:
        print(f'[agent-file-locks] Keeping {file_path!r} in {root}: {exc}', file=sys.stderr)


def cmd_session_end(client: str, repo_root: Path, cutoff: float) -> int:
    try:
        event = json.load(sys.stdin)
    except ValueError:
        return 0
    if not isinstance(event, dict) or event.get('hook_event_name') != 'SessionEnd':
        return 0
    # Claude also emits SessionEnd on in-process clear/resume. Leave those
    # claims alone; only release on documented exit reasons.
    reasons = ('other',) if client == 'codex' else ('prompt_input_exit', 'logout', 'other')
    session_id = event.get('session_id')
    if not isinstance(session_id, str) or not session_id.strip() or event.get('reason') not in reasons:
        return 0
    owner = f'{client}:{session_id.strip()}'

    candidates = []
    with cross_worktree_lock(repo_root):
        pending = session_pending_handoffs(repo_root)
        for root in list_worktree_roots(repo_root):
            try:
                locks = load_state(root)['locks']
            except (LockError, OSError, UnicodeDecodeError) as exc:
                print(f'[agent-file-locks] Skipping lock registry in {root}: {exc}', file=sys.stderr)
                continue
            for file_path, entry in locks.items():
                if (entry.get('session_owner') == owner and not entry.get('handoff_id')
                        and {**entry, '_worktree': str(root)} not in pending.get(file_path, [])):
                    claimed_at = parse_iso_epoch(str(entry.get('claimed_at', '')))
                    if claimed_at is not None and claimed_at < cutoff:
                        candidates.append((root, file_path, entry))
    for root, file_path, claim in candidates:
        session_release_file(repo_root, root, file_path, claim)
    return 0


def cmd_reap(args: argparse.Namespace, repo_root: Path) -> int:
    # Clear locks that are stale by any of three criteria:
    #
    # 1. TTL-expired (existing): worktree has no live process AND the lock is
    #    older than the TTL.  This handles crashed/forgotten idle lanes.
    #
    # 2. Merged-branch (new): the owning branch has a merged PR (detected via
    #    `gh pr list --head <branch> --state merged`, falling back to
    #    `git merge-base --is-ancestor`).  Stale regardless of TTL or live
    #    process — the branch landed; the lock is obsolete.  Fails safe: a
    #    network/gh error keeps the lock and prints one warning per run.
    #
    # 3. Worktree-branch-mismatch (new): the worktree that holds the lock is
    #    now checked out on a DIFFERENT branch than the lock's owner branch.
    #    The agent that made the claim has left; the lock is orphaned.  Stale
    #    regardless of TTL or live process.  Only triggered when the current
    #    branch is determinable — unknown branch means fail safe (keep lock).
    ttl_hours = resolve_ttl_hours(args)
    ttl_seconds = ttl_hours * 3600.0
    now = now_epoch()
    roots = list_worktree_roots(repo_root)

    # Load every worktree's state once so we can collect all unique branches
    # before issuing any forge calls (one gh call per branch, not per entry).
    worktree_states: dict[Path, dict[str, Any]] = {}
    all_branches: set[str] = set()
    for root in roots:
        try:
            state = load_state(root)
            worktree_states[root] = state
            for entry in state['locks'].values():
                b = str(entry.get('branch', ''))
                if b:
                    all_branches.add(b)
        except LockError as exc:
            raise LockError(
                f'cannot safely inspect sibling lock registry in {root}; '
                'reap operation blocked'
            ) from exc

    # Determine which branches are merged (batch: one gh call per branch).
    # Disabled when --no-merged-check is passed or GUARDEX_LOCK_MERGED_CHECK=0.
    merged_check_disabled = (
        getattr(args, 'no_merged_check', False)
        or not env_truthy(os.environ.get(LOCK_MERGED_CHECK_ENV, '1'))
    )
    merged_branches: set[str] = set()
    if not merged_check_disabled and all_branches:
        gh_bin = os.environ.get(LOCK_GH_BIN_ENV, '').strip() or shutil.which('gh') or 'gh'
        gh_warned: list[bool] = [False]
        for branch in sorted(all_branches):  # sorted for deterministic output
            result = is_branch_merged(branch, repo_root, gh_bin, gh_warned)
            if result is True:
                merged_branches.add(branch)

    # Process each worktree.
    reaped: list[tuple[str, str, str, int, str]] = []  # root, file, branch, age_h, reason
    for root in roots:
        state = worktree_states.get(root)
        if state is None:
            continue
        locks = state['locks']
        if not locks:
            continue

        worktree_has_live = has_live_process_in_worktree(root)
        wt_branch = get_worktree_branch(root)  # None if indeterminate

        survivors: dict[str, Any] = {}
        changed = False
        for file_path, entry in locks.items():
            branch = str(entry.get('branch', ''))
            claimed = parse_iso_epoch(str(entry.get('claimed_at', '')))
            age_hours = int((now - claimed) // 3600) if claimed is not None else 0

            reason: str | None = None

            # Criterion 2: merged branch — stale regardless of TTL or live process.
            if branch and branch in merged_branches:
                reason = 'merged-branch'

            # Criterion 3: worktree switched to a different branch — orphaned lock.
            elif wt_branch is not None and branch and wt_branch != branch:
                reason = 'branch-switched'

            # Criterion 1 (original): TTL expired with no live process.
            elif not worktree_has_live and claimed is not None and (now - claimed) >= ttl_seconds:
                reason = 'ttl'

            if reason:
                reaped.append((str(root), file_path, branch, age_hours, reason))
                changed = True
            else:
                survivors[file_path] = entry

        if changed and not args.dry_run:
            write_state(root, {**state, 'locks': survivors})

    if not reaped:
        print(f'[agent-file-locks] reap: no stale locks (ttl={int(ttl_hours)}h, scanned {len(roots)} worktree(s)).')
        return 0
    label = '[agent-file-locks] [dry-run] would reap' if args.dry_run else '[agent-file-locks] reaped'
    print(f'{label} {len(reaped)} stale lock(s) (ttl={int(ttl_hours)}h):')
    for root, file_path, branch, age_hours, reason in reaped:
        if reason == 'ttl':
            detail = f'idle {age_hours}h'
        elif reason == 'merged-branch':
            detail = 'merged PR'
        else:
            detail = reason  # branch-switched or future reasons
        print(f'  - {file_path} | {branch} | {detail} | {root}')
    return 0


def cmd_status(args: argparse.Namespace, repo_root: Path) -> int:
    # Union across worktrees so status reflects what claim/validate now enforce —
    # a sibling worktree's claims would otherwise be invisible here.
    journal = common_git_dir(repo_root) / 'agent-file-locks.pending.json'
    generation = journal.with_suffix('.generation')

    def read_generation() -> bytes:
        try:
            return generation.read_bytes()
        except FileNotFoundError:
            return b''
        except OSError as exc:
            raise LockError(f'cannot read the claim transfer generation: {exc}') from exc

    transfer_at_start = read_generation()
    def pending_transfer() -> bool:
        return journal.exists() or journal.with_suffix('.cleanup').exists()

    if pending_transfer():
        # Recover an interrupted transfer, but don't wait on a live claimant
        # or run the status scan while holding the repository-wide mutex.
        with cross_worktree_lock(repo_root, blocking=False) as acquired:
            if acquired is None:
                raise LockError('claim transfer in progress; retry status')
    agent_filter = resolve_agent(args)
    roots = list_worktree_roots(repo_root)
    known_branches = known_branch_names(repo_root)
    pending = None

    rows: list[tuple[str, str, str, str, bool, str]] = []
    for root in roots:
        can_transfer = None
        try:
            locks = load_state(root)['locks']
        except LockError as exc:
            raise LockError(
                f'cannot safely inspect sibling lock registry in {root}; '
                'status is unavailable'
            ) from exc
        for file_path, entry in locks.items():
            if is_orphaned_local_lock(repo_root, entry, known_branches):
                continue
            branch = str(entry.get('branch', ''))
            if args.branch and branch != args.branch:
                continue
            agent = str(entry.get('agent', ''))
            if agent_filter and agent != agent_filter:
                continue
            if entry.get('session_release'):
                if can_transfer is None:
                    try:
                        anchor = shared_claim_root(repo_root, journal.parent)
                        claim_worktree_registration(root, anchor, journal.parent)
                        can_transfer = True
                    except (LockError, OSError):
                        can_transfer = False
                if pending is None:
                    pending = session_pending_handoffs(repo_root)
                if (can_transfer and {**entry, '_worktree': str(root)} not in pending.get(file_path, [])
                        and session_clean_inputs(root, file_path, entry) is not None):
                    continue
            claimed_at = str(entry.get('claimed_at', ''))
            allow_delete = bool(entry.get('allow_delete', False))
            rows.append((file_path, branch, agent, claimed_at, allow_delete, str(root)))
    if pending_transfer() or read_generation() != transfer_at_start:
        raise LockError('claim transfer overlapped the scan; retry status')
    rows.sort()

    if not rows:
        print('[agent-file-locks] No active locks.')
        return 0

    multi = len(roots) > 1
    print('[agent-file-locks] Active locks:')
    for file_path, branch, agent, claimed_at, allow_delete, worktree in rows:
        delete_flag = ' delete-ok' if allow_delete else ''
        agent_flag = f' [{agent}]' if agent else ''
        # Annotate the worktree only when there is more than one, so a single-
        # worktree repo's output is unchanged.
        wt_flag = f' @ {worktree}' if multi else ''
        print(f'  - {file_path} | {branch}{agent_flag} | {claimed_at}{delete_flag}{wt_flag}')
    return 0


def check_pending_claim_paths(pending: set[str], files: list[str]) -> None:
    if not pending.isdisjoint(files):
        raise LockError('cannot recover the interrupted claim: a worktree is unavailable')


def cmd_validate(args: argparse.Namespace, repo_root: Path, pending: set[str]) -> int:
    agent = resolve_agent(args)

    if args.staged:
        file_changes = staged_changes(repo_root)
    else:
        file_changes = [('M', normalize_repo_path(repo_root, p)) for p in args.files]

    file_changes = [
        (status, file_path)
        for status, file_path in file_changes
        if file_path and file_path != LOCK_FILE_RELATIVE.as_posix()
    ]
    if not file_changes:
        return 0
    check_pending_claim_paths(pending, [file_path for _, file_path in file_changes])

    missing: list[str] = []
    foreign: list[tuple[str, str]] = []
    delete_not_allowed: list[str] = []
    guardrail_delete_blocked: list[str] = []

    allow_guardrail_delete = env_truthy(os.environ.get(ALLOW_GUARDRAIL_DELETE_ENV))

    # Enforce claims across ALL worktrees: a file owned by another agent in a
    # sibling worktree blocks this commit, not just one claimed in this worktree.
    all_locks = load_all_locks(repo_root)
    for status, file_path in file_changes:
        owners = all_locks.get(file_path, [])
        if not owners:
            if not args.allow_unclaimed:
                missing.append(file_path)
            elif status == 'D' and file_path in CRITICAL_GUARDRAIL_PATHS and not allow_guardrail_delete:
                guardrail_delete_blocked.append(file_path)
            continue

        foreign_owners = [e for e in owners if not owner_matches(e, args.branch, agent)]
        if foreign_owners:
            foreign.append((file_path, owner_label(foreign_owners[0])))
            continue

        if status == 'D':
            if file_path in CRITICAL_GUARDRAIL_PATHS and not allow_guardrail_delete:
                guardrail_delete_blocked.append(file_path)

            mine = next((e for e in owners if owner_matches(e, args.branch, agent)), None)
            allow_delete = bool(mine.get('allow_delete', False)) if mine else False
            if not allow_delete:
                delete_not_allowed.append(file_path)

    if not missing and not foreign and not delete_not_allowed and not guardrail_delete_blocked:
        return 0

    print('[agent-file-locks] Commit blocked: staged files must be safely claimed by this owner first.', file=sys.stderr)
    if missing:
        print('  Unclaimed files:', file=sys.stderr)
        for file_path in missing:
            print(f'    - {file_path}', file=sys.stderr)
    if foreign:
        print('  Files claimed by another owner:', file=sys.stderr)
        for file_path, owner in foreign:
            print(f'    - {file_path} (owner: {owner})', file=sys.stderr)
    if delete_not_allowed:
        print('  Delete not approved for claimed files:', file=sys.stderr)
        for file_path in delete_not_allowed:
            print(f'    - {file_path}', file=sys.stderr)
        print('    Approve explicit deletions with one of:', file=sys.stderr)
        print(
            f'      gx locks claim --branch "{args.branch}" --allow-delete <file...>',
            file=sys.stderr,
        )
        print(
            f'      gx locks allow-delete --branch "{args.branch}" <file...>',
            file=sys.stderr,
        )
    if guardrail_delete_blocked:
        print('  Critical guardrail file deletion blocked:', file=sys.stderr)
        for file_path in guardrail_delete_blocked:
            print(f'    - {file_path}', file=sys.stderr)
        print(
            f'    To intentionally allow this rare operation, set {ALLOW_GUARDRAIL_DELETE_ENV}=1 for the commit command.',
            file=sys.stderr,
        )

    print('\nClaim files with:', file=sys.stderr)
    print(f'  gx locks claim --branch "{args.branch}" <file...>', file=sys.stderr)
    return 1


def add_agent_arg(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        '--agent',
        default=None,
        help=f'Owner agent id (defaults to ${AGENT_ID_ENV}); scopes ownership within a shared branch',
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description='Concurrent agent file-lock utility')
    sub = parser.add_subparsers(dest='command', required=True)
    session_end = sub.add_parser('session-end', help='Process a client SessionEnd JSON hook on stdin')
    session_end.add_argument('client', choices=SESSION_ENV)
    session_end.add_argument('--cutoff', type=float, help=argparse.SUPPRESS)

    claim = sub.add_parser('claim', help='Claim file locks for a branch')
    claim.add_argument('--branch', required=True, help='Owner branch name (e.g., agent/foo/...)')
    add_agent_arg(claim)
    claim.add_argument(
        '--allow-delete',
        action='store_true',
        help='Mark these files as explicitly approved for deletion by this branch',
    )
    claim.add_argument('files', nargs='+', help='Files to claim (repo-relative or absolute)')

    allow_delete = sub.add_parser('allow-delete', help='Enable delete approval on already claimed files')
    allow_delete.add_argument('--branch', required=True, help='Owner branch name')
    add_agent_arg(allow_delete)
    allow_delete.add_argument('files', nargs='+', help='Files to mark as delete-approved')

    release = sub.add_parser('release', help='Release file locks for a branch')
    release.add_argument('--branch', required=True, help='Owner branch name')
    add_agent_arg(release)
    release.add_argument('files', nargs='*', help='Optional files; omit to release all branch locks')

    request = sub.add_parser('handoff-request', help='Ask the current file owner to transfer a local worktree lock')
    request.add_argument('file', help='File to request (repo-relative or absolute)')
    handoffs = sub.add_parser('handoffs', allow_abbrev=False, help='List pending and approved local handoffs')
    handoffs.add_argument('--mine', action='store_true', help='Show pending requests for this owner worktree')
    handoffs.add_argument('--json', action='store_true', help='Emit owner requests as JSON (requires --mine)')
    ack = sub.add_parser('handoff-ack', help='Acknowledge a request without transferring the lock')
    ack.add_argument('id', help='Handoff request id')
    approve = sub.add_parser('handoff-approve', help='Approve a request from the current owner worktree')
    approve.add_argument('id', help='Handoff request id')
    approve.add_argument('--check', help='Verification command to pass to the recipient (not executed)')

    status = sub.add_parser('status', help='Show lock status')
    status.add_argument('--branch', help='Filter by branch')
    add_agent_arg(status)

    reap = sub.add_parser(
        'reap',
        help=(
            'Clear stale locks: TTL-expired idle lanes, merged-branch locks '
            '(branch PR merged regardless of TTL), and worktrees switched to a '
            'different branch.'
        ),
    )
    reap.add_argument(
        '--ttl-hours',
        type=float,
        default=None,
        help=f'Idle hours before a lock is stale (default {int(DEFAULT_LOCK_TTL_HOURS)}h or ${LOCK_TTL_HOURS_ENV})',
    )
    reap.add_argument('--dry-run', action='store_true', help='Report stale locks without removing them')
    reap.add_argument(
        '--no-merged-check',
        action='store_true',
        help='Skip merged-branch and branch-switched checks; only apply the TTL criterion',
    )

    validate = sub.add_parser('validate', help='Validate staged files are locked by branch')
    validate.add_argument('--branch', required=True, help='Owner branch name')
    add_agent_arg(validate)
    validate.add_argument('--staged', action='store_true', help='Validate staged files from git index')
    validate.add_argument(
        '--allow-unclaimed',
        action='store_true',
        help='Allow unclaimed files while still rejecting foreign claims',
    )
    validate.add_argument('files', nargs='*', help='Files to validate when --staged is not used')

    return parser


def dispatch_command(args: argparse.Namespace, repo_root: Path, pending: set[str]) -> int:
    if args.command == 'claim':
        raise LockError('claim must run while holding the adaptive direct-session lock')
    if args.command == 'allow-delete':
        return cmd_allow_delete(args, repo_root, pending)
    if args.command == 'release':
        return cmd_release(args, repo_root, pending)
    if args.command == 'handoff-request':
        return cmd_handoff_request(args, repo_root)
    if args.command == 'handoff-ack':
        return cmd_handoff_ack(args, repo_root)
    if args.command == 'handoffs':
        return cmd_handoffs(args, repo_root)
    if args.command == 'reap':
        return cmd_reap(args, repo_root)
    if args.command == 'validate':
        if not args.staged and not args.files:
            raise LockError('validate requires --staged or one or more file paths')
        return cmd_validate(args, repo_root, pending)
    raise LockError(f'Unknown command: {args.command}')


def main() -> int:
    started_at = now_epoch()
    parser = build_parser()
    args = parser.parse_args()
    if args.command == 'handoffs' and args.json and not args.mine:
        parser.error('handoffs --json requires --mine')

    try:
        if args.command == 'session-end':
            for name in run_git(['rev-parse', '--local-env-vars'], cwd=Path.cwd()).splitlines():
                os.environ.pop(name, None)
        repo_root = resolve_repo_root()
        if args.command == 'session-end':
            cutoff = started_at if args.cutoff is None else args.cutoff
            if not math.isfinite(cutoff):
                raise LockError('Invalid session-end cutoff')
            return cmd_session_end(args.client, repo_root, cutoff)
        if args.command == 'status':
            return cmd_status(args, repo_root)
        if args.command == 'claim':
            with cross_worktree_lock(repo_root, allow_pending=True) as (journal, pending):
                all_locks = load_all_locks(repo_root)
                if not any(entry.get('session_release') for raw in args.files
                           for entry in all_locks.get(normalize_repo_path(repo_root, raw), [])):
                    with adaptive_direct_owner_lock(repo_root) as adaptive_owner:
                        return cmd_claim(args, repo_root, adaptive_owner, journal, all_locks, {}, pending)
            prepared = prepare_claim_releases(args, repo_root, all_locks)
            with cross_worktree_lock(repo_root, allow_pending=True) as (journal, pending):
                with adaptive_direct_owner_lock(repo_root) as adaptive_owner:
                    return cmd_claim(args, repo_root, adaptive_owner, journal, load_all_locks(repo_root),
                                     prepared, pending)
        # Recover interrupted claims before changing or enforcing ownership.
        scoped = args.command in ('validate', 'allow-delete') or (args.command == 'release' and bool(args.files))
        with cross_worktree_lock(repo_root, allow_pending=scoped) as (_, pending):
            if args.command == 'handoff-approve':
                with adaptive_direct_owner_lock(repo_root) as adaptive_owner:
                    if adaptive_owner:
                        raise LockError('Handoff blocked while an adaptive direct session owns the primary checkout')
                    return cmd_handoff_approve(args, repo_root)
            return dispatch_command(args, repo_root, pending)
    except ClaimConflict as exc:
        return report_claim_conflict(repo_root, exc)
    except LockError as exc:
        print(f'[agent-file-locks] {exc}', file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
