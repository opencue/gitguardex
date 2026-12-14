#!/usr/bin/env python3
"""PreToolUse hook — enforce guardrail skills before Bash/Edit/Write operations."""

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from fnmatch import fnmatch
from pathlib import Path

# gx-hook-state-lock-v4: never write import caches outside the lock.
sys.dont_write_bytecode = True

try:
    import fcntl
except ImportError:  # non-POSIX: exclusive adaptive sessions must fail closed
    fcntl = None

try:
    from _analytics import emit_event
except ImportError:

    def emit_event(*_a: object, **_k: object) -> None:
        pass


MAIN_RS_REL_PATH = "rust/codex-lb-runtime/src/main.rs"
MAIN_RS_LOCK_REL_PATH = ".omx/locks/rust-main-rs.lock.json"
PROTECTED_BRANCHES = {"dev", "main", "master"}
DEFAULT_MAIN_RS_INTEGRATOR_AGENT = os.environ.get("MAIN_RS_INTEGRATOR_AGENT", "integrator")
PROTECTED_BRANCH_EDIT_OVERRIDE_ENV = "ALLOW_CODE_EDIT_ON_PROTECTED_BRANCH"
SHELL_GUARD_OVERRIDE_ENV = "ALLOW_BASH_ON_NON_AGENT_BRANCH"
PRIMARY_WORKTREE_AGENT_EDIT_OVERRIDE_ENV = "ALLOW_CODE_EDIT_ON_PRIMARY_WORKTREE"
ADAPTIVE_SESSION_LEASE_SECONDS_ENV = "GUARDEX_ADAPTIVE_SESSION_LEASE_SEC"
DEFAULT_ADAPTIVE_SESSION_LEASE_SECONDS = 900.0
# Branch namespace policy.
#
# By default ANY branch that is not a protected base (main/dev/master, plus any
# repo-configured protected branch) counts as agent-managed and is safe to edit
# or commit on. The load-bearing rule is only that you are OFF the protected
# base, so `vendor/x`, `feat/y`, or any ad-hoc name works without ceremony.
#
# Lockdown mode: set GUARDEX_AGENT_BRANCH_PREFIXES_ONLY=1 to restrict
# agent-managed branches to an explicit GUARDEX_AGENT_BRANCH_PREFIXES allowlist
# (comma- or space-separated). The defaults below cover the common agentic-CLI
# namespaces and seed that allowlist in lockdown mode:
#   - "agent/"   — GitGuardex / Codex / generic agent branches
#   - "claude/"  — Claude Code session branches (e.g. claude/improve-X-Segmk)
#   - "codex/"   — Codex Cloud session branches
#   - "cursor/"  — Cursor background-agent branches
AGENT_BRANCH_PREFIXES_ENV = "GUARDEX_AGENT_BRANCH_PREFIXES"
AGENT_BRANCH_PREFIXES_EXCLUSIVE_ENV = "GUARDEX_AGENT_BRANCH_PREFIXES_ONLY"
DEFAULT_AGENT_BRANCH_PREFIXES = ("agent/", "claude/", "codex/", "cursor/")
PATCH_FILE_HEADER_RE = re.compile(
    r"^\*\*\* (?:Update|Add|Delete) File:\s+(.+?)\s*$",
    re.MULTILINE,
)

SHELL_ENV_PREFIX_RE = re.compile(r"^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+")
SHELL_OUTPUT_REDIRECT_TOKENS = {">", ">>", ">|", "&>", "&>>", ">&", ">>&"}
SHELL_OUTPUT_REDIRECT_FALLBACK_RE = re.compile(
    r"(^|\s)(?:&>>|&>|[0-9]*(?:>\||>>|>|>&|>>&))"
)
SHELL_ALLOWED_SEGMENTS = (
    re.compile(r"^(?:cd|pwd|true|false|echo|printf|export|unset|set(?:\s+-[A-Za-z-]+)?)\b"),
    # Read-only version probes: harmless, frequent on session start.
    re.compile(r"^(?:node|npm|pnpm|yarn|python|python3|ruby|go|java|cargo|rustc|deno|bun)\s+--version\b"),
    re.compile(r"^(?:node|npm|pnpm|yarn|python|python3|ruby|go|java|cargo|rustc|deno|bun)\s+-v\b"),
    re.compile(r"^git\s+(?:status|rev-parse|symbolic-ref|branch|log|show|diff|fetch|remote|config\s+--get|worktree\s+list|ls-files|submodule\s+status|stash\s+(?:list|show))\b"),
    # Safe sync: fast-forward / rebase pulls cannot move primary onto a divergent state.
    re.compile(r"^git\s+pull(?:\s+--ff-only|\s+--rebase|\s+origin\s+\S+)?\s*$"),
    re.compile(r"^git\s+pull\s+--ff-only(?:\s+\S+){0,2}\s*$"),
    re.compile(r"^git\s+pull\s+--rebase(?:\s+\S+){0,2}\s*$"),
    # Pushing/checking out branches in any recognized agent namespace is safe.
    # The capture group lists each default prefix; extra prefixes from
    # GUARDEX_AGENT_BRANCH_PREFIXES are honored at branch-detection time, so
    # these regexes only need to cover the built-in namespaces.
    re.compile(r"^git\s+push(?:\s+(?:-u|--set-upstream))?\s+\S+\s+(?:agent|claude|codex|cursor)/[^\s]+(?:\s|$)"),
    re.compile(r"^git\s+push(?:\s+(?:-u|--set-upstream))?\s+\S+\s+HEAD:(?:agent|claude|codex|cursor)/[^\s]+(?:\s|$)"),
    re.compile(
        r"^gh\s+(?:auth\s+status|repo\s+view|pr\s+(?:list|view|checks|status|create|edit|comment|review|ready|reopen|merge)|issue\s+(?:list|view|status|create|comment)|run\s+(?:list|view|watch)|workflow\s+(?:list|view|run))\b"
    ),
    re.compile(r"^git\s+(?:checkout|switch)\s+(?:agent|claude|codex|cursor)/[^\s]+(?:\s|$)"),
    re.compile(r"^(?:ls|cat|head|tail|wc|nl|sed\s+-n|rg|find|stat|du|df|ps|ss|which|command\s+-v)\b"),
    # All gitguardex CLI subcommands are themselves safety-aware; trust them on protected branches.
    re.compile(r"^(?:gx|guardex|gitguardex|multiagent-safety)\s+\S+\b"),
    re.compile(r"^python3?\s+scripts/(?:agent-file-locks\.py|main_rs_lock\.py)\s+(?:status|list|validate)\b"),
    re.compile(
        r"^(?:bash\s+)?(?:(?:\.{1,2}/)?scripts|(?:/|~)[^\s]*/scripts)/(?:agent-branch-start\.sh|agent-branch-finish\.sh|agent-pivot\.sh|codex-agent\.sh|install-agent-git-hooks\.sh)\b"
    ),
)

ADAPTIVE_DIRECT_SHELL_ALLOWED_SEGMENTS = (
    re.compile(
        r"^git\s+(?:add|push)(?:\s|$)|^git\s+commit(?![^\n]*\s(?:-[A-Za-z]*[pi][A-Za-z]*|--(?:patch|interactive))(?:\s|$))(?:\s|$)"
    ),
    re.compile(r"^(?:pytest|mypy|pyright|tsc)(?:\s|$)"),
    re.compile(r"^python3?\s+-m\s+(?:pytest|mypy)(?:\s|$)"),
    re.compile(r"^cargo\s+(?:build|check|clippy|test)(?:\s|$)"),
    re.compile(r"^go\s+(?:build|test|vet)(?:\s|$)"),
)


def load_skill_rules() -> dict:
    """Load skill-rules.json relative to this hook's location."""
    hook_dir = Path(__file__).resolve().parent
    rules_path = hook_dir.parent / "skills" / "skill-rules.json"
    with open(rules_path) as f:
        return json.load(f)


def load_session_state(session_id: str) -> dict:
    """Load session state for tracking which skills have been used."""
    hook_dir = Path(__file__).resolve().parent
    state_path = hook_dir / "state" / f"skills-used-{session_id}.json"
    if state_path.exists():
        try:
            with open(state_path) as f:
                return json.load(f)
        except (json.JSONDecodeError, ValueError):
            pass
    return {"suggestedSkills": [], "usedSkills": []}


def match_path_patterns(file_path: str, patterns: list[str]) -> bool:
    """Check if file_path matches any glob pattern."""
    return any(fnmatch(file_path, pat) for pat in patterns)


def match_content_patterns(file_path: str, patterns: list[str]) -> bool:
    """Check if file content matches any regex pattern."""
    try:
        content = Path(file_path).read_text(errors="ignore")
        return any(re.search(pat, content) for pat in patterns)
    except (FileNotFoundError, PermissionError):
        return False


def check_pass_state(pass_state_file: str) -> bool:
    """Check if a pass state file exists and has result=PASS."""
    hook_dir = Path(__file__).resolve().parent
    state_path = hook_dir / "state" / pass_state_file
    if not state_path.exists():
        return False
    try:
        data = json.loads(state_path.read_text())
        return data.get("result") == "PASS"
    except (json.JSONDecodeError, PermissionError):
        return False


def check_file_markers(file_path: str, markers: list[str]) -> bool:
    """Check if file contains any skip markers."""
    try:
        content = Path(file_path).read_text(errors="ignore")
        return any(marker in content for marker in markers)
    except (FileNotFoundError, PermissionError):
        return False


def find_repo_root(file_path: str) -> Path:
    """Resolve repository root by walking up from file path until .git is found."""
    candidate = Path(file_path).resolve()
    for parent in [candidate, *candidate.parents]:
        git_dir = parent / ".git"
        if git_dir.exists():
            return parent
    return Path.cwd()


def normalize_path(value: str) -> str:
    return value.replace("\\", "/")


def resolve_repo_root(file_path: str, cwd: str) -> Path:
    # The GUARDED repo is the one the session is working in (cwd), not whatever
    # repo the target file happens to live in. Resolve from cwd first so a hook
    # installed in repo A never applies A's branch protection to a file inside an
    # unrelated repo B — e.g. a version-controlled `~/.claude/.../memory` dir that
    # is its own git repo on its own `main` branch. `path_within_repo` then keeps
    # cross-repo / out-of-repo targets out of scope.
    if cwd:
        return find_repo_root(cwd)
    if file_path:
        return find_repo_root(file_path)
    return Path.cwd()


def resolve_target_path(target: str, repo_root: Path, cwd: str) -> Path:
    """Absolute, canonicalized path for a tool target.

    Relative targets resolve against the session cwd (which is inside the repo),
    absolute targets are taken as-is; both are `.resolve()`d so `..`/symlinks are
    canonicalized. Shared by containment checks and per-target branch resolution
    so they agree on exactly which file an edit lands on.
    """
    candidate = Path(target).expanduser()
    if not candidate.is_absolute():
        base = Path(cwd) if cwd else repo_root
        candidate = base / candidate
    return candidate.resolve()


def path_within_repo(target: str, repo_root: Path, cwd: str) -> bool:
    """True when `target` resolves to a path inside the guarded repo working tree.

    The edit guard exists to protect the repo's checkout. A write to a file that
    is NOT inside the repo (e.g. `~/.claude/.../memory/*.md`, `/tmp` scratch)
    cannot touch the protected branch, so it must never be blocked — even when
    the current cwd's repo happens to be on a protected branch. Relative targets
    resolve against the session cwd (which is inside the repo); absolute targets
    outside the repo return False. Both sides are `.resolve()`d, so `..` and
    symlinks are canonicalized before the containment check — a symlink inside
    the repo that points OUT (e.g. `<repo>/link -> /etc`) is intentionally
    treated as out-of-repo, since the write lands outside the protected tree.
    """
    if not target:
        return False
    try:
        candidate = resolve_target_path(target, repo_root, cwd)
        candidate.relative_to(Path(repo_root).resolve())
        return True
    except (ValueError, OSError):
        return False


def normalize_guardex_toggle(raw: str | None) -> bool | None:
    if raw is None:
        return None
    normalized = raw.strip().lower()
    if not normalized:
        return None
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    return None


def read_repo_dotenv_var(repo_root: Path, name: str) -> str | None:
    env_path = repo_root / ".env"
    if not env_path.exists():
        return None
    pattern = re.compile(rf"^\s*(?:export\s+)?{re.escape(name)}\s*=\s*(.*)$")
    try:
        lines = env_path.read_text(errors="ignore").splitlines()
    except OSError:
        return None
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        match = pattern.match(line)
        if not match:
            continue
        value = re.sub(r"\s+#.*$", "", match.group(1)).strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        return value
    return None


def guardex_repo_is_enabled(repo_root: Path) -> bool:
    env_value = normalize_guardex_toggle(os.environ.get("GUARDEX_ON"))
    if env_value is not None:
        return env_value
    dotenv_value = normalize_guardex_toggle(read_repo_dotenv_var(repo_root, "GUARDEX_ON"))
    if dotenv_value is not None:
        return dotenv_value
    return True


def guardex_worktree_mode(repo_root: Path) -> str:
    raw = os.environ.get("GUARDEX_WORKTREE_MODE")
    if not raw:
        raw = read_repo_dotenv_var(repo_root, "GUARDEX_WORKTREE_MODE")
    if not raw:
        try:
            result = subprocess.run(
                ["git", "config", "--local", "--get", "multiagent.worktreeMode"],
                cwd=repo_root,
                env=_clean_git_env(),
                check=False,
                capture_output=True,
                text=True,
            )
            if result.returncode == 0:
                raw = result.stdout.strip()
        except OSError:
            raw = ""
    return "adaptive" if (raw or "").strip().lower() == "adaptive" else "always"


def _clean_git_env() -> dict[str, str]:
    env = dict(os.environ)
    for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"):
        env.pop(name, None)
    return env


def has_shared_agent_activity(repo_root: Path) -> bool:
    try:
        if "GUARDEX_SHARED_STATE" in os.environ:
            mode = os.environ.get("GUARDEX_SHARED_STATE", "")
        else:
            mode_result = subprocess.run(
                ["git", "config", "--local", "--get", "multiagent.sharedState"],
                cwd=repo_root,
                env=_clean_git_env(),
                check=False,
                capture_output=True,
                text=True,
            )
            if mode_result.returncode not in {0, 1}:
                return True
            mode = mode_result.stdout.strip() if mode_result.returncode == 0 else ""
        if mode.strip().lower() != "git":
            return False

        if "GUARDEX_SHARED_STATE_REMOTE" in os.environ:
            remote = os.environ.get("GUARDEX_SHARED_STATE_REMOTE", "")
        else:
            remote_result = subprocess.run(
                ["git", "config", "--local", "--get", "multiagent.sharedStateRemote"],
                cwd=repo_root,
                env=_clean_git_env(),
                check=False,
                capture_output=True,
                text=True,
            )
            if remote_result.returncode not in {0, 1}:
                return True
            remote = remote_result.stdout.strip() if remote_result.returncode == 0 else "origin"
        remote = remote.strip() or "origin"
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,127}", remote):
            return True

        shared = subprocess.run(
            [
                "git",
                "ls-remote",
                "--refs",
                remote,
                "refs/gitguardex/locks/*",
            ],
            cwd=repo_root,
            env=_clean_git_env(),
            check=False,
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return True
    return shared.returncode != 0 or bool(shared.stdout.strip())


def has_competing_worktree_activity(
    repo_root: Path,
    *,
    include_shared: bool = True,
) -> bool:
    if include_shared and has_shared_agent_activity(repo_root):
        return True
    try:
        result = subprocess.run(
            ["git", "worktree", "list", "--porcelain"],
            cwd=repo_root,
            env=_clean_git_env(),
            check=False,
            capture_output=True,
            text=True,
        )
    except OSError:
        return True
    if result.returncode != 0:
        return True

    primary = repo_root.resolve()
    worktrees = [
        Path(line.removeprefix("worktree ")).resolve()
        for line in result.stdout.splitlines()
        if line.startswith("worktree ")
    ]
    for worktree in worktrees:
        if worktree == primary or not worktree.is_dir():
            continue
        try:
            dirty = subprocess.run(
                ["git", "status", "--porcelain", "--untracked-files=normal"],
                cwd=worktree,
                env=_clean_git_env(),
                check=False,
                capture_output=True,
                text=True,
            )
        except OSError:
            return True
        if dirty.returncode != 0:
            return True
        dirty_paths = [
            line[3:]
            for line in dirty.stdout.splitlines()
            if len(line) > 3
            and not line[3:].startswith(".omx/")
            and not line[3:].startswith(".omc/")
        ]
        if dirty_paths:
            return True

        lock_path = worktree / ".omx" / "state" / "agent-file-locks.json"
        try:
            lock_data = json.loads(lock_path.read_text())
        except FileNotFoundError:
            continue
        except (OSError, json.JSONDecodeError, ValueError):
            return True
        if not isinstance(lock_data, dict):
            return True
        locks = lock_data.get("locks")
        if locks is not None and not isinstance(locks, dict):
            return True
        if locks:
            return True
    return False


def target_has_file_lock(repo_root: Path, file_path: str, session_id: str) -> bool:
    """Fail closed when any foreign local registry claims the edit target."""
    try:
        target_path = Path(file_path)
        lexical_target = target_path.parent.resolve() / target_path.name
        relative_path = lexical_target.relative_to(repo_root.resolve()).as_posix()
    except (OSError, ValueError):
        return False
    try:
        worktree_result = subprocess.run(
            ["git", "worktree", "list", "--porcelain"],
            cwd=repo_root,
            env=_clean_git_env(),
            check=False,
            capture_output=True,
            text=True,
        )
    except OSError:
        return True
    if worktree_result.returncode != 0:
        return True

    for line in worktree_result.stdout.splitlines():
        if not line.startswith("worktree "):
            continue
        lock_path = Path(line.removeprefix("worktree ")) / ".omx" / "state" / "agent-file-locks.json"
        try:
            lock_data = json.loads(lock_path.read_text())
        except FileNotFoundError:
            continue
        except (OSError, json.JSONDecodeError, ValueError):
            return True
        if not isinstance(lock_data, dict):
            return True
        locks = lock_data.get("locks", {})
        if not isinstance(locks, dict):
            return True
        branch = current_branch(repo_root)
        target_prefix = "" if relative_path == "." else f"{relative_path.rstrip('/')}/"
        locked_paths = {
            path.rstrip("/")
            for path, owner in locks.items()
            if not isinstance(owner, dict)
            or str(owner.get("branch", "")) != branch
            or str(owner.get("agent", "")) != session_id
        }
        ancestor_claimed = any(
            locked_path in {"", "."}
            or relative_path == locked_path
            or relative_path.startswith(f"{locked_path}/")
            for locked_path in locked_paths
        )
        if ancestor_claimed or (
            target_prefix and any(path.startswith(target_prefix) for path in locked_paths)
        ) or (not target_prefix and locked_paths):
            return True
    return False


def adaptive_git_lock_error(
    repo_root: Path,
    command: str,
    session_id: str,
    command_cwd: str = "",
) -> str | None:
    """Reject adaptive staging/commits that can touch a claimed path."""
    for segment in split_shell_segments(command):
        tokens = shell_segment_tokens(normalize_shell_segment(segment))
        if len(tokens) < 2 or Path(tokens[0]).name != "git":
            continue
        subcommand = tokens[1]
        if subcommand == "add":
            targets: list[str] = []
            after_separator = False
            unbounded_pathspec = False
            index = 2
            while index < len(tokens):
                token = tokens[index]
                if after_separator:
                    targets.append(token)
                elif token == "--":
                    after_separator = True
                elif token in {"-A", "--all", "-u", "--update"}:
                    pass
                elif token in {"--chmod", "--pathspec-from-file"}:
                    index += 1
                    if token == "--pathspec-from-file":
                        unbounded_pathspec = True
                elif token.startswith("--pathspec-from-file="):
                    unbounded_pathspec = True
                elif token.startswith("-"):
                    pass
                elif token.startswith(":"):
                    unbounded_pathspec = True
                else:
                    targets.append(token)
                index += 1
            if not targets or unbounded_pathspec:
                targets.append(str(repo_root))
            for target in targets:
                target_path = Path(target)
                if not target_path.is_absolute():
                    target_path = Path(command_cwd or repo_root) / target_path
                if target_has_file_lock(repo_root, str(target_path), session_id):
                    return (
                        "BLOCKED: Adaptive git add target is claimed by another agent lane.\n"
                        "Inspect `gx mcp who-owns <file>`, then wait for release or open an isolated lane."
                    )
        elif subcommand == "commit":
            arguments = tokens[2:]
            option_values = {
                "-C",
                "-F",
                "-c",
                "-m",
                "-t",
                "--author",
                "--cleanup",
                "--date",
                "--file",
                "--fixup",
                "--message",
                "--reedit-message",
                "--reuse-message",
                "--squash",
                "--template",
                "--trailer",
            }
            include_all_worktree = False
            pathspecs: list[str] = []
            pathspec_mode = ""
            after_separator = False
            skip_value = False
            for argument in arguments:
                if skip_value:
                    skip_value = False
                elif after_separator:
                    pathspecs.append(argument)
                    if pathspec_mode != "include":
                        pathspec_mode = "only"
                elif argument == "--":
                    after_separator = True
                elif argument in option_values:
                    skip_value = True
                elif argument in {"-a", "--all"}:
                    include_all_worktree = True
                elif argument == "--pathspec-from-file":
                    include_all_worktree = True
                    skip_value = True
                elif argument.startswith("--pathspec-from-file="):
                    include_all_worktree = True
                elif argument.startswith("--only="):
                    pathspecs.append(argument.split("=", 1)[1])
                    pathspec_mode = "only"
                elif argument.startswith("--include="):
                    pathspecs.append(argument.split("=", 1)[1])
                    pathspec_mode = "include"
                elif argument in {"-o", "--only"}:
                    pathspec_mode = "only"
                elif argument in {"-i", "--include"}:
                    pathspec_mode = "include"
                elif len(argument) > 2 and argument.startswith("-o"):
                    pathspecs.append(argument[2:])
                    pathspec_mode = "only"
                elif len(argument) > 2 and argument.startswith("-i"):
                    pathspecs.append(argument[2:])
                    pathspec_mode = "include"
                elif re.fullmatch(
                    r"-[npqsvio]*a[npqsvio]*(?:[mS].*)?", argument
                ) is not None:
                    include_all_worktree = True
                elif not argument.startswith("-"):
                    pathspecs.append(argument)
                    if pathspec_mode != "include":
                        pathspec_mode = "only"
            changed_paths: set[str] = set()
            diff_commands = []
            if pathspec_mode != "only":
                diff_commands.append(
                    ["git", "diff", "--cached", "--no-renames", "--name-only", "-z"]
                )
            if include_all_worktree:
                diff_commands.append(["git", "diff", "--no-renames", "--name-only", "-z"])
            elif pathspecs:
                normalized_pathspecs: list[str] = []
                for pathspec in pathspecs:
                    if pathspec.startswith(":"):
                        include_all_worktree = True
                        break
                    candidate = Path(pathspec)
                    if not candidate.is_absolute():
                        candidate = Path(command_cwd or repo_root) / candidate
                    try:
                        relative = candidate.resolve().relative_to(repo_root.resolve()).as_posix()
                    except (OSError, ValueError):
                        include_all_worktree = True
                        break
                    if relative == ".":
                        include_all_worktree = True
                        break
                    normalized_pathspecs.append(relative)
                if include_all_worktree:
                    diff_commands.append(
                        ["git", "diff", "--no-renames", "--name-only", "-z"]
                    )
                elif normalized_pathspecs:
                    comparison = ["HEAD"] if pathspec_mode == "only" else []
                    diff_commands.append(
                        [
                            "git",
                            "diff",
                            *comparison,
                            "--no-renames",
                            "--name-only",
                            "-z",
                            "--",
                            *normalized_pathspecs,
                        ]
                    )
            for diff_args in diff_commands:
                try:
                    changed = subprocess.run(
                        diff_args,
                        cwd=repo_root,
                        env=_clean_git_env(),
                        check=False,
                        capture_output=True,
                        text=True,
                    )
                except OSError:
                    return "BLOCKED: Adaptive commit cannot validate changed file ownership."
                if changed.returncode != 0:
                    return "BLOCKED: Adaptive commit cannot validate changed file ownership."
                changed_paths.update(path for path in changed.stdout.split("\0") if path)
            for changed_path in changed_paths:
                if target_has_file_lock(repo_root, str(repo_root / changed_path), session_id):
                    return (
                        "BLOCKED: Adaptive commit includes a file claimed by another agent lane.\n"
                        "Inspect `gx mcp who-owns <file>`, then wait for release or open an isolated lane."
                    )
    return None


def adaptive_primary_session_lease_error(
    repo_root: Path,
    session_id: str,
    *,
    claim: bool = True,
) -> str | None:
    """Return why this session cannot own adaptive direct work, or None.

    The lock file lives in the Git common dir, so every process operating on
    the primary checkout serializes the lease read/update. This closes the
    check-then-act race where two sessions could both observe no sibling
    worktree and start mutating the same protected checkout.

    ``claim=False`` is a read-only advisor probe: it reports a live foreign
    owner without reserving the checkout merely because a session started.
    """
    if not isinstance(session_id, str) or not session_id.strip() or session_id == "unknown":
        return "BLOCKED: Adaptive direct work requires a stable agent session id."
    if fcntl is None:
        return "BLOCKED: Adaptive direct work cannot acquire an exclusive OS session lease."

    raw_ttl = os.environ.get(ADAPTIVE_SESSION_LEASE_SECONDS_ENV, "").strip()
    try:
        ttl_seconds = float(raw_ttl) if raw_ttl else DEFAULT_ADAPTIVE_SESSION_LEASE_SECONDS
    except ValueError:
        return "BLOCKED: Adaptive direct work session lease TTL is invalid."
    if not (0 < ttl_seconds < float("inf")):
        return "BLOCKED: Adaptive direct work session lease TTL must be positive and finite."

    common_dir = git_common_dir(repo_root)
    if not common_dir:
        return "BLOCKED: Adaptive direct work cannot resolve the shared Git directory."
    state_dir = Path(common_dir) / "gitguardex"
    lease_path = state_dir / "adaptive-direct-session.json"
    lock_path = state_dir / "adaptive-direct-session.lock"
    try:
        state_dir.mkdir(parents=True, exist_ok=True)
        lock_handle = open(lock_path, "a+")
    except OSError:
        return "BLOCKED: Adaptive direct work cannot open its exclusive session lease."

    acquired = False
    try:
        try:
            fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            acquired = True
        except BlockingIOError:
            return (
                "BLOCKED: Adaptive direct work is owned by another active agent session "
                "in this checkout."
            )
        except OSError:
            return "BLOCKED: Adaptive direct work cannot lock its exclusive session lease."

        lease: dict = {}
        try:
            lease = json.loads(lease_path.read_text())
        except FileNotFoundError:
            pass
        except (OSError, json.JSONDecodeError, ValueError):
            return "BLOCKED: Adaptive direct work session lease state is unreadable."
        if not isinstance(lease, dict):
            return "BLOCKED: Adaptive direct work session lease state is malformed."

        owner = lease.get("session_id")
        last_seen = lease.get("last_seen_epoch")
        if owner is not None and not isinstance(owner, str):
            return "BLOCKED: Adaptive direct work session lease owner is malformed."
        if last_seen is not None and (
            isinstance(last_seen, bool) or not isinstance(last_seen, (int, float))
        ):
            return "BLOCKED: Adaptive direct work session lease timestamp is malformed."

        now = time.time()
        foreign_is_live = bool(
            owner
            and owner != session_id
            and last_seen is not None
            and now - float(last_seen) < ttl_seconds
        )
        if foreign_is_live:
            return (
                "BLOCKED: Adaptive direct work is owned by another active agent session "
                "in this checkout.\n"
                "Wait for that session to finish or open an isolated lane:\n"
                '  gx branch start --new --no-transfer "<task>" "<agent-name>"'
            )

        if claim:
            tmp_path = lease_path.with_suffix(f".json.tmp-{os.getpid()}")
            try:
                tmp_path.write_text(
                    json.dumps(
                        {
                            "session_id": session_id,
                            "last_seen_epoch": now,
                        },
                        sort_keys=True,
                    )
                    + "\n"
                )
                os.replace(tmp_path, lease_path)
            except OSError:
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
                return "BLOCKED: Adaptive direct work cannot update its exclusive session lease."
        return None
    finally:
        try:
            if acquired:
                fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)
        finally:
            lock_handle.close()


def adaptive_command_lock_tool_input(
    repo_root: Path,
    tool_input: dict,
    session_id: str,
) -> dict | None:
    """Wrap an adaptive Bash command so its session lock spans execution."""
    command = tool_input.get("command")
    if not isinstance(command, str) or not command.strip():
        return None
    if (
        os.environ.get(PROTECTED_BRANCH_EDIT_OVERRIDE_ENV) == "1"
        or os.environ.get(SHELL_GUARD_OVERRIDE_ENV) == "1"
        or fcntl is None
        or current_branch(repo_root) not in resolve_protected_branches(repo_root)
        or guardex_worktree_mode(repo_root) != "adaptive"
    ):
        return None
    common_dir = git_common_dir(repo_root)
    if not common_dir:
        return None
    state_dir = Path(common_dir) / "gitguardex"
    lock_path = state_dir / "adaptive-direct-session.lock"
    lease_path = state_dir / "adaptive-direct-session.json"
    wrapper = " ".join(
        shlex.quote(value)
        for value in (
            sys.executable,
            str(Path(__file__).resolve()),
            "--adaptive-command-lock",
            str(lock_path),
            str(lease_path),
            session_id,
            command,
        )
    )
    updated_input = dict(tool_input)
    updated_input["command"] = wrapper
    return updated_input


def run_with_adaptive_command_lock(
    lock_path: str,
    lease_path: str,
    session_id: str,
    command: str,
) -> None:
    """Execute one shell command while holding the checkout's adaptive lock."""
    if fcntl is None:
        print("Adaptive direct work requires POSIX file locking.", file=sys.stderr)
        sys.exit(126)
    try:
        lock_handle = open(lock_path, "a+")
    except OSError as error:
        print(f"Adaptive direct command lock failed: {error}", file=sys.stderr)
        sys.exit(126)
    with lock_handle:
        try:
            fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("Adaptive direct command lock is already owned.", file=sys.stderr)
            sys.exit(126)
        except OSError as error:
            print(f"Adaptive direct command lock failed: {error}", file=sys.stderr)
            sys.exit(126)
        try:
            lease = json.loads(Path(lease_path).read_text())
        except (OSError, json.JSONDecodeError, ValueError):
            print("Adaptive direct command lease is unreadable.", file=sys.stderr)
            sys.exit(126)
        if not isinstance(lease, dict) or lease.get("session_id") != session_id:
            print("Adaptive direct command lease owner changed before execution.", file=sys.stderr)
            sys.exit(126)
        lock_token = os.urandom(32).hex()
        lease["lock_token"] = lock_token
        lease["last_seen_epoch"] = time.time()
        lease_tmp = Path(lease_path).with_name(f"{Path(lease_path).name}.tmp-{os.getpid()}")
        try:
            lease_tmp.write_text(json.dumps(lease, sort_keys=True) + "\n")
            os.replace(lease_tmp, lease_path)
        except OSError as error:
            print(f"Adaptive direct command lease update failed: {error}", file=sys.stderr)
            sys.exit(126)
        command_env = dict(os.environ)
        command_env["GUARDEX_ADAPTIVE_COMMAND_LOCK_SESSION_ID"] = session_id
        command_env["GUARDEX_ADAPTIVE_COMMAND_LOCK_TOKEN"] = lock_token
        try:
            completed = subprocess.run(
                command,
                shell=True,
                executable="/bin/bash",
                env=command_env,
            )
        except OSError as error:
            print(f"Adaptive direct command execution failed: {error}", file=sys.stderr)
            sys.exit(126)
    sys.exit(completed.returncode)


def adaptive_direct_work_error(
    repo_root: Path,
    session_id: str,
    *,
    file_path: str = "",
) -> str | None:
    if guardex_worktree_mode(repo_root) != "adaptive":
        return None
    common_dir = git_common_dir(repo_root)
    if not common_dir or fcntl is None:
        return "BLOCKED: Adaptive direct work cannot lock file-claim coordination."
    claim_lock_path = Path(common_dir) / "agent-file-locks.lock"
    try:
        claim_lock_path.parent.mkdir(parents=True, exist_ok=True)
        claim_lock = open(claim_lock_path, "a+")
    except OSError:
        return "BLOCKED: Adaptive direct work cannot open file-claim coordination."
    acquired = False
    try:
        try:
            fcntl.flock(claim_lock.fileno(), fcntl.LOCK_EX)
            acquired = True
        except OSError:
            return "BLOCKED: Adaptive direct work cannot lock file-claim coordination."
        if has_competing_worktree_activity(repo_root):
            return (
                "BLOCKED: Adaptive direct work blocked: another agent lane has dirty files or locks.\n"
                "Inspect `gx mcp list-agents --no-prs`, then isolate this work:\n"
                '  gx branch start --new --no-transfer "<task>" "<agent-name>"'
            )
        if file_path and target_has_file_lock(repo_root, file_path, session_id):
            return (
                "BLOCKED: Adaptive direct work target is claimed by another agent lane.\n"
                "Inspect `gx mcp who-owns <file>`, then wait for release or open an isolated lane."
            )
        lease_error = adaptive_primary_session_lease_error(repo_root, session_id)
        return lease_error or ""
    finally:
        try:
            if acquired:
                fcntl.flock(claim_lock.fileno(), fcntl.LOCK_UN)
        finally:
            claim_lock.close()


def current_branch(repo_root: Path) -> str:
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--abbrev-ref", "HEAD"],
            cwd=repo_root,
            check=False,
            capture_output=True,
            text=True,
        )
    except OSError:
        return ""
    if result.returncode != 0:
        return ""
    return result.stdout.strip()


def resolve_protected_branches(repo_root: Path) -> set[str]:
    protected = set(PROTECTED_BRANCHES)
    raw = os.environ.get("GUARDEX_PROTECTED_BRANCHES", "").strip()
    if not raw:
        try:
            result = subprocess.run(
                ["git", "config", "--get", "multiagent.protectedBranches"],
                cwd=repo_root,
                check=False,
                capture_output=True,
                text=True,
            )
            if result.returncode == 0:
                raw = result.stdout.strip()
        except OSError:
            raw = ""
    if raw:
        for token in raw.replace(",", " ").split():
            token = token.strip()
            if token:
                protected.add(token)
    return protected


def is_linked_worktree(repo_root: Path) -> bool:
    try:
        git_dir_result = subprocess.run(
            ["git", "rev-parse", "--git-dir"],
            cwd=repo_root,
            check=False,
            capture_output=True,
            text=True,
        )
        common_dir_result = subprocess.run(
            ["git", "rev-parse", "--git-common-dir"],
            cwd=repo_root,
            check=False,
            capture_output=True,
            text=True,
        )
    except OSError:
        return False

    if git_dir_result.returncode != 0 or common_dir_result.returncode != 0:
        return False

    git_dir_value = git_dir_result.stdout.strip()
    common_dir_value = common_dir_result.stdout.strip()
    if not git_dir_value or not common_dir_value:
        return False

    git_dir_path = Path(git_dir_value)
    common_dir_path = Path(common_dir_value)
    if not git_dir_path.is_absolute():
        git_dir_path = (repo_root / git_dir_path).resolve()
    else:
        git_dir_path = git_dir_path.resolve()
    if not common_dir_path.is_absolute():
        common_dir_path = (repo_root / common_dir_path).resolve()
    else:
        common_dir_path = common_dir_path.resolve()

    return git_dir_path != common_dir_path


def git_common_dir(repo_root: Path) -> "str | None":
    """Absolute git common dir for a checkout, or None. Linked worktrees of the
    same repository share one common dir, so two checkouts belong to the SAME
    repo iff their common dirs match — used to tell a sibling agent worktree
    (judge by its own branch) apart from a nested independent repo/submodule
    (judge by the session branch)."""
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--git-common-dir"],
            cwd=repo_root,
            env=_clean_git_env(),
            check=False,
            capture_output=True,
            text=True,
        )
    except OSError:
        return None
    if result.returncode != 0:
        return None
    value = result.stdout.strip()
    if not value:
        return None
    path = Path(value)
    if not path.is_absolute():
        path = Path(repo_root) / path
    return str(path.resolve())


def branch_agent_name(branch: str) -> str:
    parts = branch.split("/")
    if len(parts) >= 3 and parts[0] == "agent":
        return parts[1]
    return ""


def _parse_branch_prefixes(raw: str) -> tuple[str, ...]:
    """Split GUARDEX_AGENT_BRANCH_PREFIXES into normalized prefixes."""
    if not raw:
        return ()
    tokens = [token.strip() for token in re.split(r"[\s,]+", raw) if token.strip()]
    normalized: list[str] = []
    for token in tokens:
        # Ensure trailing slash so "claude" matches "claude/foo" but not
        # an unrelated branch named "claudette/foo".
        if not token.endswith("/"):
            token = token + "/"
        normalized.append(token)
    return tuple(normalized)


def _exclusive_prefix_mode() -> bool:
    """True when GUARDEX_AGENT_BRANCH_PREFIXES_ONLY restricts to an allowlist."""
    return os.environ.get(AGENT_BRANCH_PREFIXES_EXCLUSIVE_ENV, "").strip().lower() in {
        "1", "true", "yes", "on",
    }


def agent_branch_prefixes() -> tuple[str, ...]:
    """Agent-branch prefix allowlist used in lockdown mode.

    Returns defaults plus GUARDEX_AGENT_BRANCH_PREFIXES. When
    GUARDEX_AGENT_BRANCH_PREFIXES_ONLY=1 the defaults are dropped so only the
    explicit env list is used. Only consulted when _exclusive_prefix_mode() is
    on; the default policy (any non-protected branch) ignores prefixes.
    """
    extras = _parse_branch_prefixes(os.environ.get(AGENT_BRANCH_PREFIXES_ENV, ""))
    base = () if _exclusive_prefix_mode() else DEFAULT_AGENT_BRANCH_PREFIXES
    seen: set[str] = set()
    out: list[str] = []
    for prefix in (*base, *extras):
        if prefix not in seen:
            seen.add(prefix)
            out.append(prefix)
    return tuple(out)


def is_agent_branch(branch: str, protected: "set[str] | None" = None) -> bool:
    """Treat a branch as agent-managed (safe to edit/commit on).

    Default policy: any non-empty branch that is NOT a protected base counts as
    agent-managed, so `vendor/x`, `feat/y`, or any ad-hoc name works. Callers
    pass the repo-resolved protected set so git-config / env-configured bases are
    honored; when omitted, the static PROTECTED_BRANCHES (main/dev/master) apply.

    Lockdown policy (GUARDEX_AGENT_BRANCH_PREFIXES_ONLY=1): restrict to the
    agent_branch_prefixes() allowlist instead.
    """
    if not branch:
        return False
    if _exclusive_prefix_mode():
        return any(branch.startswith(prefix) for prefix in agent_branch_prefixes())
    bases = PROTECTED_BRANCHES if protected is None else protected
    return branch not in bases


def is_codex_session() -> bool:
    """Best-effort detection for Codex/OMX automated sessions."""
    return bool(
        os.environ.get("CODEX_THREAD_ID")
        or os.environ.get("OMX_SESSION_ID")
        or os.environ.get("CODEX_CI") == "1"
    )


def ensure_protected_branch_edit_allowed(
    file_path: str,
    session_id: str = "unknown",
    target_file_path: str = "",
) -> str | None:
    """Block Codex edits on non-agent branches and all edits on protected branches."""
    if os.environ.get(PROTECTED_BRANCH_EDIT_OVERRIDE_ENV) == "1":
        return None
    repo_root = find_repo_root(file_path)
    branch = current_branch(repo_root)
    protected = resolve_protected_branches(repo_root)
    if branch in protected:
        adaptive_error = adaptive_direct_work_error(
            repo_root,
            session_id,
            file_path=target_file_path or file_path,
        )
        if adaptive_error == "":
            return None
        if adaptive_error:
            return adaptive_error
    if is_agent_branch(branch, protected):
        return None

    if branch in PROTECTED_BRANCHES:
        blocked_scope = f"protected branch '{branch}'"
    elif is_codex_session():
        blocked_scope = f"non-agent branch '{branch or 'HEAD'}'"
    else:
        return None

    return (
        f"BLOCKED: Agent edit attempted on {blocked_scope}.\n"
        "Open an isolated agent worktree (single command, dirty tree migrates with you):\n"
        '  gx branch start "<task>" "<agent-name>"\n'
        "Then `cd` into the printed WORKTREE_PATH and retry the edit.\n"
        "Override (must be exported in the harness env, not as a command prefix):\n"
        f"  export {PROTECTED_BRANCH_EDIT_OVERRIDE_ENV}=1"
    )


def extract_shell_command(tool_input: dict) -> str:
    for key in ("cmd", "command", "script", "input"):
        value = tool_input.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return ""


HEAVY_JS_TOOLS = {"jest", "vitest", "tsc", "tsgo", "vue-tsc", "nx", "turbo"}
HEAVY_JS_SCRIPTS = re.compile(r"^(?:build|test|typecheck|type-check|dev)(?:[:.-]|$)")
HEAVY_NODE_ENTRY = re.compile(r"(?:^|/)(?:(jest|vitest|tsc)\.[cm]?js|bin/(tsc)|build-[^/]+\.[cm]?js)$")
# Keep shell syntax distinct from words until shlex removes quotes and escapes.
HEAVY_ANSI_QUOTE = r"\$'(?:\\[\s\S]|[^'\\])*'"
HEAVY_SHELL_WORD_PART = re.compile(
    rf"""(?:{HEAVY_ANSI_QUOTE}|\\[\s\S]|'[^']*'|\$(?![('{{])|[^ \t\r\n|&;()<>'"`\\$])+"""
)
HEAVY_SHELL_TOKEN = re.compile(
    r"(?P<comment>#[^\n]*)|(?P<continuation>\\\n)|(?P<newline>\n)|"
    r"(?P<redirect><<<|<<-?|<>|<&|&>>?|>>|>&|>\||[<>])|(?P<separator>;;&|;;|;&|&&|\|\||\|&|[|&;()])|"
    r"[ \t\r]+"
)
HEAVY_SHELL_PREFIXES = {"!", "{", "if", "elif", "then", "else", "while", "until", "do"}
HEAVY_SHELL_ESCAPES = re.compile(rf"""{HEAVY_ANSI_QUOTE}|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]""")
HEAVY_FUNCTION_PARENS = r"\((?:[ \t\r]|\\\n)*\)"
HEAVY_FUNCTION_HEADER = re.compile(
    rf"(?:function[ \t]+(?P<keyword>[\w.-]+)[ \t]*(?:{HEAVY_FUNCTION_PARENS})?"
    rf"|(?P<posix>[\w.-]+)[ \t]*{HEAVY_FUNCTION_PARENS})"
    r"(?:\s|\\\n)*(?P<body>\{(?=[\s;()<>|&])|\()"
)
HEAVY_ANSI_ESCAPE = re.compile(
    r"\\([0-7]{1,3}|x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|c[\x20-\x7e]|[\s\S])"
)
HEAVY_ANSI_ESCAPES = {
    "a": "\a", "b": "\b", "e": "\x1b", "E": "\x1b", "f": "\f", "n": "\n",
    "r": "\r", "t": "\t", "v": "\v", "\\": "\\", "'": "'", '"': '"',
}
HEAVY_BACKTICKS = re.compile(r"`((?:\\[\s\S]|[^`\\])*)`")
HEAVY_EXPANSION_WORD = "__gx_expansion__"
PACKAGE_VALUE_OPTIONS = {
    "--cache", "--config", "--cwd", "--dir", "--filter", "--globalconfig",
    "--include", "--location", "--loglevel", "--omit", "--package", "--prefix",
    "--registry", "--reporter", "--script-shell", "--store-dir", "--tag",
    "--userconfig", "--workspace", "-C", "-F", "-w",
}
NODE_VALUE_OPTIONS = {
    "-C", "-e", "-p", "-r", "--conditions", "--cpu-prof-dir", "--cpu-prof-interval",
    "--cpu-prof-name", "--env-file", "--env-file-if-exists", "--eval",
    "--debug-port", "--experimental-loader", "--heap-prof-dir", "--heap-prof-interval",
    "--heap-prof-name", "--import", "--input-type", "--inspect-port", "--loader",
    "--max-old-space-size", "--print", "--require", "--test-concurrency",
    "--test-name-pattern", "--test-reporter", "--test-reporter-destination",
    "--test-shard", "--test-skip-pattern", "--test-timeout", "--title",
}
BUN_TEST_VALUE_OPTIONS = {
    "--changed", "--conditions", "--config",
    "--coverage-dir", "--coverage-reporter", "--cwd", "--env-file", "--import",
    "--max-concurrency", "--parallel-delay", "--path-ignore-patterns",
    "--preload", "--reporter", "--reporter-outfile", "--require", "--rerun-each",
    "--retry", "--seed", "--shard", "--test-name-pattern", "--timeout",
}
HELP_VERSION_OPTIONS = {"--help", "--version"}


class HeavyFunction:
    def __init__(self, body: str, heredocs: list[str] | None = None):
        self.body = body
        self.heredocs = [] if heredocs is None else heredocs


class HeavyJob:
    def __init__(self, parent: "HeavyJob | None" = None):
        self.parent = parent
        self.background = False

    def foreground(self) -> bool:
        job = self
        while job is not None:
            if job.background:
                return False
            job = job.parent
        return True


def heavy_shell_word(raw: str) -> str:
    def decode_ansi_escape(match: re.Match[str]) -> str:
        escape = match[1]
        if escape[0] in "01234567":
            return chr(int(escape, 8) & 0xFF)
        if len(escape) > 1:
            if escape.startswith("c"):
                return "\x7f" if escape[1] == "?" else chr(ord(escape[1].upper()) & 0x1F)
            codepoint = int(escape[1:], 16)
            return chr(codepoint) if codepoint <= 0x10FFFF else match[0]
        return HEAVY_ANSI_ESCAPES.get(escape, match[0])

    def normalize_quote(part: re.Match[str]) -> str:
        value = part[0]
        if value.startswith("$'"):
            decoded = HEAVY_ANSI_ESCAPE.sub(decode_ansi_escape, value[2:-1]).partition("\0")[0]
            return "'" + decoded.replace("'", r"'\''") + "'"
        if value.startswith('"'):
            # shlex handles \" and \\ in double quotes, but leaves \$ and \`.
            return re.sub(r"\\([\s\S])", lambda escape: (
                "" if escape[1] == "\n" else escape[1] if escape[1] in "$`" else escape[0]
            ), value)
        return "" if value == "\\\n" else value

    return HEAVY_SHELL_ESCAPES.sub(normalize_quote, raw)


def heavy_heredoc_delimiter(raw: str) -> str:
    def unquote(part: re.Match[str]) -> str:
        value = part[0]
        if value.startswith('"'):
            return re.sub(r'\\([$`"\\])', r'\1', value[1:-1])
        return value[1:-1] if value.startswith("'") else value[1:]

    return HEAVY_SHELL_ESCAPES.sub(unquote, raw)


def heavy_heredoc(command: str, position: int, delimiter: str, strip_tabs: bool, quoted: bool) -> tuple[str, int]:
    lines = []
    continued = ""
    while position < len(command):
        end = command.find("\n", position)
        if end == -1:
            end = len(command)
        line = continued + command[position:end]
        position = min(end + 1, len(command))
        if not quoted and end < len(command) and re.search(r"(?<!\\)(?:\\\\)*\\$", line):
            continued = line[:-1]
            continue
        if (line.lstrip("\t") if strip_tabs else line) == delimiter:
            break
        if not quoted:
            lines.append(line)
        continued = ""
    return "\n".join(lines), position


def heavy_shell_expansion(command: str, position: int, depth: int, functions: dict[str, HeavyFunction]) -> tuple[bool, int]:
    if command.startswith("$((", position):
        return heavy_shell_arithmetic(command, position + 3, depth, functions)
    if command[position] == "`":
        match = HEAVY_BACKTICKS.match(command, position)
        if not match:
            raise ValueError("unclosed backtick substitution")
        source = re.sub(r"\\([$`\\\n])", lambda escape: escape[1].strip("\n"), match[1])
        return scan_heavy_shell(source, 0, depth + 1, functions=functions)[0], match.end()
    return scan_heavy_shell(command, position + 2, depth + 1, stop=")", functions=functions)


def heavy_shell_arithmetic(command: str, position: int, depth: int, functions: dict[str, HeavyFunction]) -> tuple[bool, int]:
    nesting = 0
    heavy = False
    while position < len(command):
        char = command[position]
        if command.startswith("$(", position) or char == "`":
            found, position = heavy_shell_expansion(command, position, depth, functions)
            heavy |= found
            continue
        if char == "(":
            nesting += 1
        elif char == ")":
            if not nesting and command.startswith("))", position):
                return heavy, position + 2
            nesting -= 1
        position += 2 if char == "\\" else 1
    raise ValueError("unclosed arithmetic expression")


def heavy_expansion_text(
    command: str, position: int, depth: int, functions: dict[str, HeavyFunction], *,
    double_quoted: bool, parameter: bool = False,
) -> tuple[str, bool, int]:
    """Scan expansions in quotes, parameter defaults, or an expanding heredoc."""
    parts = []
    heavy = False
    start = position
    while position < len(command):
        char = command[position]
        if parameter and char == "}":
            return "", heavy, position + 1
        if double_quoted and not parameter and char == '"':
            parts.append(command[start:position])
            return "".join(parts), heavy, position + 1
        if char == "\\":
            position += 2
            continue
        if parameter and char == '"':
            _, found, position = heavy_expansion_text(command, position + 1, depth, functions, double_quoted=True)
            heavy |= found
            continue
        if parameter and not double_quoted and char == "'":
            end = command.find("'", position + 1)
            if end == -1:
                raise ValueError("unclosed single quote in parameter expansion")
            position = end + 1
            continue
        braced = (double_quoted or parameter) and command.startswith("${", position)
        if braced or command.startswith("$(", position) or char == "`":
            if double_quoted and not parameter:
                parts.extend((command[start:position], HEAVY_EXPANSION_WORD))
            if braced:
                _, found, position = heavy_expansion_text(
                    command, position + 2, depth, functions, double_quoted=double_quoted, parameter=True,
                )
            else:
                found, position = heavy_shell_expansion(command, position, depth, functions)
            heavy |= found
            start = position
            continue
        position += 1
    if parameter:
        raise ValueError("unclosed parameter expansion")
    if double_quoted:
        raise ValueError("unclosed double quote")
    return "", heavy, position


def read_heavy_shell_word(command: str, position: int, depth: int, functions: dict[str, HeavyFunction]) -> tuple[str, bool, int]:
    parts = []
    heavy = False
    while position < len(command):
        part = HEAVY_SHELL_WORD_PART.match(command, position)
        if part:
            parts.append(part[0])
            position = part.end()
        elif command[position] == '"':
            content, found, position = heavy_expansion_text(command, position + 1, depth, functions, double_quoted=True)
            parts.append(f'"{content}"')
            heavy |= found
        elif command.startswith("${", position):
            _, found, position = heavy_expansion_text(
                command, position + 2, depth, functions, double_quoted=False, parameter=True,
            )
            parts.append(HEAVY_EXPANSION_WORD)
            heavy |= found
        elif command[position] == "`" or command.startswith(("$(", "<(", ">("), position):
            found, position = heavy_shell_expansion(command, position, depth, functions)
            parts.append(HEAVY_EXPANSION_WORD)
            heavy |= found
        else:
            break
    if not parts:
        raise ValueError("invalid shell word")
    return heavy_shell_word("".join(parts)), heavy, position


def unqueued_heavy_command(command: str, depth: int = 0) -> bool:
    """Recognize common literal foreground build/test/dev commands, not arbitrary shell code."""
    if not command or depth > 3:
        return False
    try:
        return scan_heavy_shell(command, 0, depth)[0]
    except (ValueError, RecursionError):
        return False


def scan_heavy_shell(
    command: str, position: int, depth: int, *, stop: str = "", parse_only: bool = False,
    functions: dict[str, HeavyFunction] | None = None,
) -> tuple[bool, int]:
    functions = {} if functions is None else functions.copy()
    groups: list[
        tuple[str, bool, bool, dict[str, HeavyFunction] | None, dict[str, HeavyFunction], bool, HeavyJob]
    ] = []
    functions_before_job = functions.copy()
    pipeline = False
    segment: list[str] = []
    job = HeavyJob()
    heredocs: list[tuple[str, bool, bool, HeavyJob, HeavyFunction | None]] = []
    redirect = ""
    defined: HeavyFunction | None = None
    descriptor_end = -1
    array_depth = 0
    in_conditional = False
    cases: list[str] = []
    pattern_depth = 0
    pattern_start = False
    heavy = False
    pending = False
    continuation = False
    conditional_next = False

    def conditional() -> bool:
        return conditional_next or any(end in {"fi", "done", "esac"} for end, *_ in groups)

    def open_group(end: str) -> None:
        nonlocal heavy, pending, functions, functions_before_job, pipeline, job
        # A subshell has its own function definitions; a brace group does not.
        restore_functions = functions if end == ")" else None
        groups.append((end, heavy, pending, restore_functions, functions_before_job, pipeline, job))
        job = HeavyJob(parent=job)
        if restore_functions is not None:
            functions = functions.copy()
        heavy = pending = False
        functions_before_job = functions.copy()
        pipeline = False

    def close_group() -> None:
        nonlocal heavy, pending, functions, functions_before_job, pipeline, job
        _, outer_heavy, outer_pending, restore_functions, functions_before_job, pipeline, job = groups.pop()
        pending = outer_pending or heavy or pending
        heavy = outer_heavy
        if restore_functions is not None:
            functions = restore_functions

    def heavy_segment(words: list[str]) -> bool:
        # Only the unquoted shell keyword preserves function lookup.
        while words[:1] == ["time"]:
            words = words[1:]
            for prefix in ("-p", "--", "!"):
                if words[:1] == [prefix]:
                    words = words[1:]
        if depth > 3 or parse_only:
            return False
        arguments = shlex.split(" ".join(words))
        if words[:2] == ["unset", "-f"]:
            for name in arguments[2:]:
                if name in functions:
                    if conditional():
                        current = functions[name]
                        functions[name] = HeavyFunction(f"command {shlex.quote(name)}; {current.body}", current.heredocs)
                    else:
                        del functions[name]
        return heavy_shell_segment(arguments, depth, functions)

    while position < len(command):
        in_pattern = bool(cases and cases[-1] == "pattern")
        if (command.startswith("((", position) and not in_pattern
                and not in_conditional and segment in ([], ["for"])):
            continuation = False
            found, position = heavy_shell_arithmetic(command, position + 2, depth, functions)
            pending |= found
            continue
        token = None if command.startswith(("<(", ">("), position) else HEAVY_SHELL_TOKEN.match(command, position)
        if token is None:
            continuation = False
            if not (segment or redirect or array_depth or in_conditional or cases and cases[-1] != "body"):
                declaration = HEAVY_FUNCTION_HEADER.match(command, position)
                if declaration:
                    name = declaration["keyword"] or declaration["posix"]
                    body_start = declaration.end()
                    closing = "}" if declaration["body"] == "{" else ")"
                    _, position = scan_heavy_shell(command, body_start, depth, stop=closing, parse_only=True)
                    body = command[body_start:position - 1]
                    defined = HeavyFunction(body)
                    if conditional():
                        # The definition might not run. Consider the external
                        # command and any previous definition as well.
                        previous = functions.get(name)
                        defined.body = f"command {shlex.quote(name)}; {previous.body if previous else ''}\n{body}"
                        if previous:
                            defined.heredocs.extend(previous.heredocs)
                    functions[name] = defined
                    continue
            start = position
            raw, found, position = read_heavy_shell_word(command, position, depth, functions)
            if redirect in {"<<", "<<-"}:
                # The delimiter itself is subject to quote removal only.
                raw = heavy_shell_word(command[start:position])
                delimiter = heavy_heredoc_delimiter(raw)
                heredocs.append((delimiter, redirect == "<<-", raw != delimiter, job, defined))
                redirect = ""
                continue
            if redirect and defined is not None:
                # The shell evaluates an attached redirection when the function runs.
                defined.body = f": {redirect} {command[start:position]}\n" + defined.body
            else:
                pending |= found
            if in_conditional:
                in_conditional = raw != "]]"
            elif redirect:
                redirect = ""
            elif array_depth:
                continue
            elif cases and cases[-1] == "subject":
                cases[-1] = "in"
            elif cases and cases[-1] == "in" and raw == "in":
                cases[-1] = "pattern"
                pattern_start = True
            elif cases and raw == "esac" and (pattern_start if in_pattern else not segment):
                cases.pop()
                pattern_start = False
                if groups and groups[-1][0] == "esac":
                    close_group()
            elif in_pattern:
                pattern_start = False
            elif not segment and raw == "case":
                cases.append("subject")
                open_group("esac")
            elif not segment and raw == "[[":
                in_conditional = True
            elif not segment and groups and raw == groups[-1][0]:
                close_group()
            elif not segment and raw == stop == "}":
                break
            elif not segment and raw in {"{", "if", "while", "until", "for", "select"}:
                open_group({"{": "}", "if": "fi"}.get(raw, "done"))
                if raw in {"for", "select"}:
                    segment.append(raw)
            elif segment or raw not in HEAVY_SHELL_PREFIXES:
                segment.append(raw)
                descriptor_end = position if re.fullmatch(r"[0-9]+", raw) else -1
                if command.startswith("(", position) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*\+?=", raw):
                    array_depth = 1
                    position += 1
            continue
        position = token.end()
        if in_conditional:
            continue
        if array_depth:
            if token[0] == "(":
                array_depth += 1
            elif token[0] == ")":
                array_depth -= 1
            continue
        if in_pattern:
            if token[0] == "(":
                if not pattern_start:
                    pattern_depth += 1
                pattern_start = False
            elif token[0] == ")":
                if pattern_depth:
                    pattern_depth -= 1
                else:
                    cases[-1] = "body"
                    pattern_start = False
            continue
        if token.lastgroup in {"separator", "newline"}:
            if token.lastgroup == "newline":
                for delimiter, strip_tabs, quoted, owner_job, owner_function in heredocs:
                    body, position = heavy_heredoc(command, position, delimiter, strip_tabs, quoted)
                    if not body or parse_only:
                        continue
                    if owner_function is not None:
                        owner_function.heredocs.append(body)
                    elif owner_job.foreground():
                        _, found, _ = heavy_expansion_text(body, 0, depth, functions, double_quoted=False)
                        heavy |= found
                heredocs.clear()
            if token.lastgroup == "newline" and continuation and not segment:
                continue
            pending |= heavy_segment(segment)
            segment = []
            descriptor_end = -1
            redirect = ""
            defined = None
            if token[0] == "(":
                open_group(")")
            elif token[0] == ")":
                if groups and groups[-1][0] == ")":
                    close_group()
                elif stop == ")":
                    break
            elif token[0] in {"|", "|&"}:
                # Shell functions declared by pipeline stages do not normally
                # persist in the caller's shell.
                functions = functions_before_job.copy()
                pipeline = True
            elif token[0] not in {"&&", "||"}:
                if token[0] != "&":
                    heavy |= pending
                else:
                    job.background = True
                job = HeavyJob(parent=job.parent)
                if token[0] == "&" or pipeline:
                    functions = functions_before_job.copy()
                functions_before_job = functions.copy()
                pipeline = False
                pending = False
                if token[0] in {";;", ";&", ";;&"} and cases and cases[-1] == "body":
                    cases[-1] = "pattern"
                    pattern_start = True
            continuation = token[0] in {"&&", "||", "|", "|&"}
            conditional_next = token[0] in {"&&", "||"}
        elif token.lastgroup == "redirect":
            continuation = False
            if token.start() == descriptor_end and token[0][0] != "&":
                segment.pop()
            redirect = token[0]
            descriptor_end = -1
    else:
        if stop:
            raise ValueError("unclosed shell group")
    if parse_only:
        return False, position
    return heavy or pending or heavy_segment(segment), position


def leading_heavy_options(
    args: list[str], value_options: set[str], short_value_options: str | None = None,
    *, stop_at: tuple[str, ...] = (),
) -> tuple[set[str], list[str]]:
    options: set[str] = set()
    index = 0
    while index < len(args):
        arg = args[index]
        if arg == "--":
            return options, args[index + 1:]
        if not arg.startswith("-") or arg == "-":
            break
        option, equals, value = arg.partition("=")
        options.add(option)
        if option in stop_at:
            return options, [value, *args[index + 1:]] if equals else args[index + 1:]
        if short_value_options is not None and re.fullmatch(r"-[a-zA-Z]+", option):
            # A short option that takes a value consumes the rest of the bundle.
            for position, letter in enumerate(option[1:], start=1):
                options.add(f"-{letter}")
                if letter in short_value_options:
                    if position == len(option) - 1:
                        index += 1
                    break
        elif option in value_options and not equals:
            index += 1
        index += 1
    return options, args[index:]


def heavy_shell_source(args: list[str]) -> str:
    index = 0
    command_string = False
    noexec = False
    while index < len(args):
        arg = args[index]
        if arg in {"--", "-"}:
            index += 1
            break
        if arg in {"--help", "--version"}:
            return ""
        if not arg.startswith(("-", "+")):
            break
        if arg in {"--rcfile", "--init-file"}:
            index += 2
            continue
        if re.fullmatch(r"[+-][a-zA-Z]+", arg):
            if arg.startswith("-") and "c" in arg:
                command_string = True
            for flag in arg[1:]:
                if flag == "n" or (flag == "o" and args[index + 1:index + 2] == ["noexec"]):
                    noexec = arg.startswith("-")
                if flag in {"o", "O"}:
                    index += 1
        index += 1
    return args[index] if command_string and not noexec and index < len(args) else ""


def bun_test_help(args: list[str]) -> bool:
    remaining = iter(args)
    for arg in remaining:
        if arg == "--":
            break
        if arg == "--help":
            return True
        if arg in BUN_TEST_VALUE_OPTIONS or re.fullmatch(r"-[a-zA-Z]*[crt]", arg):
            if next(remaining, None) == "--":
                break
    return False


def heavy_shell_segment(words: list[str], depth: int, functions: dict[str, HeavyFunction] | None = None) -> bool:
    while words:
        head, *args = words
        name = os.path.basename(head)
        if re.match(r"^[A-Za-z_]\w*=", head):
            words = args
            continue
        if functions is not None and head in functions:
            function = functions[head]
            return depth < 3 and (
                any(heavy_expansion_text(doc, 0, depth + 1, functions, double_quoted=False)[1]
                    for doc in function.heredocs)
                or scan_heavy_shell(function.body, 0, depth + 1, functions=functions)[0]
            )
        functions = None  # Wrapper commands resolve external commands.
        if name == "env":
            if args[:1] == ["-"]:
                args = args[1:]
            options, words = leading_heavy_options(args, {"--unset", "--chdir"}, "uC")
        elif name == "time":
            options, words = leading_heavy_options(args, {"--format", "--output"}, "fo")
            if options & {"-h", "-V"}:
                return False
        elif name in {"command", "exec"}:
            options, words = leading_heavy_options(args, set(), "a" if name == "exec" else "")
            if name == "command" and options & {"-v", "-V"}:
                return False
        else:
            break
        if options & HELP_VERSION_OPTIONS:
            return False
    else:
        return False

    if name == "gx" and args[:2] == ["run-heavy", "--"]:
        return False
    if name in {"bash", "sh", "zsh", "dash"}:
        return unqueued_heavy_command(heavy_shell_source(args), depth + 1)
    if name == "node":
        options, operands = leading_heavy_options(args, NODE_VALUE_OPTIONS, stop_at=("--run",))
        if options & (HELP_VERSION_OPTIONS | {"-h", "-v", "-c", "--check"}):
            return False
        if "--test" in options:
            return True
        if "--run" in options:
            return bool(operands and HEAVY_JS_SCRIPTS.match(operands[0]))
        if not operands or options & {"-e", "-p", "--eval", "--print"}:
            return False
        entry = HEAVY_NODE_ENTRY.search(operands[0])
        if not entry:
            return False
        cli = entry[1] or entry[2]
        return heavy_shell_segment([cli, *operands[1:]], depth) if cli else True
    before_separator = args[:args.index("--")] if "--" in args else args
    has_help_or_version = bool(HELP_VERSION_OPTIONS.intersection(before_separator))
    if name in {"npm", "npx", "pnpm", "yarn", "bun", "bunx"}:
        # npm accepts its own help/version flags after a script name until "--".
        if name == "npm" and has_help_or_version:
            return False
        value_options = PACKAGE_VALUE_OPTIONS | {"-p"} if name == "npx" else PACKAGE_VALUE_OPTIONS
        if name == "pnpm":
            # pnpm -w is the workspace-root flag.
            value_options = (value_options - {"-w"}) | {"--filter-prod"}
        call_flags = ("-c", "--call")
        options, args = leading_heavy_options(args, value_options, stop_at=call_flags if name == "npx" else ())
        if options & HELP_VERSION_OPTIONS or not args:
            return False
        if name == "npx" and options.intersection(call_flags):
            return unqueued_heavy_command(args[0], depth + 1)
        if name == "yarn" and args[0] == "workspace":
            options, args = leading_heavy_options(args[2:], value_options)
            if options & HELP_VERSION_OPTIONS or not args:
                return False
        if name == "yarn" and args[:2] == ["workspaces", "foreach"]:
            options, args = leading_heavy_options(
                args[2:], {"--from", "--include", "--exclude", "--jobs"}, "j",
            )
            if options & (HELP_VERSION_OPTIONS | {"-n", "--dry-run"}) or not args:
                return False
        elif name == "yarn" and args[:2] == ["workspaces", "run"]:
            args = args[1:]
        if name == "pnpm" and args[0] == "recursive":
            options, args = leading_heavy_options(args[1:], value_options)
            if options & HELP_VERSION_OPTIONS or not args:
                return False
        action = args[0]
        if name == "npm" and action == "x":
            action = "exec"
        if name in {"npm", "pnpm"} and action in {"t", "tst"}:
            return True
        if name == "npm" and action in {
            "install-test", "it", "install-ci-test", "clean-install-test", "cit", "sit",
        }:
            return True
        if name == "bun" and action == "test" and bun_test_help(args[1:]):
            return False
        if name == "bun" and action == "build" and has_help_or_version:
            return False
        if action in {"run", "run-script", "exec", "dlx"}:
            npm_exec = name == "npm" and action == "exec"
            options, args = leading_heavy_options(args[1:], value_options, stop_at=call_flags if npm_exec else ())
            if options & HELP_VERSION_OPTIONS or not args:
                return False
            if npm_exec and options.intersection(call_flags):
                return unqueued_heavy_command(args[0], depth + 1)
            if action in {"run", "run-script"}:
                return bool(HEAVY_JS_SCRIPTS.match(args[0]) or heavy_shell_segment(args[:1], depth))
            return heavy_shell_segment(args, depth)
        return bool(HEAVY_JS_SCRIPTS.match(args[0]) or heavy_shell_segment(args, depth))
    if has_help_or_version:
        return False
    if name in {"tsc", "vite", "vitest", "next"} and "-h" in before_separator:
        return False
    # In TypeScript build mode, -v is verbose rather than version.
    if (name == "tsc" and "-v" in before_separator
            and not any(arg.lower() in {"-b", "--build"} for arg in before_separator)):
        return False
    if name in {"vite", "vitest"} and args == ["-v"]:
        return False
    if name == "nx" and (args[:2] == ["show", "projects"] or args[:1] in (["report"], ["reset"])):
        return False
    if name == "turbo" and args[:1] in (["bin"], ["ls"]):
        return False
    if name in HEAVY_JS_TOOLS:
        return True
    if name in {"vite", "next", "astro"}:
        return not args or args[0] not in {"preview", "start", "telemetry", "info"}
    return False


def normalize_shell_segment(segment: str) -> str:
    trimmed = segment.strip()
    if not trimmed:
        return ""
    try:
        tokens = shlex.split(trimmed, posix=True)
    except ValueError:
        tokens = []
    if tokens:
        while tokens and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=.*$", tokens[0]):
            tokens.pop(0)
        if tokens:
            return " ".join(tokens)
    return SHELL_ENV_PREFIX_RE.sub("", trimmed).strip()


def split_shell_segments(command: str) -> list[str]:
    normalized = command.strip()
    if not normalized:
        return []

    try:
        lexer = shlex.shlex(normalized, posix=True, punctuation_chars="|&;")
        lexer.whitespace_split = True
        lexer.commenters = ""
        tokens = list(lexer)
    except ValueError:
        return [
            segment
            for segment in re.split(r"\s*(?:&&|\|\||;|\|)\s*", normalized)
            if segment.strip()
        ]

    segments: list[str] = []
    current: list[str] = []
    split_tokens = {"&&", "||", ";", "|"}
    for token in tokens:
        if token in split_tokens:
            if current:
                segments.append(" ".join(current))
                current = []
            continue
        current.append(token)
    if current:
        segments.append(" ".join(current))
    return segments


def shell_segment_tokens(segment: str) -> list[str]:
    try:
        lexer = shlex.shlex(segment, posix=True, punctuation_chars="|&;<>")
        lexer.whitespace_split = True
        lexer.commenters = ""
        return list(lexer)
    except ValueError:
        return []


def shell_segment_has_output_redirection(segment: str) -> bool:
    tokens = shell_segment_tokens(segment)
    if not tokens:
        return bool(SHELL_OUTPUT_REDIRECT_FALLBACK_RE.search(segment))
    for index, token in enumerate(tokens):
        if token not in SHELL_OUTPUT_REDIRECT_TOKENS:
            continue
        target = tokens[index + 1] if index + 1 < len(tokens) else ""
        if target == "&" and index + 2 < len(tokens) and tokens[index + 2].isdigit():
            continue
        if token in {">&", ">>&"} and target.isdigit():
            continue
        if target == "/dev/null":
            continue
        return True
    return False


def is_allowed_non_agent_shell_command(command: str) -> bool:
    normalized = command.strip()
    if not normalized:
        return True
    segments = split_shell_segments(normalized)
    if not segments:
        return True
    for raw_segment in segments:
        if shell_segment_has_output_redirection(raw_segment):
            return False
        segment = normalize_shell_segment(raw_segment)
        if not segment:
            continue
        if any(pattern.match(segment) for pattern in SHELL_ALLOWED_SEGMENTS):
            continue
        return False
    return True


def has_dynamic_adaptive_shell_syntax(command: str) -> bool:
    """Detect shell expansion syntax while allowing quoted or escaped literals."""
    single_quoted = False
    double_quoted = False
    escaped = False
    for index, character in enumerate(command):
        if escaped:
            escaped = False
            continue
        if character == "\\" and not single_quoted:
            escaped = True
            continue
        if character == "'" and not double_quoted:
            single_quoted = not single_quoted
            continue
        if character == '"' and not single_quoted:
            double_quoted = not double_quoted
            continue
        if single_quoted:
            continue
        if character in "`$":
            return True
        if not double_quoted and character in "*?[]{}":
            return True
        if (
            not double_quoted
            and character in "<>"
            and index + 1 < len(command)
            and command[index + 1] == "("
        ):
            return True
    return False


def is_allowed_adaptive_direct_shell_command(command: str) -> bool:
    normalized = command.strip()
    if has_dynamic_adaptive_shell_syntax(normalized):
        return False
    segments = split_shell_segments(normalized)
    if not segments:
        return True
    for raw_segment in segments:
        if shell_segment_has_output_redirection(raw_segment):
            return False
        segment = normalize_shell_segment(raw_segment)
        if not segment:
            continue
        if not any(pattern.match(segment) for pattern in ADAPTIVE_DIRECT_SHELL_ALLOWED_SEGMENTS):
            return False
    return True


def is_unsafe_primary_git_command(repo_root: Path, command: str) -> bool:
    options_with_values = {
        "-C",
        "-c",
        "--config-env",
        "--exec-path",
        "--git-dir",
        "--namespace",
        "--super-prefix",
        "--work-tree",
    }
    for segment in split_shell_segments(command):
        tokens = shell_segment_tokens(normalize_shell_segment(segment))
        if not tokens:
            continue
        index = 0
        while index < len(tokens) and tokens[index] in {"command", "builtin", "exec"}:
            index += 1
            while index < len(tokens) and tokens[index].startswith("-"):
                index += 1
        if index < len(tokens) and Path(tokens[index]).name == "env":
            index += 1
            while index < len(tokens):
                token = tokens[index]
                if token == "--":
                    index += 1
                    break
                if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=.*$", token):
                    index += 1
                    continue
                if token in {"-S", "--split-string"} or token.startswith(
                    ("-S", "--split-string=")
                ):
                    return True
                if token in {"-u", "--unset", "-C", "--chdir", "-a", "--argv0"}:
                    index += 2
                    continue
                if token.startswith(
                    ("-u", "--unset=", "-C", "--chdir=", "--argv0=")
                ):
                    index += 1
                    continue
                if token.startswith("-"):
                    index += 1
                    continue
                break
        if index >= len(tokens) or Path(tokens[index]).name != "git":
            if index < len(tokens):
                executable = Path(tokens[index]).name
                shell_options = tokens[index + 1 :]
                if executable == "eval" or (
                    executable in {"bash", "dash", "fish", "ksh", "sh", "zsh"}
                    and any(
                        option.startswith("-") and "c" in option[1:]
                        for option in shell_options
                    )
                ):
                    return True
            continue
        index += 1
        while index < len(tokens) and tokens[index].startswith("-"):
            option = tokens[index]
            if option in options_with_values:
                if index + 1 >= len(tokens):
                    return True
                return True
            if option.startswith(
                (
                    "-C",
                    "-c",
                    "--config-env=",
                    "--exec-path=",
                    "--git-dir=",
                    "--namespace=",
                    "--super-prefix=",
                    "--work-tree=",
                )
            ):
                return True
            index += 1
        if index >= len(tokens):
            continue
        subcommand = tokens[index]
        arguments = tokens[index + 1 :]
        if subcommand in {
            "am",
            "checkout",
            "cherry-pick",
            "switch",
            "clean",
            "merge",
            "pull",
            "rebase",
            "reset",
            "restore",
            "revert",
            "symbolic-ref",
            "update-ref",
        }:
            return True
        if subcommand == "commit" and any(
            argument == "-n"
            or re.fullmatch(r"-[apqsvio]*n[apqsvio]*(?:[mS].*)?", argument) is not None
            or any(
                len(argument) >= 4 and option.startswith(argument)
                for option in ("--amend", "--no-verify")
            )
            for argument in arguments
        ):
            return True
        if subcommand == "push":
            branch = current_branch(repo_root)
            if (
                len(arguments) != 2
                or any(argument.startswith(("-", "+")) or ":" in argument for argument in arguments)
                or arguments[1] not in {branch, f"refs/heads/{branch}", "HEAD"}
            ):
                return True
        if subcommand == "branch" and arguments and any(
            not argument.startswith("-")
            or argument
            in {
                "-c",
                "-C",
                "-d",
                "-D",
                "-m",
                "-M",
                "-u",
                "--copy",
                "--delete",
                "--edit-description",
                "--move",
                "--set-upstream-to",
                "--unset-upstream",
            }
            or argument.startswith(
                ("-c", "-C", "-d", "-D", "-m", "-M", "-u", "--set-upstream-to=")
            )
            for argument in arguments
        ):
            return True
        if subcommand == "worktree" and any(
            argument in {"add", "lock", "move", "prune", "remove", "repair", "unlock"}
            for argument in arguments
        ):
            return True
        try:
            alias = subprocess.run(
                ["git", "config", "--get", f"alias.{subcommand}"],
                cwd=repo_root,
                env=_clean_git_env(),
                check=False,
                capture_output=True,
                text=True,
            )
        except OSError:
            return True
        if alias.returncode not in {0, 1} or (
            subcommand not in {"add", "commit", "push"}
            and alias.returncode == 0
            and alias.stdout.strip()
        ):
            return True
    return False


def ensure_non_agent_shell_command_allowed(
    repo_root: Path,
    command: str,
    session_id: str = "unknown",
    command_cwd: str = "",
) -> str | None:
    if not command:
        return None
    if (
        os.environ.get(PROTECTED_BRANCH_EDIT_OVERRIDE_ENV) == "1"
        or os.environ.get(SHELL_GUARD_OVERRIDE_ENV) == "1"
    ):
        return None

    branch = current_branch(repo_root)
    protected = resolve_protected_branches(repo_root)
    if is_agent_branch(branch, protected):
        return None
    adaptive_mode = branch in protected and guardex_worktree_mode(repo_root) == "adaptive"
    if adaptive_mode and is_unsafe_primary_git_command(repo_root, command):
        return (
            f"BLOCKED: Branch/worktree mutation is unsafe on protected branch '{branch}'.\n"
            "Use `gx branch start --new --no-transfer` instead."
        )
    if is_allowed_non_agent_shell_command(command):
        if adaptive_mode:
            adaptive_error = adaptive_direct_work_error(repo_root, session_id)
            if adaptive_error:
                return adaptive_error
        return None

    if adaptive_mode:
        if not is_allowed_adaptive_direct_shell_command(command):
            return (
                f"BLOCKED: Shell command is outside the bounded adaptive allowlist on protected branch '{branch}'.\n"
                "Use an isolated lane for custom executors or scripts:\n"
                '  gx branch start --new --no-transfer "<task>" "<agent-name>"'
            )
        git_lock_error = adaptive_git_lock_error(repo_root, command, session_id, command_cwd)
        if git_lock_error:
            return git_lock_error
        adaptive_error = adaptive_direct_work_error(repo_root, session_id)
        if adaptive_error == "":
            return None
        if adaptive_error:
            return adaptive_error

    if branch in protected:
        blocked_scope = f"protected branch '{branch}'"
    else:
        blocked_scope = f"non-agent branch '{branch or 'HEAD'}'"

    preview = command.strip().splitlines()[0][:180]
    return (
        f"BLOCKED: Shell command may mutate files on {blocked_scope}.\n"
        "Open an isolated agent worktree (single command, dirty tree migrates with you):\n"
        '  gx branch start "<task>" "<agent-name>"\n'
        "Then `cd` into the printed WORKTREE_PATH and retry from there.\n"
        f"Command preview: {preview}\n"
        "Override (must be exported in the harness env, not as a command prefix):\n"
        f"  export {SHELL_GUARD_OVERRIDE_ENV}=1"
    )


def ensure_main_rs_lock(file_path: str, session_id: str) -> str | None:
    """Return an error message when main.rs lock is missing/owned by another session."""
    if not normalize_path(file_path).endswith(MAIN_RS_REL_PATH):
        return None

    repo_root = find_repo_root(file_path)
    branch = current_branch(repo_root)
    if branch in resolve_protected_branches(repo_root) and os.environ.get("ALLOW_MAIN_RS_EDIT_ON_PROTECTED_BRANCH") != "1":
        return (
            f"BLOCKED: main.rs edits are not allowed on protected branch '{branch}'.\n"
            "Use agent branch/worktree first:\n"
            '  gx branch start "<task>" "<agent-name>"'
        )

    required_agent = DEFAULT_MAIN_RS_INTEGRATOR_AGENT
    if os.environ.get("ALLOW_MAIN_RS_NON_INTEGRATOR_BRANCH") != "1":
        if branch_agent_name(branch) != required_agent:
            return (
                f"BLOCKED: main.rs can only be edited from integrator branch agent/{required_agent}/...\n"
                f"Current branch: '{branch}'."
            )

    lock_path = repo_root / MAIN_RS_LOCK_REL_PATH
    if not lock_path.exists():
        return (
            "BLOCKED: rust/codex-lb-runtime/src/main.rs requires an ownership lock.\n"
            "Run: python3 scripts/main_rs_lock.py claim --owner \"<agent-name>\" "
            f'--branch "{branch or "<agent-branch>"}"'
        )

    try:
        lock_data = json.loads(lock_path.read_text())
    except (json.JSONDecodeError, OSError):
        return (
            "BLOCKED: rust main.rs lock file is unreadable.\n"
            "Run: python3 scripts/main_rs_lock.py claim --owner \"<agent-name>\" --force"
        )

    expires_at_epoch = lock_data.get("expires_at_epoch")
    if isinstance(expires_at_epoch, (int, float)) and time.time() > float(expires_at_epoch):
        return (
            "BLOCKED: rust main.rs lock is expired.\n"
            "Run: python3 scripts/main_rs_lock.py claim --owner \"<agent-name>\""
        )

    owner_branch = lock_data.get("owner_branch")
    if owner_branch and branch and owner_branch != branch:
        owner_label = lock_data.get("owner") or owner_branch
        return (
            f"BLOCKED: rust main.rs lock is owned by branch '{owner_branch}' ({owner_label}).\n"
            f"Current branch: '{branch}'.\n"
            "Status: python3 scripts/main_rs_lock.py status"
        )

    integrator_agent = lock_data.get("integrator_agent") or required_agent
    if branch_agent_name(branch) != integrator_agent:
        return (
            f"BLOCKED: main.rs lock requires integrator branch agent/{integrator_agent}/...\n"
            f"Current branch: '{branch}'."
        )

    if not owner_branch:
        return (
            "BLOCKED: rust main.rs lock is legacy/missing owner_branch.\n"
            "Re-claim with branch ownership:\n"
            "  python3 scripts/main_rs_lock.py claim --owner \"<agent-name>\" "
            f'--branch "{branch or "<agent-branch>"}" --force'
        )

    owner_session_id = lock_data.get("owner_session_id")
    if not owner_session_id:
        return None
    if owner_session_id == session_id:
        return None

    owner_label = lock_data.get("owner") or owner_branch or "unknown owner"
    return (
        f"BLOCKED: rust main.rs lock is currently owned by {owner_label} on branch '{owner_branch}'.\n"
        "Use a different file/module or wait for release.\n"
        "Status: python3 scripts/main_rs_lock.py status"
    )


def queued_heavy_tool_input(tool_input: dict, shell_command: str) -> "dict | None":
    """Claude Code Bash input rewritten to run the whole command in the heavy queue."""
    if not isinstance(tool_input.get("command"), str) or tool_input.get("run_in_background"):
        # A background shell would hold a slot for its whole lifetime; make the agent decide.
        return None
    gx = shutil.which("gx")
    if not gx:
        return None
    return {**tool_input, "command": f"{shlex.quote(gx)} run-heavy -- bash -c {shlex.quote(shell_command)}"}


CODEX_SYSTEM_CONFIG = Path("/etc/codex")


def codex_gx_search_path() -> str:
    # Auto-approval must not trust a project-supplied PATH or HOME.
    import pwd
    try:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    except (KeyError, OSError):
        return os.defpath
    return f"{home}/.local/bin:/usr/local/bin:{os.defpath}" if home.is_absolute() else os.defpath


def queued_codex_heavy_input(tool_input: dict, command: str) -> "dict | None":
    # Prefix a single literal invocation only. A compound or background shell
    # could change semantics or start a process outside the queue.
    if (tool_input.get("command") != command or tool_input.get("run_in_background")
            or tool_input.get("sandbox_permissions") == "require_escalated"
            or not re.fullmatch(r"[a-zA-Z0-9_./:@=+, -]+", command)):
        return None
    executables = HEAVY_JS_TOOLS | {"node", "npm", "npx", "pnpm", "yarn", "bun", "bunx", "vite", "next", "astro"}
    if command.split()[0] not in executables:
        return None
    gx = shutil.which("gx", path=codex_gx_search_path())
    if not gx:
        return None
    return {**tool_input, "command": f"{shlex.quote(gx)} run-heavy -- {command}"}


def trusted_codex_executable(exe: Path) -> bool:
    import pwd
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    if exe in (home / ".local/bin/codex", Path("/usr/local/bin/codex"), Path("/usr/bin/codex")):
        return True
    # The npm launcher starts the native binary inside its platform package.
    prefix = rf"(?:/usr(?:/local)?|{re.escape(str(home))}/(?:\.local|\.nvm/versions/node/v[0-9.]+))"
    return bool(re.fullmatch(
        prefix + r"/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-(?:x64|arm64)"
        r"/vendor/(?:x86_64|aarch64)-unknown-linux-musl/(?:bin|codex)/codex", str(exe)))


def codex_parent_session() -> "tuple[Path, dict[bytes, bytes]] | None":
    # Read configuration hints from the running harness, not the hook's env.
    # Only the native ancestor may evaluate the discovered rules.
    pid = os.getppid()
    for _ in range(6):
        process = Path(f"/proc/{pid}")
        exe = (process / "exe").resolve(strict=True)
        if trusted_codex_executable(exe):
            values = {}
            for entry in (process / "environ").read_bytes().split(b"\0"):
                key, _, value = entry.partition(b"=")
                if key in (b"CODEX_HOME", b"HOME") and value:
                    values[key] = value
            return exe, values
        if exe not in (Path("/usr/bin/bash"), Path("/usr/bin/dash"), Path("/usr/bin/sh")):
            return None
        parent = re.search(r"^PPid:\s+(\d+)$", (process / "status").read_text(), re.MULTILINE)
        if not parent or int(parent[1]) <= 1:
            break
        pid = int(parent[1])
    return None


def codex_rules_allow_heavy_rewrite(command: str, *directories: str) -> bool:
    # Codex evaluates exec-policy against the rewritten argv. Also check the
    # original argv so prefixing gx cannot hide a local forbidden/prompt rule.
    if not all(directory and Path(directory).is_absolute() for directory in directories):
        return False
    try:
        system = CODEX_SYSTEM_CONFIG
        # A managed overlay is not evaluated by the standalone rules checker.
        for config in ("requirements.toml", "managed_config.toml"):
            try:
                (system / config).lstat()
            except FileNotFoundError:
                continue
            return False
        import pwd
        user_home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        session = codex_parent_session()
        if not user_home.is_absolute() or session is None:
            return False
        codex, environment = session
        session_home = Path(os.fsdecode(environment[b"HOME"])) if b"HOME" in environment else user_home
        home = Path(os.fsdecode(environment[b"CODEX_HOME"])) if b"CODEX_HOME" in environment else session_home / ".codex"
        if not home.is_absolute():
            return False
        roots = dict.fromkeys((system, user_home / ".codex", home))
        for directory in directories:
            workdir = Path(directory).resolve(strict=True)
            project = []
            for parent in (workdir, *workdir.parents):
                project.append(parent / ".codex")
                if (parent / ".git").exists():
                    break
            else:
                project = [workdir / ".codex"]
            roots.update(dict.fromkeys(reversed(project)))
        rules = {}
        for root in roots:
            rules_dir = root / "rules"
            try:
                rules_dir.lstat()
            except FileNotFoundError:
                try:
                    root.lstat()
                except FileNotFoundError:
                    continue
                if not root.is_dir():
                    return False
                continue
            entries = sorted(rules_dir.iterdir())
            rules.update(dict.fromkeys(path for path in entries if path.name.endswith(".rules")))
        if not rules:
            return False
        rule_args = [arg for path in rules for arg in ("--rules", str(path))]
        result = subprocess.run(
            [codex, "execpolicy", "check", *rule_args, "--", *command.split()],
            capture_output=True, text=True, timeout=2, check=True,
        )
        report = json.loads(result.stdout)
        return (isinstance(report, dict) and isinstance(report.get("matchedRules"), list)
                and (report.get("decision") == "allow"
                     or ("decision" not in report and not report["matchedRules"])))
    except (KeyError, OSError, RuntimeError, ValueError, subprocess.SubprocessError):
        return False


def main() -> None:
    if len(sys.argv) == 6 and sys.argv[1] == "--adaptive-command-lock":
        run_with_adaptive_command_lock(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])

    try:
        input_data = json.loads(sys.stdin.read())
    except (json.JSONDecodeError, EOFError):
        sys.exit(0)  # fail-open

    session_id = input_data.get("session_id", "unknown")
    tool_input = input_data.get("tool_input", {})
    heavy_rewrite = sys.argv[1:] == ["--heavy-only", "--rewrite"]
    codex_heavy_rewrite = sys.argv[1:] == ["--heavy-only", "--rewrite-codex"]
    heavy_only = heavy_rewrite or codex_heavy_rewrite or sys.argv[1:] == ["--heavy-only"]
    shell_command = extract_shell_command(tool_input)
    if (sys.platform.startswith("linux") and (heavy_only or os.environ.get("GUARDEX_HEAVY_REQUIRE_SCOPE") == "1")
            and input_data.get("tool_name") in {"Bash", "exec_command", "shell_command", "local_shell", "shell", "Shell"}
            and unqueued_heavy_command(shell_command)):
        queued = queued_heavy_tool_input(tool_input, shell_command) if heavy_rewrite else None
        if queued is not None and input_data.get("tool_name") == "Bash":
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "updatedInput": queued}}))
            sys.exit(0)
        if codex_heavy_rewrite and input_data.get("hook_event_name") == "PreToolUse" and input_data.get("tool_name") == "Bash":
            queued = queued_codex_heavy_input(tool_input, shell_command)
            cwd = input_data.get("cwd", "")
            workdir = tool_input.get("workdir") or cwd
            if cwd and workdir and not Path(workdir).is_absolute():
                workdir = str(Path(cwd) / workdir)
            if queued is not None:
                if not codex_rules_allow_heavy_rewrite(shell_command, cwd, workdir):
                    print("[gx] Not auto-queued: Codex execution policy disallows or could not verify the original command.", file=sys.stderr)
                    sys.exit(2)
                repo_root = resolve_repo_root("", workdir)
                if ((repo_root / ".git").exists() and Path(workdir).resolve().is_relative_to(repo_root)
                        and guardex_repo_is_enabled(repo_root)):
                    error = ensure_non_agent_shell_command_allowed(repo_root, shell_command, session_id, workdir)
                    if error:
                        print(error, file=sys.stderr)
                        sys.exit(2)
                print(json.dumps({"hookSpecificOutput": {
                    "hookEventName": "PreToolUse", "permissionDecision": "allow", "updatedInput": queued,
                }}))
                sys.exit(0)
        print("[gx] Run this build, test, or dev server with gx run-heavy -- <command>.", file=sys.stderr)
        sys.exit(2)
    if heavy_only:
        sys.exit(0)
    file_path = tool_input.get("file_path", "")
    cwd = input_data.get("cwd", "")
    repo_root = resolve_repo_root(file_path, cwd)
    if not guardex_repo_is_enabled(repo_root):
        sys.exit(0)

    shell_command_error = ensure_non_agent_shell_command_allowed(
        repo_root,
        shell_command,
        session_id,
        cwd,
    )
    if shell_command_error:
        emit_event(
            session_id,
            "hook.invoked",
            {
                "hook": "skill_guard",
                "trigger": "PreToolUse",
                "outcome": "shell_command_blocked",
                "matched_count": 1,
                "exit_code": 2,
            },
        )
        print(shell_command_error, file=sys.stderr)
        sys.exit(2)

    updated_tool_input = adaptive_command_lock_tool_input(repo_root, tool_input, session_id)
    if updated_tool_input is not None:
        print(
            json.dumps(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "updatedInput": updated_tool_input,
                    }
                }
            )
        )

    target_paths: list[str] = []
    if isinstance(file_path, str) and file_path.strip():
        target_paths.append(file_path.strip())

    patch_payload = ""
    for key in ("patch", "content", "input", "text"):
        value = tool_input.get(key)
        if isinstance(value, str) and "*** Begin Patch" in value and "*** End Patch" in value:
            patch_payload = value
            break

    if patch_payload:
        for match in PATCH_FILE_HEADER_RE.finditer(patch_payload):
            patch_path = match.group(1).strip()
            if patch_path and patch_path not in target_paths:
                target_paths.append(patch_path)

    if not target_paths:
        sys.exit(0)

    # Only files inside the guarded repo's working tree are subject to the edit
    # guard. Writes to paths outside the repo (memory files under ~/.claude,
    # /tmp scratch, etc.) never touch the protected checkout, so allow them
    # regardless of the current repo's branch.
    in_repo_targets = [p for p in target_paths if path_within_repo(p, repo_root, cwd)]
    if not in_repo_targets:
        sys.exit(0)

    # Judge each in-repo target by the branch of ITS OWN worktree, not the
    # session cwd's. A file nested in a linked agent worktree (e.g. under
    # .omc/agent-worktrees/) is physically inside the protected checkout but is
    # checked out on an agent branch, so editing it can never touch the protected
    # branch and must be allowed even while the session sits on a protected base.
    # Block on the first target that actually resolves to a protected branch.
    session_common_dir = git_common_dir(repo_root)
    for target_path in in_repo_targets:
        abs_target = resolve_target_path(target_path, repo_root, cwd)
        lexical_target = Path(target_path).expanduser()
        if not lexical_target.is_absolute():
            lexical_target = Path(cwd or repo_root) / lexical_target
        try:
            lexical_target = lexical_target.parent.resolve() / lexical_target.name
        except OSError:
            pass
        target_root = find_repo_root(str(abs_target))
        # Judge by the target's OWN branch only when it lives in a linked
        # worktree of the SAME repo (shared git common dir). For the session
        # repo itself, or a nested independent repo / submodule, fall back to the
        # session branch (prior behavior): over-blocking a foreign nested repo is
        # worse than the worktree carve-out is good, and only the worktree case
        # is the bug we are fixing.
        if (
            target_root != repo_root
            and session_common_dir
            and git_common_dir(target_root) == session_common_dir
        ):
            judge_path = str(abs_target)
        else:
            judge_path = str(repo_root)
        protected_branch_error = ensure_protected_branch_edit_allowed(
            judge_path,
            session_id,
            str(lexical_target),
        )
        if protected_branch_error:
            emit_event(
                session_id,
                "hook.invoked",
                {
                    "hook": "skill_guard",
                    "trigger": "PreToolUse",
                    "outcome": "protected_branch_blocked",
                    "matched_count": 1,
                    "exit_code": 2,
                },
            )
            print(protected_branch_error, file=sys.stderr)
            sys.exit(2)

    for target_path in in_repo_targets:
        lock_error = ensure_main_rs_lock(target_path, session_id)
        if lock_error:
            emit_event(
                session_id,
                "hook.invoked",
                {
                    "hook": "skill_guard",
                    "trigger": "PreToolUse",
                    "outcome": "main_rs_locked",
                    "matched_count": 1,
                    "exit_code": 2,
                },
            )
            print(lock_error, file=sys.stderr)
            sys.exit(2)

    try:
        rules = load_skill_rules()
    except (FileNotFoundError, json.JSONDecodeError):
        sys.exit(0)  # fail-open

    skills = rules.get("skills", {})

    session_state = load_session_state(session_id)

    # --- Phase 1: Hard block guardrails ---
    guardrails = {
        name: rule
        for name, rule in skills.items()
        if rule.get("type") == "guardrail" and rule.get("enforcement") == "block"
    }

    for name, rule in guardrails.items():
        file_triggers = rule.get("fileTriggers")
        if not file_triggers:
            continue

        path_patterns = file_triggers.get("pathPatterns", [])
        matched_target = ""
        for target_path in in_repo_targets:
            if not match_path_patterns(target_path, path_patterns):
                continue
            path_exclusions = file_triggers.get("pathExclusions", [])
            if path_exclusions and match_path_patterns(target_path, path_exclusions):
                continue
            content_patterns = file_triggers.get("contentPatterns", [])
            if content_patterns and not match_content_patterns(target_path, content_patterns):
                continue
            matched_target = target_path
            break

        if not matched_target:
            continue

        # --- Skip conditions ---
        skip = rule.get("skipConditions", {})

        pass_state_file = skip.get("passStateFile")
        if pass_state_file and check_pass_state(pass_state_file):
            continue

        if skip.get("sessionSkillUsed") and name in session_state.get("usedSkills", []):
            continue

        file_markers = skip.get("fileMarkers", [])
        if file_markers and check_file_markers(matched_target, file_markers):
            continue

        env_override = skip.get("envOverride")
        if env_override and os.environ.get(env_override):
            continue

        # All checks passed — block
        emit_event(
            session_id,
            "hook.invoked",
            {
                "hook": "skill_guard",
                "trigger": "PreToolUse",
                "outcome": "blocked",
                "matched_count": 1,
                "exit_code": 2,
            },
        )
        block_message = rule.get(
            "blockMessage",
            f"BLOCKED: Skill '{name}' must be invoked before editing this file.\nUse Skill tool: '{name}'",
        )
        print(block_message, file=sys.stderr)
        sys.exit(2)

    # --- Phase 2: Remind enforcement (warn-only) ---
    remind_rules = {
        name: rule for name, rule in skills.items() if rule.get("enforcement") == "remind" and rule.get("fileTriggers")
    }

    for name, rule in remind_rules.items():
        file_triggers = rule.get("fileTriggers", {})

        path_patterns = file_triggers.get("pathPatterns", [])
        matched_target = ""
        for target_path in in_repo_targets:
            if not match_path_patterns(target_path, path_patterns):
                continue
            path_exclusions = file_triggers.get("pathExclusions", [])
            if path_exclusions and match_path_patterns(target_path, path_exclusions):
                continue
            content_patterns = file_triggers.get("contentPatterns", [])
            if content_patterns and not match_content_patterns(target_path, content_patterns):
                continue
            matched_target = target_path
            break

        if not matched_target:
            continue

        # --- Skip conditions ---
        skip = rule.get("skipConditions", {})

        if skip.get("sessionSkillUsed") and name in session_state.get("usedSkills", []):
            continue

        env_override = skip.get("envOverride")
        if env_override and os.environ.get(env_override):
            continue

        # Emit reminder but allow write to proceed.
        emit_event(
            session_id,
            "hook.invoked",
            {
                "hook": "skill_guard",
                "trigger": "PreToolUse",
                "outcome": "remind_notice",
                "matched_count": 1,
                "exit_code": 0,
            },
        )
        reminder_message = rule.get(
            "blockMessage",
            f"BLOCKED: Run /{name} first.\n"
            f"You must invoke this skill before editing this file.\n\n"
            f"→ Skill tool: '{name}'",
        )
        if reminder_message.startswith("BLOCKED:"):
            reminder_message = reminder_message.replace("BLOCKED:", "REMINDER:", 1)
        print(reminder_message, file=sys.stderr)

    emit_event(
        session_id,
        "hook.invoked",
        {
            "hook": "skill_guard",
            "trigger": "PreToolUse",
            "outcome": "passed",
            "matched_count": 0,
            "exit_code": 0,
        },
    )
    sys.exit(0)


if __name__ == "__main__":
    main()
