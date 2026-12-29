"""Per-user Linux admission control for foreground build and test commands."""
from __future__ import annotations

import contextlib
import fcntl
import glob
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import time

MIB = 1024 ** 2
GIB = 1024 * MIB
MAX_SLOTS = 4
CGROUP = Path("/sys/fs/cgroup")


def read(path):
    try:
        return Path(path).read_text()
    except OSError:
        return ""


def counters(path):
    return {key.rstrip(":"): int(value) for key, value, *_ in
            (line.split() for line in read(path).splitlines() if line.strip())
            if value.isdecimal()}


def number(path):
    value = read(path).strip()
    return int(value) if value.isdecimal() else None


def current_group():
    for line in read("/proc/self/cgroup").splitlines():
        if line.startswith("0::/"):
            group = (CGROUP / line[4:]).resolve()
            if group == CGROUP or CGROUP in group.parents:
                return group
    return None


def v1_memory_group():
    for line in read("/proc/self/cgroup").splitlines():
        _, controllers, group = line.split(":", 2)
        if "memory" in controllers.split(","):
            break
    else:
        return None
    for line in read("/proc/self/mountinfo").splitlines():
        left, separator, right = line.partition(" - ")
        if not separator:
            continue
        fs, _, options = right.split()
        if fs != "cgroup" or "memory" not in options.split(","):
            continue
        root, mount = (Path(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), field))
                       for field in left.split()[3:5])
        try:
            directory = (mount / Path(group).relative_to(root)).resolve()
        except ValueError:
            continue
        if (directory == mount or mount in directory.parents) and (directory / "memory.limit_in_bytes").is_file():
            return mount, directory
    return None


def reclaimable(group, v1):
    """Cgroup memory the kernel can drop on demand: page cache and reclaimable slab.

    memory.current / memory.usage_in_bytes count it as used, while the host's
    MemAvailable counts it as available. Without this, a busy desktop slice with
    a few GiB of cache looks full and no heavy job is admitted.
    """
    stats = {}
    for line in read(group / "memory.stat").splitlines():
        name, _, value = line.partition(" ")
        if value.strip().isdecimal():
            stats[name.removeprefix("total_") if v1 else name] = int(value)
    # Like MemAvailable, stay conservative: cold cache counts in full, while hot
    # cache and slab are only partly reclaimable under sudden pressure.
    return (stats.get("inactive_file", 0) + stats.get("active_file", 0) // 2
            + (0 if v1 else stats.get("slab_reclaimable", 0) // 2))


def cgroup_headroom(total, available):
    v1 = v1_memory_group()
    root, group = v1 or (CGROUP, current_group())
    if group is None:
        return total, available
    limit_file, usage_file = ("memory.limit_in_bytes", "memory.usage_in_bytes") if v1 else ("memory.max", "memory.current")
    for parent in (group, *group.parents):
        if not v1 or parent == group or read(parent / "memory.use_hierarchy").strip() != "0":
            limit = number(parent / limit_file)
            used = number(parent / usage_file)
            if limit is not None:
                total = min(total, limit)
                used = max(0, (used or 0) - reclaimable(parent, v1))
                available = min(available, max(0, limit - used))
        if parent == root:
            break
    return total, available


def cpu_count():
    try:
        return len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        return os.cpu_count() or 1


def guard_reserve(total):
    # The host memory guard (gx mem-doctor --install-guard) SIGTERMs heavy
    # scopes once available RAM drops below min(7 GiB, 22% of RAM), whatever
    # their size. Admitting a job below that line only starts it to be
    # stopped seconds later (exit 143), so the queue keeps the same reserve.
    # The guard scales by the host's MemTotal, not a cgroup limit.
    override = os.environ.get("GX_BUILD_GUARD_AVAILABLE_MIB", "")
    if override.isdigit():
        return int(override) * MIB
    if override:
        print(f"[gx] GX_BUILD_GUARD_AVAILABLE_MIB={override!r} is not whole MiB; ignoring.", file=sys.stderr)
    host = host_mem_total() or total
    return min(7168, (host // MIB) * 22 // 100) * MIB


def host_mem_total():
    try:
        with open("/proc/meminfo") as meminfo:
            for line in meminfo:
                if line.startswith("MemTotal:"):
                    return int(line.split()[1]) * 1024
    except (OSError, ValueError, IndexError):
        pass
    return 0


PEAKS_FILE = "peaks.json"
PEAKS_KEEP = 8
LEARN_MIN_SAMPLES = 10  # ~5 s of runtime at the 0.5 s sampling interval
PEAKS_MAX_SIGNATURES = 200
MIN_JOB_BYTES = 512 * MIB
PACKAGE_MANAGERS = {"pnpm", "npm", "yarn", "bun", "npx", "pnpx"}
RUNNER_WORDS = {"run", "run-script", "exec", "dlx", "x"}
# Options of package managers that consume the next argument as their value.
VALUE_OPTIONS = {"--filter", "-F", "--prefix", "-C", "--dir", "--cwd", "--workspace", "-w",
                 "--registry", "--config", "--cache", "-p", "--package"}
# pnpm's -w (--workspace-root) and --workspace are flags, not value options.
PNPM_FLAGS = {"-w", "--workspace", "--workspace-root"}
# Interpreters: the script (or `-m module`, `--test`) names the job; inline code (-c/-e) has no stable name.
INTERPRETERS = {"node", "python", "python3", "deno", "ruby", "perl"}
INLINE_CODE = {"-c", "-e", "--eval", "-p", "--print"}
SUBCOMMAND_VALUE_OPTIONS = {"-C", "-f", "-j", "-l", "-p", "-pl", "--file", "--directory", "--jobs",
                            "--manifest-path", "--project-dir", "--settings-file", "-o", "--output"}
SUBCOMMAND_TOOLS = {"cargo", "go", "gradle", "gradlew", "mvn", "dotnet", "bazel", "mix", "make", "turbo", "nx"}
INTERPRETER_VALUE_OPTIONS = {"-r", "--require", "--import", "--loader", "--experimental-loader",
                             "--env-file", "--conditions", "-C", "-W", "-X", "-I"}


def learning_enabled():
    return os.environ.get("GUARDEX_HEAVY_LEARN") != "0"


def clean_word(word):
    # Never let paths or secret-looking values into a signature.
    word = word.strip()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,39}", word):
        return None
    return word


WRAPPERS = {"bash", "sh", "dash", "zsh", "fish", "env", "timeout", "nice", "ionice", "xargs",
            "nohup", "time", "stdbuf", "setsid", "sudo", "exec"}


def interpreter_signature(program, args):
    """`node build.js` -> 'node build.js', `python3 -m pytest` -> 'python3 -m pytest',
    `node --test` -> 'node --test'; inline code or an unreadable script name -> None."""
    skip = False
    for index, arg in enumerate(args):
        if skip:
            skip = False
            continue
        if arg in INLINE_CODE:
            return None
        if arg == "-m":
            module = clean_word(args[index + 1]) if index + 1 < len(args) else None
            return f"{program} -m {module}" if module else None
        if arg == "--test":
            return f"{program} --test"
        if arg.startswith("-"):
            skip = "=" not in arg and arg in INTERPRETER_VALUE_OPTIONS  # e.g. node -r dotenv/config
            continue
        script = clean_word(os.path.basename(arg))
        return f"{program} {script}" if script else None
    return None


def repo_key(start=None):
    """Short, path-free key of the enclosing repository (nearest .git upwards), or None."""
    import hashlib
    with contextlib.suppress(OSError):
        here = Path(start or os.getcwd()).resolve()
        for folder in (here, *here.parents):
            marker = folder / ".git"
            if marker.is_file():
                # Linked worktree (agents run in many): key on the shared git dir so they share peaks.
                text = marker.read_text(errors="replace").strip()
                if text.startswith("gitdir:"):
                    gitdir = (folder / text[7:].strip()).resolve()
                    common = gitdir / "commondir"
                    marker = (gitdir / common.read_text().strip()).resolve() if common.exists() else gitdir
            if marker.exists():
                return hashlib.sha256(str(marker.resolve()).encode()).hexdigest()[:8]
    return None


def job_key(command, cwd=None):
    """Learned-peak key: the signature, scoped to the repository, so a small `pnpm test` in one
    repo never lowers the estimate for a monorepo's `pnpm test`."""
    signature = command_signature(command)
    if signature is None:
        return None
    repo = repo_key(cwd)
    return f"{repo}:{signature}" if repo else signature


def command_signature(command):
    """Coarse, deterministic job label: program, plus the script for package managers."""
    if not command:
        return None
    program = clean_word(os.path.basename(str(command[0])))
    if program is None:
        return None
    if program in WRAPPERS:
        return None  # a wrapper says nothing about the job it runs: never learn under its name
    if program in INTERPRETERS:
        return interpreter_signature(program, [str(arg) for arg in command[1:]])
    if program in SUBCOMMAND_TOOLS:
        # `cargo build` and `cargo fmt` differ by gigabytes: key on the first subcommand.
        sub, skip = None, False
        for word in map(str, command[1:]):
            if skip:
                skip = False
            elif word.startswith("-"):
                # make -C dir, make -j 4, gradle -p sub, mvn -pl mod: the value is not the subcommand.
                skip = "=" not in word and word in SUBCOMMAND_VALUE_OPTIONS
            elif not word.isdigit():
                sub = word
                break
        sub = clean_word(sub) if sub else None
        return f"{program} {sub}" if sub else program
    if program not in PACKAGE_MANAGERS:
        return program
    args = [str(arg) for arg in command[1:]]
    words = []
    skip = False
    for arg in args:
        if skip:
            skip = False
        elif arg.startswith("-"):
            skip = ("=" not in arg and arg in VALUE_OPTIONS
                    and not (program in ("pnpm", "pnpx") and arg in PNPM_FLAGS))
        else:
            word = clean_word(arg)
            if word is None:
                break
            if not words and word in RUNNER_WORDS:
                words.append(None)
                continue
            words.append(word)
            break
    words = [word for word in words if word]
    return f"{program} {words[0]}" if words else program


def load_peaks(directory):
    try:
        data = json.loads(read(Path(directory) / PEAKS_FILE))
        if not isinstance(data, dict):
            return {}
        table = {}
        for key, values in data.items():
            if (isinstance(key, str) and isinstance(values, list) and values
                    and all(isinstance(v, int) and not isinstance(v, bool) and v > 0 for v in values)):
                table[key] = values[-PEAKS_KEEP:]
        return table
    except (ValueError, TypeError, RecursionError):
        return {}


def record_peak(directory, signature, peak):
    """Append a measured peak for a signature. Failures are silent: learning is optional."""
    if not signature or not isinstance(peak, int) or peak <= 0 or not learning_enabled():
        return False
    directory = Path(directory)
    try:
        lock = os.open(directory / "peaks.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    except OSError:
        return False
    try:
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            return False
        fcntl.flock(lock, fcntl.LOCK_EX)
        table = load_peaks(directory)
        values = table.pop(signature, [])
        table[signature] = (values + [peak])[-PEAKS_KEEP:]
        while len(table) > PEAKS_MAX_SIGNATURES:
            del table[next(iter(table))]
        temporary = directory / f"{PEAKS_FILE}.{os.getpid()}.tmp"
        try:
            # O_EXCL | O_NOFOLLOW: never write through a planted symlink or a stale file.
            with contextlib.suppress(FileNotFoundError):
                temporary.unlink()
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "w") as handle:
                handle.write(json.dumps(table))
            os.replace(temporary, directory / PEAKS_FILE)
        finally:
            with contextlib.suppress(OSError):
                temporary.unlink()
        return True
    except OSError:
        return False
    finally:
        os.close(lock)


def learned_job_bytes(directory, signature, high):
    if not signature or not learning_enabled():
        return None
    values = load_peaks(directory).get(signature)
    if not values:
        return None
    return min(high, max(MIN_JOB_BYTES, max(values)))


def policy(total, available, active, signature=None, directory=None):
    configured_slots = int(os.environ.get("GUARDEX_HEAVY_MAX_JOBS", str(MAX_SLOTS)))
    if not 1 <= configured_slots <= MAX_SLOTS:
        raise ValueError(f"GUARDEX_HEAVY_MAX_JOBS must be between 1 and {MAX_SLOTS}")
    # Test runners fan out to every core (node --test, jest, vitest), so one job
    # can saturate the host. Admit one job per 4 cores and split the CPU between them.
    cpus = cpu_count()
    max_jobs = min(configured_slots, max(1, total // (8 * GIB)), max(1, cpus // 4)) if total else 0
    reserve = max(total // 8, min(512 * MIB, total // 4), guard_reserve(total))
    default_job = min(2 * GIB, total // 4)
    high = min(4 * GIB, total // 2)
    job = default_job
    if directory is not None:
        learned = learned_job_bytes(directory, signature, high)
        if learned is not None:
            job = learned
    # Active jobs are unknown here, so they count at the default estimate.
    free = available - reserve - active * default_job
    additional = min(max_jobs - active, free // max(1, job))
    maximum, swap = memory_limits(high)
    return {
        "maxJobs": max_jobs,
        "activeJobs": active,
        "admissibleJobs": max(0, additional),
        "reserveBytes": reserve,
        "estimatedJobBytes": job,
        "defaultJobBytes": default_job,
        "learning": learning_enabled(),
        "memoryHighBytes": high,
        "memoryMaxBytes": maximum,
        "memorySwapMaxBytes": swap,
        "cpuQuotaPercent": cpu_quota(cpus, max_jobs),
    }


def cpu_busy():
    """Whether programs had to wait for a processor too often in the last minute.

    The queue's own jobs are capped, but anything outside it can fill the machine as well.
    """
    limit = os.environ.get("GUARDEX_HEAVY_CPU_PRESSURE", "40")
    if not re.fullmatch(r"[0-9]{1,3}", limit) or int(limit) > 100:
        raise ValueError("GUARDEX_HEAVY_CPU_PRESSURE must be a percentage from 0 to 100")
    share = re.search(r"^some .*\bavg60=([0-9.]+)", read("/proc/pressure/cpu"), re.M)
    return int(limit) > 0 and share is not None and float(share[1]) > int(limit)


def cpu_blocks(plan, waited):
    """A busy processor keeps a second job out; the first one only for a while, so the line always moves."""
    return cpu_busy() and (plan["activeJobs"] > 0 or waited < QUEUE_PATIENCE)


def cpu_quota(cpus, max_jobs):
    configured = os.environ.get("GUARDEX_HEAVY_CPU_PERCENT")
    if configured is not None:
        if not configured.isdigit() or int(configured) < 1:
            raise ValueError("GUARDEX_HEAVY_CPU_PERCENT must be a positive integer")
        return int(configured)
    return max(100, cpus * 100 // max(1, max_jobs))


def memory_limit(name, default, minimum):
    value = os.environ.get(name)
    if value is None:
        return default
    if not re.fullmatch(r"[0-9]+", value) or int(value) < minimum:
        raise ValueError(f"{name} must be an integer byte count of at least {minimum}")
    return int(value)


def memory_limits(high, roomy=None):
    """(MemoryMax, MemorySwapMax). `roomy`: the answer of swap_roomy() to go by, else it is asked now."""
    # A job held back by a low MemoryHigh moves the rest to swap; give it room there while there is plenty.
    if roomy is None:
        roomy = swap_roomy(high)
    swap = max(GIB, high) if follow_enabled() and roomy else GIB
    return (
        memory_limit("GUARDEX_HEAVY_MEMORY_MAX_BYTES", high * 3 // 2, 1),
        memory_limit("GUARDEX_HEAVY_SWAP_MAX_BYTES", swap, 0),
    )


SOLO_START = GIB  # RAM above the reserve that is enough for a job that would run alone
FOLLOW_SECONDS = 2


def follow_enabled():
    return os.environ.get("GUARDEX_HEAVY_ADAPTIVE") != "0"


def swap_roomy(high):
    return counters("/proc/meminfo").get("SwapFree", 0) * 1024 >= 2 * high


def limit_movable(slice_group):
    """Whether a job's MemoryHigh can be changed later. Asked of the parent: the slice may not exist yet."""
    return os.access(slice_group.parent / "memory.high", os.W_OK)


def adaptive(high, roomy=None):
    """Only with room in swap: a job held below its need without it would stand still."""
    # Both: a configured ceiling says nothing about the swap that is really free.
    if roomy is None:
        roomy = swap_roomy(high)
    return follow_enabled() and roomy and memory_limits(high, roomy)[1] >= high


def spare_limit(plan, used, high):
    """MemoryHigh for one job: what it uses plus its share of the RAM above the reserve.

    Other programs take memory while a job runs. Without this the memory guard has to
    freeze or stop the job; with it the job slows down and speeds up again later.
    """
    spare = (plan["availableBytes"] - plan["reserveBytes"]) // max(1, plan["activeJobs"])
    return min(high, max(SOLO_START, used + spare))


def running_plan():
    return snapshot(sum(busy for _, busy in locked_slots(queue_dir())))


@contextlib.contextmanager
def follow_limit(group, high):
    """Keep a running job's MemoryHigh in step with free RAM, from outside its (throttled) scope."""
    import threading
    stop = threading.Event()

    def follow():
        while not stop.wait(FOLLOW_SECONDS):
            with contextlib.suppress(Exception):  # the last limit stays; the job must not notice
                used = working_bytes(group)
                if used is not None:
                    limit = spare_limit(running_plan(), used, high)
                    with open(group / "memory.high", "r+") as handle:
                        handle.write(str(limit))

    # Never joined: lowering a limit can block in the kernel while it reclaims memory.
    threading.Thread(target=follow, daemon=True).start()
    try:
        yield
    finally:
        stop.set()


def require_scope():
    return os.environ.get("GUARDEX_HEAVY_REQUIRE_SCOPE") == "1"


def in_heavy_scope():
    group = current_group()
    if group is None:
        return False
    manager = user_manager_group()
    return any(scope.name.endswith(".scope")
               and scope.parent.name in ("app-gxheavy.slice", "session-gxheavy.slice")
               and scope.parent.parent.parent == manager
               and number(scope / "memory.max") is not None
               and number(scope / "memory.swap.max") is not None
               for scope in (group, *group.parents))


def scope_unavailable():
    print("[gx] Heavy job not started: a hard-limited systemd user memory scope is required. "
          "Run gx mem-doctor.", file=sys.stderr)
    return 75


def snapshot(active):
    mem = counters("/proc/meminfo")
    host_total = mem.get("MemTotal", 0) * 1024
    host_available = mem.get("MemAvailable", 0) * 1024
    total, available = cgroup_headroom(host_total, host_available)
    try:
        directory = queue_dir()
    except OSError:
        directory = None
    return {
        "supported": True,
        "enabled": os.environ.get("GUARDEX_HEAVY_QUEUE") != "0",
        "scopeRequired": require_scope(),
        "hostTotalBytes": host_total,
        "hostAvailableBytes": host_available,
        "totalBytes": total,
        "availableBytes": available,
        "swapTotalBytes": mem.get("SwapTotal", 0) * 1024,
        "swapFreeBytes": mem.get("SwapFree", 0) * 1024,
        **policy(total, available, active),
        "learnedSignatures": len(load_peaks(directory)) if directory and learning_enabled() else 0,
    }


def queue_dir():
    uid = os.getuid()
    runtime = Path(f"/run/user/{uid}")
    if check_directory(runtime):
        return runtime / "gitguardex-heavy"
    # Use the account's home, not the caller's HOME. Prefer it over shared /tmp.
    try:
        home = Path(pwd.getpwuid(uid).pw_dir)
        if home.is_absolute():
            info = home.stat()
            if stat.S_ISDIR(info.st_mode) and info.st_uid == uid and not info.st_mode & 0o022:
                return home / ".cache" / "gitguardex-heavy"
    except (KeyError, OSError):
        pass
    # Unmapped UIDs still share a queue; creation rejects foreign-owned paths.
    return Path(f"/tmp/gitguardex-heavy-{uid}")


def check_directory(directory, create=False):
    if create:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        info = directory.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError(f"unsafe queue directory: {directory}")
    return True


def try_lock(path, create=False):
    flags = (os.O_RDWR | os.O_CREAT) if create else os.O_RDONLY
    try:
        fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    except FileNotFoundError:
        if not create:
            return None, False
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid():
            raise RuntimeError(f"unsafe queue lock: {path}")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd, False
    except BlockingIOError:
        os.close(fd)
        return None, True
    except BaseException:
        os.close(fd)
        raise


@contextlib.contextmanager
def inspect_slots(directory, create=False):
    with contextlib.ExitStack() as stack:
        slots = []
        for index in range(MAX_SLOTS):
            fd, busy = try_lock(directory / f"slot-{index}", create)
            if fd is not None:
                if create:
                    stack.callback(os.close, fd)
                else:
                    os.close(fd)
                    fd = None
            slots.append((fd, busy))
        yield slots


def note_slot(fd, **fields):
    """Describe the running job in its slot file. Optional: readers fall back to the default estimate."""
    with contextlib.suppress(OSError):
        os.ftruncate(fd, 0)
        os.pwrite(fd, json.dumps(fields).encode(), 0)


def note_scope(fd):
    """From inside the job's own scope: let the queue see how much it already uses."""
    if not in_heavy_scope():
        return
    with contextlib.suppress(OSError, ValueError, TypeError, KeyError):
        estimate = json.loads(os.pread(fd, 4096, 0))["estimate"]
        note_slot(fd, estimate=estimate, scope=str(current_group()))


def slot_need(directory, index, default_job):
    """Memory one running job may still claim: its estimate minus what it already uses.

    MemAvailable has already dropped by the used part, so counting the full
    estimate again would keep the queue shut while there is room. Without a
    readable scope the whole estimate stays reserved.
    """
    try:
        note = json.loads(read(directory / f"slot-{index}"))
        estimate = max(default_job, int(note["estimate"]))
        scope = Path(note["scope"])
    except (ValueError, TypeError, KeyError, OverflowError, RecursionError):
        return default_job
    if CGROUP not in scope.parents or ".." in scope.parts:
        return estimate
    return max(0, estimate - (working_bytes(scope) or 0))


def credit_running(plan, directory, slots):
    """Reserve only the memory running jobs have not taken yet."""
    default_job = plan.get("defaultJobBytes", plan["estimatedJobBytes"])
    need = sum(slot_need(directory, index, default_job) for index, (_, busy) in enumerate(slots) if busy)
    free = plan["availableBytes"] - plan["reserveBytes"] - need
    room = min(plan["maxJobs"] - plan["activeJobs"], free // max(1, plan["estimatedJobBytes"]))
    return {**plan, "activeNeedBytes": need, "admissibleJobs": max(0, room)}


def active_need(plan):
    default_job = plan.get("defaultJobBytes", plan["estimatedJobBytes"])
    return plan.get("activeNeedBytes", plan["activeJobs"] * default_job)


TICKET = re.compile(r"ticket-([0-9]{20})-[0-9]+")
QUEUE_PATIENCE = 60  # seconds a job waits before younger ones must let it go first
QUEUE_MAX_BLOCK = 600  # a first-in-line job that still cannot start stops holding the others back


def take_ticket(directory, arrival=None):
    """Join the line: a locked file named by arrival time. The kernel drops the lock if we die."""
    name = f"ticket-{arrival or time.monotonic_ns():020d}-{os.getpid()}"
    # Lock under a temporary name, so nobody sees the ticket unlocked and clears it as stale.
    temporary = directory / f".{name}"
    fd, _ = try_lock(temporary, create=True)
    note_reason(fd, {"reason": "new"})
    os.rename(temporary, directory / name)
    return fd, name


def note_reason(fd, state):
    """Keep in our ticket why we have not started, for `gx queue`: only we know our settings."""
    with contextlib.suppress(OSError):
        os.pwrite(fd, json.dumps(state).ljust(200).encode(), 0)  # one write, always the same length


def noted_reason(ticket):
    """What note_reason() kept, or None (an older gx)."""
    try:
        with os.fdopen(os.open(ticket, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)) as file:
            state = json.loads(file.read(1000))
    except (OSError, ValueError):
        return None
    reason = state.get("reason") if isinstance(state, dict) else None
    if reason not in ("new", "slot", "cpu", "memory"):
        return None
    sizes = {"new": (), "memory": ("estimatedBytes", "missingBytes")}.get(reason, ("estimatedBytes",))
    if not all(type(state.get(size)) is int and state[size] >= 0 for size in sizes):
        return None
    return {"reason": reason, **{size: state[size] for size in sizes}}


def drop_ticket(directory, ticket):
    fd, name = ticket
    with contextlib.suppress(OSError):
        (directory / name).unlink()
    os.close(fd)


WAIT_MEMORY = 600  # seconds a job that gave up may take to return without losing its place


def wait_note(directory, command, cwd=None):
    """Where the time this exact command has waited in this directory is kept between attempts."""
    job = json.dumps([cwd or os.getcwd(), *map(str, command)])
    return directory / f"wait-{hashlib.sha256(job.encode()).hexdigest()[:32]}"


def boot_id():
    return read("/proc/sys/kernel/random/boot_id").strip()


def load_wait(text):
    """A wait note as {arrival, waited, held, blocker, blocked}, or None when it is unusable."""
    try:
        note = json.loads(text)
        # Arrival times are monotonic, so they mean nothing after a reboot.
        if note["boot"] != boot_id():
            return None
        return {"arrival": int(note["arrival"]), "waited": max(0.0, float(note["waited"])),
                "held": max(0.0, float(note.get("held", 0))),  # absent in notes of older versions
                "blocker": note["blocker"], "blocked": max(0.0, float(note["blocked"]))}
    except (ValueError, TypeError, KeyError, OverflowError, RecursionError):
        return None


def earlier_wait(directory, note):
    """What earlier attempts of this job left behind, or None; notes nobody came back for are cleared."""
    for path in directory.glob("wait-*"):
        with contextlib.suppress(OSError):
            if not 0 <= time.time() - path.lstat().st_mtime < WAIT_MEMORY:
                path.unlink()
    try:
        with os.fdopen(os.open(note, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)) as file:
            fcntl.flock(file, fcntl.LOCK_SH)
            return load_wait(file.read())
    except (OSError, ValueError):
        return None


def remember_wait(note, earlier, attempt):
    """Add this attempt to the note and return the total wait in seconds.

    Overlapping attempts of the same job share the note, so never lose progress.
    """
    wait = dict(attempt)
    with contextlib.suppress(OSError, ValueError):
        fd = os.open(note, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        with os.fdopen(fd, "r+") as file:
            fcntl.flock(file, fcntl.LOCK_EX)
            saved = load_wait(file.read())
            # A note that is gone or younger means the job started meanwhile: that history is spent.
            if earlier and saved and saved["arrival"] <= earlier["arrival"]:
                wait["arrival"] = earlier["arrival"]
                wait["waited"] += earlier["waited"]
                wait["held"] += earlier["held"]
            if saved:
                wait["arrival"] = min(wait["arrival"], saved["arrival"])
                wait["waited"] = max(wait["waited"], saved["waited"])
                wait["held"] = max(wait["held"], saved["held"])
                if saved["blocker"] == wait["blocker"]:
                    wait["blocked"] = max(wait["blocked"], saved["blocked"])
            file.seek(0)
            file.truncate()
            file.write(json.dumps({**wait, "boot": boot_id()}))
    return wait["waited"]


QUEUE_MAX_HOLD = 1200  # seconds one job gives way to priority marks, over all its attempts


def load_holds(cwd=None):
    """This repository's priority marks: `git config guardex.heavyHold "<glob> <minutes>"`.

    A project's own lock can make a job wait after we gave it a slot, so the slot
    stays taken while nothing runs. With the project's marks known here, the job
    waits before it gets one. Linked worktrees share the setting.
    """
    try:
        result = subprocess.run(["git", "config", "--local", "--get-all", "guardex.heavyHold"],
                                cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return []
    holds = []
    for line in result.stdout.splitlines() if result.returncode == 0 else []:
        match = re.fullmatch(r"(/.+?)\s+([1-9][0-9]{0,3})", line.strip())
        if match:
            holds.append((match[1], int(match[2]) * 60))
        else:
            print(f"[gx] Ignoring guardex.heavyHold {line!r}: expected '<absolute glob> <minutes>'.", file=sys.stderr)
    return holds


REMOTE_BUSY = 75  # the launcher's answers: another check runs there; no result at all (server off, connection lost)
REMOTE_NO_RESULT = 96
REMOTE_PAUSE = {REMOTE_BUSY: 15, REMOTE_NO_RESULT: 300}  # seconds before any job of this machine asks again
CHECK_SCRIPT = re.compile(r"(?:test|tests|typecheck|type-check|lint|check-types)(?::[\w-]+)*")
BUILD_SCRIPT = re.compile(r"build(?::[\w-]+)*")
CHANGES_FILES = re.compile(r"watch|fix|update|write|e2e|(?:^|:)ui(?:$|:)")


def is_check(words, builds=False):
    """Whether one command only reads the code and reports: its exit status and output are the whole result.

    With `builds` a package's build script counts too: then only whether it builds matters, not its files.
    """
    program, *args = words
    if program == "node":
        return args[:1] == ["--test"] and not any(CHANGES_FILES.search(arg) for arg in args if arg.startswith("-"))
    if program in PACKAGE_MANAGERS:
        while args:
            if args[0].startswith("-"):
                value = ("=" not in args[0] and args[0] in VALUE_OPTIONS
                         and not (program in ("pnpm", "pnpx") and args[0] in PNPM_FLAGS))
                args = args[2 if value else 1:]
            elif args[0] in RUNNER_WORDS:
                args = args[1:]
            else:
                break
        if not args:
            return False
        program, *args = args
    if any(arg == "-u" or arg == "-w" or (arg.startswith("--") and (CHANGES_FILES.search(arg) or arg.startswith("--output")))
           for arg in args):
        return False
    if program == "tsc":
        return "--noEmit" in args
    if program == "vitest":
        return args[:1] == ["run"]
    if builds and BUILD_SCRIPT.fullmatch(program):
        return not CHANGES_FILES.search(program)
    return bool(CHECK_SCRIPT.fullmatch(program)) and not CHANGES_FILES.search(program)


def shell_text(command):
    if len(command) == 3 and os.path.basename(command[0]) in ("bash", "sh") and command[1] in ("-c", "-lc"):
        return command[2].strip()
    return shlex.join(command)


def remote_check(command, builds=False):
    """The command as shell text if another machine can run it on a copy of the repository, or None.

    Only plain checks inside the repository: no redirection, variables, substitution or outside paths,
    whose meaning or result would stay on the other machine.
    """
    text = shell_text(command)
    if re.search(r"[$`;|<>()~\\\n]", text) or "&" in text.replace("&&", ""):
        return None
    try:
        words = shlex.split(text)
    except ValueError:
        return None
    if any("&" in word and word != "&&" for word in words):  # `a&&b` is two commands for the shell, one word here
        return None
    if any(re.search(r"(?:^|=)/|(?:^|[/=])\.\.(?:/|$)", word) for word in words):
        return None
    steps = [[]]
    for word in words:
        if word == "&&":
            steps.append([])
        else:
            steps[-1].append(word)
    checks = [step for step in steps if step[:1] != ["cd"]]
    if not checks or not all(steps) or any(step[0] == "cd" and len(step) != 2 for step in steps):
        return None
    return text if all(is_check(step, builds) for step in checks) else None


def load_remote(command, builds=False):
    """(launcher, repository, shell text) when this job may run on the repository's check server, or None.

    `git config guardex.heavyRemote "<launcher> [args]"` names a program that runs one shell command on
    another machine, on a copy of the committed head, from the repository's top directory. Its exit status is
    the command's; 96 means no result. With GUARDEX_HEAVY_REMOTE_NOWAIT=1 it must not queue there, but
    leave with 75 when the server is taken.
    """
    if os.environ.get("GUARDEX_HEAVY_REMOTE") == "0":
        return None
    text = remote_check(command, builds)
    if not text:
        return None

    def git(*args):
        result = subprocess.run(["git", *args], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5)
        return result.stdout.strip() if result.returncode == 0 else ""

    try:
        launcher = shlex.split(git("config", "--local", "--get", "guardex.heavyRemote"))
        top, inside = (git("rev-parse", "--show-toplevel"), git("rev-parse", "--show-prefix")) if launcher else ("", "")
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None
    if not launcher or not top:
        return None
    program = os.path.join(top, launcher[0])  # an absolute launcher stays as it is
    if not os.access(program, os.X_OK):  # for example a branch from before the launcher existed
        return None
    return [program, *launcher[1:]], top, f"cd {shlex.quote(inside)} && {text}" if inside else text


def committed(top):
    """The server gets the committed head, so any other state of the files must be checked here."""
    try:
        result = subprocess.run(["git", "status", "--porcelain"], cwd=top, stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0 and not result.stdout.strip()


remote_told = []  # said once per run


def run_remote(directory, remote, before=lambda: None):
    """Run the job on the check server if it is free now; its exit status, or None when it has to wait here.

    One job of this machine at a time asks or runs there; the lock file also says when to ask again.
    """
    launcher, top, text = remote
    fd, _ = try_lock(directory / "remote", create=True)
    if fd is None:
        return None
    try:
        again = os.pread(fd, 32, 0).decode(errors="replace").strip()
        if again.isdecimal() and 0 < int(again) - time.time() <= max(REMOTE_PAUSE.values()):
            return None
        if not committed(top):
            if not remote_told:
                print("[gx] The check server is not used: it gets the committed head, and there are uncommitted or untracked files.",
                      file=sys.stderr)
                remote_told.append(True)
            return None
        before()
        print(f"[gx] No room on this machine: trying the check server ({os.path.basename(launcher[0])}, committed head)…",
              file=sys.stderr)
        environment = {**os.environ, "GUARDEX_HEAVY_REMOTE_NOWAIT": "1"}
        with subprocess.Popen([*launcher, text], cwd=top, env=environment, stdin=subprocess.DEVNULL) as child:
            try:
                status = child.wait()
            except BaseException:  # we are being stopped: let the launcher stop the check on the server too
                child.terminate()
                with contextlib.suppress(subprocess.TimeoutExpired):
                    child.wait(timeout=5)
                child.kill()
                raise
        if status not in REMOTE_PAUSE:
            print(f"[gx] Ran on the check server, not on this machine: exit {exit_status(status)}. "
                  "GUARDEX_HEAVY_REMOTE=0 keeps a job here.", file=sys.stderr)
            return exit_status(status)
        os.ftruncate(fd, 0)
        os.pwrite(fd, str(int(time.time()) + REMOTE_PAUSE[status]).encode(), 0)
        print(f"[gx] The check server {'is taken' if status == REMOTE_BUSY else 'gave no result'}; waiting here.",
              file=sys.stderr)
        return None
    finally:
        os.close(fd)


LOCAL_OFF = 78  # this machine does not run the job and a retry changes nothing (EX_CONFIG); 75 means "try again"
DEV_SERVER = re.compile(r"(?:^|[\s/])(?:(?:vite|next|astro)(?=\s|$)"
                        r"|(?:pnpm|npm|yarn|bun)\s(?:.*\s)?dev(?:[:.-][\w:.-]+)?(?:\s|$))")
BUILD_OR_TEST = re.compile(r"\b(?:build|tests?|vitest|jest|playwright|tsc|typecheck|type-check|gate)\b")


def is_dev_server(command):
    """A dev server is development itself, so it stays on this machine; not when a build or test comes with it."""
    text = re.sub(r"(?:^|(?<=[\s;&]))cd\s+[^\s;&|]+", "", shell_text(command))  # a folder's name says nothing
    return bool(DEV_SERVER.search(text)) and not BUILD_OR_TEST.search(text)


def github_land_check(command: list[str], seconds: int | None) -> int | None:
    """Observe GitHub CI only. Never hand a check string to a local shell."""
    if len(command) != 3 or command[:2] != ["bash", "-c"]:
        return None
    match = re.fullmatch(r"gh pr checks ([1-9][0-9]*) --watch(?: --interval ([1-9][0-9]{0,2}))?", command[2])
    if not match:
        return None
    number, interval = match.groups()
    deadline = None if seconds is None else time.monotonic() + seconds

    def remaining() -> float:
        if deadline is None:
            return float("inf")
        left = deadline - time.monotonic()
        if left <= 0:
            raise subprocess.TimeoutExpired(command, seconds)
        return left

    def output(*args: str) -> str:
        timeout = min(30, remaining())
        return subprocess.check_output(args, stdin=subprocess.DEVNULL, text=True, timeout=timeout).strip()

    # Read the rollup on the commit itself. PR numbers can move to another
    # head and back while a separate "gh pr checks --watch" is running.
    query = """query($owner:String!, $name:String!, $number:Int!) {
      repository(owner:$owner, name:$name) {
        pullRequest(number:$number) {
          state isCrossRepository headRefOid
          commits(last:1) { nodes { commit { oid statusCheckRollup {
            state contexts(first:1) {
              totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }
            }
          } } } }
        }
      }
    }"""
    try:
        origin = output("git", "config", "--get", "remote.origin.url")
        repo = re.fullmatch(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)"
                            r"([a-zA-Z0-9_-]+)/([a-zA-Z0-9_.-]+?)(?:\.git)?/?", origin)
        if not repo:
            return LOCAL_OFF
        revision = ("git", "rev-parse", "--verify", "HEAD")
        head = output(*revision)
        while True:
            response = json.loads(output("gh", "api", "graphql", "--hostname", "github.com", "-f", "query=" + query,
                                         "-f", "owner=" + repo[1], "-f", "name=" + repo[2], "-F", "number=" + number))
            pr = response["data"]["repository"]["pullRequest"]
            commit = pr["commits"]["nodes"][0]["commit"]
            if (response.get("errors") or pr["state"] != "OPEN" or pr["isCrossRepository"] is not False
                    or pr["headRefOid"] != head or commit["oid"] != head or output(*revision) != head):
                print("[gx] GitHub PR does not match the checked commit.", file=sys.stderr)
                return 1
            rollup = commit["statusCheckRollup"]
            if not rollup or not rollup["contexts"]["totalCount"]:
                print("[gx] No CI checks reported for this commit.", file=sys.stderr)
                return 1
            state = rollup["state"]
            print(f"[gx] GitHub CI #{number} {head[:12]}: {state}", file=sys.stderr)
            contexts = rollup["contexts"]
            counts = contexts["checkRunCountsByState"] + contexts["statusContextCountsByState"]
            active = {row["state"] for row in counts if row["count"] > 0}
            if state not in ("PENDING", "EXPECTED") and not active.intersection(
                    {"IN_PROGRESS", "QUEUED", "PENDING", "EXPECTED", "WAITING", "REQUESTED"}):
                return 0 if state == "SUCCESS" and active and active <= {"SUCCESS", "SKIPPED", "NEUTRAL"} else 1
            time.sleep(min(int(interval or 10), remaining()))
    except subprocess.TimeoutExpired:
        return 124
    except (OSError, ValueError, KeyError, TypeError, IndexError, subprocess.SubprocessError) as error:
        print(f"[gx] Could not verify GitHub CI: {error}", file=sys.stderr)
        return 1


def run_elsewhere(command, seconds=None):
    """GUARDEX_HEAVY_LOCAL=0: builds and tests run on the repository's check server, never on this machine."""
    def tell(text):
        print(f"[gx] {text}", file=sys.stderr)

    tell("Builds and tests are switched off on this machine (GUARDEX_HEAVY_LOCAL=0, set by its owner). "
         "They run on the check server only. Do not work around this.")
    remote = load_remote(command, builds=True)
    if not remote:
        tell("Not run: this repository has no check server (git config guardex.heavyRemote), or the command is more than a "
             "plain check. Put the prefix right before the check, without variables or paths outside the repository: "
             "`gx run-heavy -- pnpm test > test.log 2>&1`. Otherwise go on without it, let the CI of the pull request "
             "decide, and report it as not run, never as passed. Do not retry the same command.")
        return LOCAL_OFF
    launcher, top, text = remote
    if not committed(top):
        tell("Not run: the check server gets the committed head, and there are uncommitted or untracked files. "
             "Commit on your branch first, then run the same command again.")
        return LOCAL_OFF
    # The server keeps the line and decides by its own memory how many checks run at once: 0 lets the launcher wait there.
    # A launcher that cannot wait answers 75 at once; then it is asked again until our own time is up.
    environment = {**os.environ, "GUARDEX_HEAVY_REMOTE_NOWAIT": "0"}
    deadline = time.monotonic() + int(os.environ.get("GUARDEX_HEAVY_WAIT_SECONDS", "120"))
    leaving = (signal.SIGTERM, signal.SIGHUP)
    previous = {signum: signal.signal(signum, lambda number, _frame: sys.exit(128 + number)) for signum in leaving}
    try:
        while True:
            with subprocess.Popen([*launcher, text], cwd=top, env=environment, stdin=subprocess.DEVNULL) as child:
                try:
                    status = child.wait(timeout=seconds)
                except BaseException as error:  # stopped, or out of time: the launcher stops the check on the server too
                    child.terminate()
                    with contextlib.suppress(subprocess.TimeoutExpired):
                        child.wait(timeout=5)
                    child.kill()
                    if isinstance(error, subprocess.TimeoutExpired):
                        tell(f"Stopped after {seconds} s.")
                        return 124
                    raise
            if status not in REMOTE_PAUSE:
                tell(f"Ran on the check server: exit {exit_status(status)}.")
                return exit_status(status)
            left = deadline - time.monotonic()
            if status == REMOTE_NO_RESULT or left <= 0:
                break
            time.sleep(min(REMOTE_PAUSE[REMOTE_BUSY], left))
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)
    tell(f"Not run: the check server {'gave no result' if status == REMOTE_NO_RESULT else 'has no free place'}. "
         "Try again later, or go on and report it as not run, never as passed.")
    return 75


def ancestors(pid=None):
    """The pid (default: ours) and every parent's, so work inside a priority task never waits for that task."""
    pids, pid = set(), pid or os.getpid()
    while pid > 1 and pid not in pids:
        pids.add(pid)
        fields = read(f"/proc/{pid}/stat").rpartition(")")[2].split()
        pid = int(fields[1]) if len(fields) > 1 else 0
    return pids


def process_start(pid):
    """Wall-clock start of a live process in epoch seconds, or None."""
    fields = read(f"/proc/{pid}/stat").rpartition(")")[2].split()
    uptime = read("/proc/uptime").split()
    if len(fields) < 20 or not uptime:
        return None
    return time.time() - float(uptime[0]) + int(fields[19]) / os.sysconf("SC_CLK_TCK")


def active_hold(holds, own, small=False):
    """Path of a live priority mark (`<pid>:<start in epoch ms>`), or None.

    A mark that ends in `:shared` holds back only big jobs: `small` looks past it.
    """
    for pattern, max_age in holds:
        for name in sorted(glob.glob(pattern)):
            match = re.fullmatch(r"([0-9]{1,10}):([0-9]{1,16})(:shared)?", read(name).strip())
            if not match or int(match[1]) <= 1 or int(match[1]) in own or (small and match[3]):
                continue
            if not 0 <= time.time() - int(match[2]) / 1000 < max_age:
                continue
            started = process_start(int(match[1]))
            # A process younger than the mark got a recycled pid (2 s of clock tolerance).
            if started is not None and started <= int(match[2]) / 1000 + 2:
                return name
    return None


SMALL_JOB = 3 * GIB // 2  # learned peak of a job that may run beside a `:shared` priority task
SHARED_SPARE = GIB  # what must stay available for that task on top of the reserve


def fits_beside(directory, signature):
    """Whether a job known to be small also leaves room for a priority task that shares the machine."""
    learned = learned_job_bytes(directory, signature, 2 * SMALL_JOB)
    if learned is None or learned > SMALL_JOB:
        return False
    with inspect_slots(directory) as slots:
        plan = credit_running(snapshot(sum(busy for _, busy in slots)), directory, slots)
    plan["availableBytes"] -= SHARED_SPARE
    return refine(plan, directory, signature)["admissibleJobs"] > 0


def first_in_line(directory, own):
    """Name of an older live ticket that has run out of patience, or None if we may try."""
    now = time.monotonic_ns()
    for name in sorted(entry for entry in os.listdir(directory) if TICKET.fullmatch(entry)):
        if name >= own or now - int(TICKET.fullmatch(name)[1]) < QUEUE_PATIENCE * 10**9:
            return None
        try:
            fd, busy = try_lock(directory / name)
        except (OSError, RuntimeError):
            continue  # vanished while we looked, or not a ticket of ours
        if busy:
            return name
        if fd is not None:  # its owner is gone
            with contextlib.suppress(OSError):
                (directory / name).unlink()
            os.close(fd)
    return None


def start_need(plan, waited=0):
    """RAM above the reserve that must be free before this job may start."""
    job = plan["estimatedJobBytes"]
    if plan["activeJobs"]:
        return job
    # With nothing running, a big learned peak must not block the job where the default would
    # have let it in: no running job can finish to free memory, so it would only time out.
    job = min(job, plan.get("defaultJobBytes", job))
    # Alone and patient: start small, so the line always moves. follow_limit() keeps the job
    # inside the RAM that is really free.
    return min(job, SOLO_START) if waited >= QUEUE_PATIENCE and adaptive(plan["memoryHighBytes"]) else job


def missing_bytes(plan, waited=0):
    return max(0, plan["reserveBytes"] + active_need(plan) + start_need(plan, waited) - plan["availableBytes"])


def refine(plan, directory, signature, waited=0):
    """Re-estimate admission for one job from its learned peak and the seconds it has waited."""
    learned = learned_job_bytes(directory, signature, plan["memoryHighBytes"])
    if learned is not None:
        plan = {**plan, "estimatedJobBytes": learned}
    need = start_need(plan, waited)
    if learned is None and need == plan["estimatedJobBytes"]:
        return plan
    free = plan["availableBytes"] - plan["reserveBytes"] - active_need(plan)
    return {**plan, "admissibleJobs": max(0, min(plan["maxJobs"] - plan["activeJobs"], free // max(1, need)))}


def admit(directory, signature=None, waited=0, spare=0, seconds=0, ticket=None):
    """A free slot as (fd, MemoryHigh, whether the job only fits when it starts small), or None."""
    guard, _ = try_lock(directory / "admission", create=True)
    if guard is None:
        return None
    try:
        with inspect_slots(directory, create=True) as slots:
            plan = credit_running(snapshot(sum(busy for _, busy in slots)), directory, slots)
            plan["availableBytes"] -= spare
            full = refine(plan, directory, signature)
            plan = refine(plan, directory, signature, waited)
            busy = cpu_blocks(plan, seconds)
            if plan["admissibleJobs"] and not busy:
                # dup keeps the same kernel lock after the probe releases its fd.
                fd = next(fd for fd, _ in slots if fd is not None)
                note_slot(fd, estimate=plan["estimatedJobBytes"])
                return os.dup(fd), plan["memoryHighBytes"], not full["admissibleJobs"]
            if ticket is not None:
                note_reason(ticket, {"estimatedBytes": plan["estimatedJobBytes"], **waiting_reason(plan, None, waited, busy)})
    finally:
        os.close(guard)
    return None


def user_manager_group():
    uid = os.getuid()
    return CGROUP / f"user.slice/user-{uid}.slice/user@{uid}.service"


def worker_slice():
    if os.environ.get("GUARDEX_HEAVY_SCOPE") == "0" or not (CGROUP / "cgroup.controllers").is_file():
        return None
    # Only move out of ordinary user scopes. Stay under the same parent slice
    # and don't escape memory limits on the caller's scope itself.
    group = current_group()
    if group is None or not group.name.endswith(".scope"):
        return None
    parent = group.parent
    if parent.parent != user_manager_group() or parent.name not in ("app.slice", "session.slice"):
        return None
    if any(read(group / f"memory.{field}").strip() != "max" for field in ("max", "high")):
        return None
    if not shutil.which("systemd-run") or not shutil.which("systemctl"):
        return None
    try:
        ready = subprocess.run(
            ["systemctl", "--user", "show", "--property=Version", "--value"], stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2,
        ).returncode == 0
        return parent / parent.name.replace(".slice", "-gxheavy.slice") if ready else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def supervise(command, seconds, pass_fds, *, new_session):
    interrupted = False
    with subprocess.Popen(command, start_new_session=new_session, pass_fds=pass_fds) as child:
        def send(signum):
            with contextlib.suppress(ProcessLookupError):
                (os.killpg if new_session else os.kill)(child.pid, signum)

        def forward(signum, _frame):
            nonlocal interrupted
            interrupted = True
            send(signum)

        previous = {signum: signal.signal(signum, forward)
                    for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)}
        try:
            status = child.wait(timeout=seconds)
            return status, interrupted
        except subprocess.TimeoutExpired:
            send(signal.SIGKILL)
            print(f"[gx] Heavy job timed out after {seconds}s of execution.", file=sys.stderr)
            return 124, interrupted
        finally:
            for signum, handler in previous.items():
                signal.signal(signum, handler)


def exit_status(status):
    return status if status >= 0 else 128 - status


def node_heap_options(current, high):
    """NODE_OPTIONS for a scoped job, or None to leave it unchanged.

    Node sizes its default V8 heap from the cgroup's memory limit, so inside a
    scope with MemoryHigh=4 GiB a node process gets a ~2 GiB heap instead of the
    ~4 GiB it gets outside, and large `tsc` runs die with "JavaScript heap out of
    memory" (measured 2026-12-01: 4144 MB outside vs 2096 MB inside). MemoryHigh
    throttles rather than kills, so restore a heap ceiling equal to it unless
    the caller already chose one.
    """
    if re.search(r"--max[-_]old[-_]space[-_]size", current or ""):
        return None
    # No floor: in a small scope (e.g. MemoryHigh=512M under a 1 GiB parent) a
    # larger heap would only move the failure from V8 to the cgroup OOM killer.
    mb = max(64, int(high) // MIB)
    return f"{current or ''} --max-old-space-size={mb}".strip()


def scope_cpu_quota():
    try:
        return snapshot(0).get("cpuQuotaPercent")
    except (OSError, ValueError):
        return None


UNSAFE_START = object()  # run_scope(): the job only fits when it starts small, and that is no longer safe


def run_scope(command, seconds, scope, high, slot_fd, *, strict, small=False):
    # Scope setup and the command can fail with the same exit code. Only the
    # in-scope wrapper can attest that it has taken responsibility for the job.
    # Only the scoped child gets the heap ceiling; restore NODE_OPTIONS before an
    # unscoped fallback (execute() runs the command directly if systemd-run fails).
    previous_node_options = os.environ.get("NODE_OPTIONS")
    heap = node_heap_options(previous_node_options, high)
    if heap is not None:
        os.environ["NODE_OPTIONS"] = heap
    reader, writer = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        scope_args = ["systemd-run", "--user", "--scope", "--quiet", f"--slice={scope.name}",
                      "--description=GitGuardex heavy job"]
        quota = scope_cpu_quota()
        if quota:
            scope_args += ["-p", f"CPUQuota={quota}%"]
        payload = ["--", sys.executable, os.path.abspath(__file__), "scoped", str(writer),
                   "" if seconds is None else str(seconds), str(slot_fd), *command]
        # Older managers may reject OOMPolicy or the hard limits.
        attempts = [(True, ("-p", "OOMPolicy=kill")), (True, ())]
        if not strict:
            attempts.append((False, ()))
        for hard, properties in attempts:
            # Asked right before every start: never start low if nothing could raise the limit again or
            # swap ran out, and never give the full limit to a job let in because it can start small.
            roomy = swap_roomy(high)  # one answer for the limits and the start
            maximum, swap = memory_limits(high, roomy)
            if hard:
                properties = ("-p", f"MemoryMax={maximum}", "-p", f"MemorySwapMax={swap}", *properties)
            follow = limit_movable(scope) and adaptive(high, roomy)
            if small and not follow:
                return UNSAFE_START
            start = high
            if follow:
                start = min(high, SOLO_START)
                with contextlib.suppress(OSError, ValueError):
                    start = spare_limit(running_plan(), 0, high)
            # The memory guard finds the jobs by this name pattern.
            unit = f"run-gx{os.urandom(8).hex()}.scope"
            follower = follow_limit(scope / unit, high) if follow else contextlib.nullcontext()
            try:
                with follower:
                    status, interrupted = supervise(
                        [*scope_args, f"--unit={unit}", "-p", f"MemoryHigh={start}", *properties, *payload],
                        None, (slot_fd, writer), new_session=False,
                    )
            except (FileNotFoundError, PermissionError):
                return None
            if interrupted or status < 0:
                return exit_status(status)
            with contextlib.suppress(BlockingIOError):
                if os.read(reader, 1):
                    return exit_status(status)
            if status == 0:
                break
        return None
    finally:
        os.close(reader)
        os.close(writer)
        if heap is not None:
            if previous_node_options is None:
                os.environ.pop("NODE_OPTIONS", None)
            else:
                os.environ["NODE_OPTIONS"] = previous_node_options


def read_scope_peak():
    group = current_group()
    return number(group / "memory.peak") if group else None


def read_scope_working():
    """Memory the job itself needs: anon + kernel from memory.stat. memory.peak also counts
    reclaimable page cache, which tsc/vitest/bundlers fill up to memory.high, so it would
    overstate every IO-heavy job and starve admission."""
    group = current_group()
    used = working_bytes(group) if group else None
    # Pages a low MemoryHigh pushed out are still memory the job needs.
    return used and used + (number(group / "memory.swap.current") or 0)


def working_bytes(group):
    try:
        stats = counters(group / "memory.stat")
    except (OSError, ValueError):
        return None
    if "anon" not in stats:
        return None
    # shmem (tmpfs, /dev/shm) cannot be reclaimed without swap: it counts like anon.
    return stats["anon"] + stats.get("shmem", 0) + stats.get("kernel", 0)


class WorkingSetSampler:
    """Keeps the largest working-set sample of the current scope while a job runs."""

    def __init__(self, interval=0.5):
        import threading
        self.peak = 0
        self.samples = 0  # periodic samples taken while the job ran
        self.interval = interval
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def sample(self):
        with contextlib.suppress(Exception):
            value = read_scope_working()
            if value and value > self.peak:
                self.peak = value

    def _run(self):
        while not self._stop.wait(self.interval):
            self.samples += 1
            self.sample()

    def __enter__(self):
        self.sample()
        self._thread.start()
        return self

    def __exit__(self, *_exc):
        self._stop.set()
        self._thread.join(timeout=2)
        self.sample()
        return False


def release_slot(fd):
    """Free the slot when the command is done, even if it left a background process behind.

    Every process the job started inherited the lock, so a dev server that outlives
    its job kept the slot for hours. Unlocking acts on the shared open file.
    """
    if fd is not None:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)


def execute(command, seconds, scope=None, high=None, slot_fd=None, *, strict=False, measure=False, small=False):
    if scope:
        status = run_scope(command, seconds, scope, high, slot_fd, strict=strict, small=small)
        if status is not None:
            return status
    if strict:
        return scope_unavailable()
    # Only our own gxheavy scope: a shared session cgroup's peak would poison the table.
    # memory.stat (sampled below) exists on every cgroup-v2 kernel; memory.peak needs 5.19+.
    if measure and learning_enabled() and in_heavy_scope() and read_scope_working() is not None:
        # Inside our own scope: supervise instead of exec so the peak can be read at exit.
        pass_fds = () if slot_fd is None else (slot_fd,)
        with WorkingSetSampler() as sampler:
            status, _ = supervise(command, seconds, pass_fds, new_session=seconds is not None)
        release_slot(slot_fd)
        with contextlib.suppress(Exception):
            # Working set, not memory.peak: page cache is reclaimable and must not block admission.
            # Only complete runs: a failed, interrupted or guard-killed run stops early and
            # would teach an estimate far below the job's real working set.
            # Short runs are sampled too sparsely to trust (a spike between samples would teach
            # an estimate below the default); they gain nothing from learning anyway.
            if sampler.peak and status == 0 and sampler.samples >= LEARN_MIN_SAMPLES:
                record_peak(queue_dir(), job_key(command), sampler.peak)
        return exit_status(status)
    if seconds is not None:
        # Keep the slot locked if the supervisor dies while the child is running.
        pass_fds = () if slot_fd is None else (slot_fd,)
        status, _ = supervise(command, seconds, pass_fds, new_session=True)
        release_slot(slot_fd)
        return exit_status(status)
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    os.execvp(command[0], command)


def run(command, seconds=None, retried=False):
    strict = require_scope()
    if os.environ.get("GUARDEX_HEAVY_LOCAL") == "0" and (
        os.environ.get("GUARDEX_HEAVY_LAND_CHECK") == "1" or not is_dev_server(command)
    ):
        if os.environ.get("GUARDEX_HEAVY_LAND_CHECK") == "1":
            status = github_land_check(command, seconds)
            if status is not None:
                return status
        return run_elsewhere(command, seconds)
    if os.environ.get("GUARDEX_HEAVY_ACTIVE") == "1" and (not strict or in_heavy_scope()):
        return execute(command, seconds)
    if os.environ.get("GUARDEX_HEAVY_QUEUE") == "0":
        return scope_unavailable() if strict else execute(command, seconds)
    if strict and os.environ.get("GUARDEX_HEAVY_ACTIVE") == "1":
        return scope_unavailable()
    scope = worker_slice() if strict else None
    if strict and not scope:
        return scope_unavailable()
    directory = queue_dir()
    check_directory(directory, create=True)
    timeout = int(os.environ.get("GUARDEX_HEAVY_WAIT_SECONDS", "120"))
    if timeout < 0:
        raise ValueError("GUARDEX_HEAVY_WAIT_SECONDS must be a non-negative integer")
    skip_after = int(os.environ.get("GUARDEX_HEAVY_SKIP_AFTER_SECONDS", "600"))
    if skip_after < 0:
        raise ValueError("GUARDEX_HEAVY_SKIP_AFTER_SECONDS must be a non-negative integer")
    started = time.monotonic()
    deadline = started + timeout
    note = wait_note(directory, command)
    earlier = earlier_wait(directory, note)
    warned = False
    signature = job_key(command)
    # A stopped waiter must leave the line cleanly: the default action skips `finally`.
    leaving = (signal.SIGTERM, signal.SIGHUP)
    previous = {signum: signal.signal(signum, lambda number, _frame: sys.exit(128 + number)) for signum in leaving}
    hold_shown = None
    holds = load_holds()
    remote = None if seconds is not None else load_remote(command)
    own = ancestors() if holds else set()
    # A retry keeps its first arrival time, so giving up does not cost the place in line.
    joined = time.monotonic_ns()
    arrival = earlier["arrival"] if earlier else joined
    blocker, blocked = (earlier["blocker"], earlier["blocked"]) if earlier else (None, 0.0)
    behind_since = None
    waited = None
    # How long this attempt gave way to priority marks. Earlier attempts count too: otherwise retries never reach the limit.
    held_since, held_for, held_before = None, 0.0, earlier["held"] if earlier else 0.0

    def save_wait():
        held = held_for + (time.monotonic() - held_since if held_since is not None else 0)
        return remember_wait(note, earlier, {"arrival": joined, "waited": time.monotonic() - started, "held": held,
                                             "blocker": blocker, "blocked": blocked})

    admission = None
    ticket = None
    try:
        while True:
            now = time.monotonic()
            if held_since is not None:
                held_for += now - held_since
            with contextlib.suppress(OSError):
                os.utime(note)  # a job that is waiting again has not been given up
            # Starting small is only safe in a scope whose limit can follow free RAM. That can change
            # during a long wait, so every attempt asks again.
            solo = scope is not None and limit_movable(scope)
            hold = active_hold(holds, own) if held_before + held_for < QUEUE_MAX_HOLD else None
            spare = 0
            if hold and not active_hold(holds, own, small=True) and fits_beside(directory, signature):
                hold, spare = None, SHARED_SPARE
            held_since = now if hold else None
            if hold:
                # Step out of line so other repositories can use the slot; our arrival time is kept.
                if ticket:
                    # Clear it first: a signal in between must not make `finally` drop it twice.
                    leaving_ticket, ticket = ticket, None
                    drop_ticket(directory, leaving_ticket)
                if hold != hold_shown:
                    left = -int(-(QUEUE_MAX_HOLD - held_before - held_for) // 60)
                    print(f"[gx] Waiting for a priority task to finish ({os.path.basename(hold)}), "
                          f"at most {left} min more…", file=sys.stderr)
                    hold_shown = hold
                admission = None
                behind_since = None
            else:
                ticket = ticket or take_ticket(directory, arrival)
                ahead = first_in_line(directory, ticket[1])
                # Without the pid: a blocker that retries is still the same blocker, also after a gap.
                ahead = ahead and ahead.rpartition("-")[0]
                if ahead and ahead != blocker:
                    blocker, blocked = ahead, 0.0
                elif ahead and behind_since is not None:
                    blocked += now - behind_since
                behind_since = now if ahead else None
                patient = ahead is not None and blocked < QUEUE_MAX_BLOCK
                # Not small beside a priority task: there the whole job has to fit.
                seconds_in_line = (time.monotonic_ns() - arrival) / 10**9
                in_line = seconds_in_line if solo and not spare else 0
                admission = None if patient else admit(directory, signature, in_line, spare,
                                                             seconds_in_line, ticket[0])
            if admission is not None:
                break
            if remote:
                def leave_line():
                    nonlocal ticket
                    if ticket:
                        leaving_ticket, ticket = ticket, None
                        drop_ticket(directory, leaving_ticket)

                status = run_remote(directory, remote, leave_line)
                if status is not None:
                    waited = 0
                    with contextlib.suppress(OSError):
                        note.unlink()
                    return status
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                if hold:
                    print(f"[gx] Heavy job not started before timeout (priority task {os.path.basename(hold)}).",
                          file=sys.stderr)
                else:
                    seconds_in_line = (time.monotonic_ns() - arrival) / 10**9
                    report_timeout(directory, signature, seconds_in_line if solo and not spare else 0, spare, seconds_in_line)
                waited = save_wait()
                report_wait(waited, skip_after)
                return 75
            if not warned and not hold:
                print("[gx] Waiting for a heavy-job slot and available RAM…", file=sys.stderr)
                warned = True
            time.sleep(min(1, remaining))
    finally:
        if ticket:
            drop_ticket(directory, ticket)
        if admission is None and waited is None:
            # A stopped waiter, for example by an agent's own command timeout, keeps its place too.
            save_wait()
        for signum, handler in previous.items():
            signal.signal(signum, handler)
    fd, high, small = admission
    with contextlib.suppress(OSError):
        note.unlink()
    os.set_inheritable(fd, True)
    os.environ["GUARDEX_HEAVY_ACTIVE"] = "1"
    status = execute(command, seconds, scope or worker_slice(), high, fd, strict=strict, small=small)
    if status is UNSAFE_START:
        os.environ.pop("GUARDEX_HEAVY_ACTIVE")
        os.close(fd)
        print("[gx] Heavy job not started: it only fits when it starts with little memory, and while it was being "
              "set up that stopped being safe (no free swap, or a fixed memory limit).", file=sys.stderr)
        # The note is gone, so this counts from when this attempt joined. Older waiting time is spent:
        # another attempt of the same job may have started on it meanwhile.
        report_wait(save_wait(), skip_after)
        return 75
    if remote and not retried and status in (128 + signal.SIGTERM, 128 + signal.SIGKILL):
        # Stopped from outside, usually by the memory guard: that says nothing about the code. A plain check is
        # safe to repeat, and the line sends it to the check server if that is free.
        os.environ.pop("GUARDEX_HEAVY_ACTIVE")
        release_slot(fd)
        with contextlib.suppress(OSError):
            os.close(fd)
        print("[gx] The check was stopped before it finished (usually: out of memory). Starting it once more…", file=sys.stderr)
        return run(command, seconds, retried=True)
    return status


def report_timeout(directory, signature, waited=0, spare=0, seconds=0):
    with inspect_slots(directory) as slots:
        plan = credit_running(snapshot(sum(busy for _, busy in slots)), directory, slots)
        plan["availableBytes"] -= spare
        plan = refine(plan, directory, signature, waited)
    needed = missing_bytes(plan, waited)
    detail = f"{plan['activeJobs']}/{plan['maxJobs']} slots occupied"
    if needed:
        detail += f"; needs {needed / GIB:.1f} GiB more available RAM"
    if cpu_blocks(plan, seconds):
        detail += "; the processor is also overloaded" if needed else "; the processor is overloaded"
    print(f"[gx] Heavy job not started before timeout ({detail}). Run gx mem-doctor.", file=sys.stderr)


def report_wait(waited, skip_after):
    minutes = f"{waited / 60:.0f} min" if waited >= 60 else f"{waited:.0f} s"
    if skip_after and waited >= skip_after:
        print(f"[gx] SKIP ALLOWED: this job has waited {minutes} in total. You may continue without it. "
              "Report it as not run, never as passed. Do not skip it before a release or deploy.", file=sys.stderr)
    else:
        print(f"[gx] Waited {minutes} in total. The same command keeps its place in line if you run it again "
              f"within {WAIT_MEMORY // 60} minutes.", file=sys.stderr)


def diagnose():
    directory = queue_dir()
    with inspect_slots(directory) if check_directory(directory) else contextlib.nullcontext([]) as slots:
        report = credit_running(snapshot(sum(busy for _, busy in slots)), directory, slots)
    pressure = read("/proc/pressure/memory")
    group = worker_slice()
    report.update(
        pressureAvg10={line.split()[0]: float(line.split()[1].split("=")[1])
                       for line in pressure.splitlines()},
        scopeAvailable=group is not None,
        scopeSlice=group.name if group else None,
        scopeMemoryCurrentBytes=number(group / "memory.current") if group else None,
        scopeMemoryPeakBytes=number(group / "memory.peak") if group else None,
        scopeMemoryEvents=counters(group / "memory.events") if group else {},
    )
    print(json.dumps(report))


def heavy_process(pid):
    """What a live `run.py` process works on as {pid, directory, command, kind}, or None."""
    try:
        args = Path(f"/proc/{pid}/cmdline").read_bytes().decode(errors="replace").split("\0")[:-1]
        if len(args) < 4 or not args[1].endswith("/heavy/run.py"):
            return None
        directory = os.readlink(f"/proc/{pid}/cwd")
    except OSError:
        return None
    if args[2] == "scoped":
        kind, command = "job", args[6:]
    elif "--" in args[2:5]:
        kind, command = "waiter", args[args.index("--", 2) + 1:]
    else:
        return None
    return {"pid": pid, "directory": directory, "command": command, "kind": kind}


def running_job(directory, index):
    """The job in a busy slot; command and directory stay None when it has no readable scope."""
    job = {"slot": index, "pid": None, "directory": None, "command": None, "seconds": None, "usedBytes": None}
    try:
        scope = Path(json.loads(read(directory / f"slot-{index}"))["scope"])
    except (ValueError, TypeError, KeyError, RecursionError):
        return job
    if CGROUP not in scope.parents or ".." in scope.parts:
        return job
    job["usedBytes"] = working_bytes(scope)
    for pid in read(scope / "cgroup.procs").split():
        found = heavy_process(int(pid))
        if found and found["kind"] == "job":
            started = process_start(found["pid"])
            job.update(pid=found["pid"], directory=found["directory"], command=found["command"],
                       seconds=started and max(0, round(time.time() - started)))
            break
    return job


def lock_holders(directory, table):
    """{file name: pid} of the queue's admission and slot locks in a /proc/locks table."""
    held = {}
    for line in table.splitlines():
        fields = line.split()
        if len(fields) > 5 and fields[1] == "FLOCK":  # a blocked waiter has "->" there
            held[fields[5]] = fields[4]
    holders = {}
    for name in ("admission", *(f"slot-{index}" for index in range(MAX_SLOTS))):
        with contextlib.suppress(OSError):
            info = (directory / name).lstat()
            key = f"{os.major(info.st_dev):02x}:{os.minor(info.st_dev):02x}:{info.st_ino}"
            if key in held:
                holders[name] = held[key]
    return holders


def locked_slots(directory, pause=0.05):
    """(None, busy) per slot, read from /proc/locks: probing with a lock could turn a starting job away.

    A waiter that looks for room locks every free slot for a moment. It holds the
    admission lock meanwhile, and its slot locks are gone in the next sample; a job's stay.
    """
    samples = []
    try:
        for _ in range(2):
            if samples:
                time.sleep(pause)
            holders = lock_holders(directory, Path("/proc/locks").read_text())
            prober = holders.pop("admission", None)
            samples.append({name: pid for name, pid in holders.items() if pid != prober})
    except OSError:
        with inspect_slots(directory) as slots:
            return [(None, busy) for _, busy in slots]
    first, second = samples
    names = [f"slot-{index}" for index in range(MAX_SLOTS)]
    return [(None, name in first and first[name] == second.get(name)) for name in names]


def blocked_by(directory, job, blocker, now):
    """Seconds this job has let `blocker` (its arrival time) go first, over all its attempts."""
    started = process_start(job["pid"])
    attempt = max(0.0, time.time() - started) if started else 0.0
    patient = max(0.0, (now - blocker) / 10**9 - QUEUE_PATIENCE)
    note = load_wait(read(wait_note(directory, job["command"], job["directory"])))
    earlier = note["blocked"] if note and note["blocker"] == f"ticket-{blocker:020d}" else 0.0
    return earlier + min(attempt, patient)


def waiting_reason(plan, ahead, waited=0, busy=False):
    """Why one waiting job has not started: {reason, position | bytes}."""
    if ahead:
        return {"reason": "turn", "behind": ahead}
    if plan["activeJobs"] >= plan["maxJobs"]:
        return {"reason": "slot"}
    if plan["admissibleJobs"]:
        return {"reason": "cpu" if busy else "starting"}
    return {"reason": "memory", "missingBytes": missing_bytes(plan, waited)}


def queue():
    """The whole line, read-only: what runs, what waits and for what."""
    directory = queue_dir()
    waiting, held = [], []
    solo = require_scope() and limit_movable(user_manager_group() / "app.slice" / "app-gxheavy.slice")
    present = check_directory(directory)
    slots = locked_slots(directory) if present else []
    plan = credit_running(snapshot(sum(busy for _, busy in slots)), directory, slots)
    running = [running_job(directory, index) for index, (_, busy) in enumerate(slots) if busy]
    now = time.monotonic_ns()
    oldest = None  # (position, arrival) of the first job that the younger ones must let go first
    for name in sorted(entry for entry in os.listdir(directory) if TICKET.fullmatch(entry)) if present else []:
        # A ticket outlives a killed owner, so ask /proc instead of locking files a waiter may be checking.
        job = heavy_process(int(name.rpartition("-")[2]))
        if not job or job["kind"] != "waiter":
            continue
        arrival = int(TICKET.fullmatch(name)[1])
        seconds = max(0, (now - arrival) // 10**9)
        ahead = oldest and blocked_by(directory, job, oldest[1], now) < QUEUE_MAX_BLOCK and oldest[0]
        state = noted_reason(directory / name)
        # What the job did not note is estimated with our own settings.
        patience = seconds if solo else 0
        own_plan = refine(plan, directory, job_key(job["command"], job["directory"]), patience)
        if state is None or ahead:
            # Of an overruled note only the estimate still holds, not its missing RAM.
            estimate = (state or {}).get("estimatedBytes", own_plan["estimatedJobBytes"])
            state = {"estimatedBytes": estimate, **waiting_reason(own_plan, ahead, patience)}
        state = {"estimatedBytes": own_plan["estimatedJobBytes"], **state}
        waiting.append({"position": len(waiting) + 1, "pid": job["pid"], "directory": job["directory"],
                        "command": job["command"], "seconds": seconds, **state})
        if oldest is None and seconds >= QUEUE_PATIENCE:
            oldest = len(waiting), arrival
    # A job that gives way to its project's priority task has stepped out of line and has no ticket.
    in_line = {job["pid"] for job in waiting}
    holds = {}  # one git call per repository: many jobs usually wait for the same task
    for entry in os.listdir("/proc"):
        if not entry.isdigit() or int(entry) in in_line:
            continue
        job = heavy_process(int(entry))
        # A waiter that got its slot has the job as its child.
        if job and job["kind"] == "waiter" and not read(f"/proc/{entry}/task/{entry}/children").split():
            started = process_start(job["pid"])
            repo = repo_key(job["directory"])
            if repo not in holds:
                holds[repo] = load_holds(job["directory"]) if repo else []
            mark = active_hold(holds[repo], ancestors(job["pid"])) if holds[repo] else None
            if not mark:
                continue  # between two steps, not held
            held.append({"pid": job["pid"], "directory": job["directory"], "command": job["command"],
                         "seconds": started and max(0, round(time.time() - started)),
                         "reason": "priority", "mark": mark})
    print(json.dumps({**plan, "running": running, "waiting": waiting, "held": held}))


def main(args):
    if args == ["diagnose"]:
        diagnose()
    elif args == ["queue"]:
        queue()
    elif args == ["profile"]:
        print(json.dumps(snapshot(0)))
    elif len(args) >= 4 and args[0] == "--run-timeout" and args[2] == "--":
        return run(args[3:], int(args[1]))
    elif len(args) >= 5 and args[0] == "scoped":
        ready, seconds, slot_fd = args[1:4]
        os.write(int(ready), b"1")
        os.close(int(ready))
        if require_scope() and not in_heavy_scope():
            return scope_unavailable()
        note_scope(int(slot_fd))
        return execute(args[4:], int(seconds) if seconds else None, slot_fd=int(slot_fd), measure=True)
    elif len(args) >= 2 and args[0] == "--":
        return run(args[1:])
    else:
        raise ValueError("expected diagnose, queue, profile or -- <command>")
    return 0


SETTING = re.compile(r"(?:GUARDEX_HEAVY|GX_BUILD_GUARD)_[A-Z_]+")


def load_host_settings():
    """Defaults for this machine from ~/.config/gitguardex/heavy.env (NAME=value lines).

    Every job in the line has to follow the same rules, whichever gx started it: one with a larger
    reserve cannot start, and holds back the jobs behind it that could. The environment goes first.
    """
    config = os.environ.get("XDG_CONFIG_HOME", "")
    if not os.path.isabs(config):  # a relative path would let the repository we are in set the rules
        home = os.environ.get("HOME", "")
        if not os.path.isabs(home):
            try:
                home = pwd.getpwuid(os.getuid()).pw_dir
            except KeyError:
                return
        if not os.path.isabs(home):
            return
        config = os.path.join(home, ".config")
    path = os.path.join(config, "gitguardex", "heavy.env")
    try:
        settings = Path(path).read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return
    except (OSError, UnicodeError):
        os.environ["GUARDEX_HEAVY_LOCAL"] = "0"
        print("[gx] Cannot read heavy.env; local execution disabled.", file=sys.stderr)
        return
    for number, line in enumerate(settings.splitlines(), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        name, found, value = line.partition("=")
        # GUARDEX_HEAVY_ACTIVE marks a running job: that is no setting.
        if found and "\0" not in value and SETTING.fullmatch(name) and name != "GUARDEX_HEAVY_ACTIVE":
            # A nested launcher may inherit a local opt-in. The machine's veto still wins.
            if name == "GUARDEX_HEAVY_LOCAL" and value == "0":
                os.environ[name] = value
            else:
                os.environ.setdefault(name, value)
        else:  # without the text: it may be a secret that does not belong here
            print(f"[gx] Ignoring line {number} of {path}: expected GUARDEX_HEAVY_…=value.", file=sys.stderr)


if __name__ == "__main__":
    try:
        load_host_settings()
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(130)
    except FileNotFoundError as error:
        print(f"[gx] {error}", file=sys.stderr)
        sys.exit(127)
    except PermissionError as error:
        print(f"[gx] {error}", file=sys.stderr)
        sys.exit(126)
    except (OSError, RuntimeError, ValueError) as error:
        print(f"[gx] {error}", file=sys.stderr)
        sys.exit(1)
