const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

process.env.XDG_CONFIG_HOME = '/nonexistent';
process.env.GUARDEX_HEAVY_CPU_PRESSURE = '0';

const runner = path.join(__dirname, '../package/gitguardex/src/heavy/run.py');
const linux = process.platform === 'linux' && spawnSync('python3', ['--version']).status === 0;

function python(t, body) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'gx-remote-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const prelude = `
import json, os, runpy, signal, subprocess, sys, time
from pathlib import Path
ns = runpy.run_path(sys.argv[1])
impl = ns["run"].__globals__
root = Path(sys.argv[2])
gib = impl["GIB"]
for name in ("GUARDEX_HEAVY_ACTIVE", "GUARDEX_HEAVY_REQUIRE_SCOPE", "GUARDEX_HEAVY_REMOTE", "GUARDEX_HEAVY_LOCAL"):
    os.environ.pop(name, None)
os.environ.update(GUARDEX_HEAVY_QUEUE="1", GUARDEX_HEAVY_WAIT_SECONDS="0")
impl["queue_dir"] = lambda: root / "slots"
impl["worker_slice"] = lambda: None
room = 0
impl["snapshot"] = lambda active: {"availableBytes": 8 * gib if room else gib, "reserveBytes": gib, "maxJobs": 2,
    "activeJobs": active, "estimatedJobBytes": gib, "defaultJobBytes": gib, "memoryHighBytes": gib, "admissibleJobs": room}
local = []
impl["execute"] = lambda command, seconds, scope, high, fd, **k: local.append(command) or 0
repo = root / "repo"
(repo / "web").mkdir(parents=True)
os.chdir(repo)
git = lambda *args: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", *args], check=True)
git("init", "-q")
launcher = repo / "remote.sh"
launcher.write_text(f'''#!/bin/sh
echo "$PWD|$GUARDEX_HEAVY_REMOTE_NOWAIT|$1|$2" >> {root}/calls
exec sh {root}/answer
''')
launcher.chmod(0o755)
(repo / "web/file").write_text("x")
git("add", "-A")
git("commit", "-qm", "x")
git("config", "guardex.heavyRemote", "remote.sh --db")
def answer(script):
    (root / "answer").write_text(script)
def calls():
    path = root / "calls"
    lines = path.read_text().splitlines() if path.exists() else []
    path.unlink(missing_ok=True)
    return lines
def ask_again():
    (root / "slots/remote").unlink(missing_ok=True)
check = ["pnpm", "test"]
`;
  const result = spawnSync('python3', ['-c', prelude + body, runner, cwd], {
    encoding: 'utf8',
    timeout: 30000
  });
  assert.equal(result.status, 0, result.stderr);
}

test('only plain checks of the repository may leave this machine', { skip: !linux }, (t) => {
  python(
    t,
    `
def sent(text):
    return ns["remote_check"](["bash", "-c", text])
for text in ("pnpm test", "cd web && pnpm exec vitest run src/a.test.ts", "pnpm -r typecheck", "pnpm --filter api run lint",
             "npx tsc --noEmit -p .", "npm run test:unit && npm run lint", "node --test test/a.test.js"):
    assert sent(text) == text, text
assert ns["remote_check"](["pnpm", "exec", "vitest", "run", "-t", "two words"]) == "pnpm exec vitest run -t 'two words'"
for text in ("pnpm build", "pnpm exec tsc", "vitest", "pnpm test > log", "pnpm test; rm x", "pnpm test | tail", "pnpm test &",
             "A=1 pnpm test", "pnpm test $FILE", "cd /tmp && pnpm test", "cd ../other && pnpm test", "cd web", "cd && pnpm test", "pnpm test --prefix&&env",
             "pnpm lint --fix", "pnpm lint:fix", "pnpm exec vitest run -u", "pnpm test:watch", "pnpm test --config=/etc/x",
             "pnpm exec vitest run --outputFile=x", "pnpm test && vercel deploy", "pnpm test\\nrm x", "&& pnpm test", "pnpm test 'open"):
    assert sent(text) is None, text
assert ns["remote_check"](["python3", "x.py"]) is None
`
  );
});

test(
  'a job without room here runs on the free check server and keeps its exit status',
  { skip: !linux },
  (t) => {
    python(
      t,
      `
answer("exit 3")
os.chdir(repo / "web")
assert ns["run"](check) == 3
assert calls() == [f"{repo}|1|--db|cd web/ && pnpm test"]
assert not [n for n in os.listdir(root / "slots") if "ticket" in n or n.startswith("wait")], "nothing stays in line"
os.chdir(repo)

(repo / "new").write_text("x")
assert ns["run"](check) == 75 and not calls(), "an uncommitted file is only here"
(repo / "new").unlink()
assert ns["run"](["pnpm", "build"]) == 75 and not calls(), "a build has results the server would keep"
os.environ["GUARDEX_HEAVY_REMOTE"] = "0"
assert ns["run"](check) == 75 and not calls()
del os.environ["GUARDEX_HEAVY_REMOTE"]
room = 1
assert ns["run"](check) == 0 and local == [check] and not calls(), "with room here it stays here"
`
    );
  }
);

test(
  'a taken or unreachable server leaves the job in the local line and is not asked again at once',
  { skip: !linux },
  (t) => {
    python(
      t,
      `
for status, pause in ((75, 15), (96, 300)):
    ask_again()
    answer(f"exit {status}")
    assert ns["run"](check) == 75
    assert len(calls()) == 1
    assert pause - 5 < int((root / "slots/remote").read_text()) - time.time() <= pause
    assert ns["run"](check) == 75
    assert not calls(), "asked only once"
(root / "slots/remote").write_text(str(int(time.time()) - 1))
fd, _ = ns["try_lock"](root / "slots/remote")
assert ns["run"](check) == 75 and not calls(), "one job of this machine at a time"
os.close(fd)
answer("exit 0")
assert ns["run"](check) == 0 and len(calls()) == 1
`
    );
  }
);

test(
  'stopping the waiter stops the launcher, so the check ends on the server too',
  { skip: !linux },
  (t) => {
    python(
      t,
      `
answer(f"trap 'echo stopped > {root}/stopped; exit 143' TERM; echo > {root}/started; while :; do sleep 0.05; done")
pid = os.fork()
if pid == 0:
    ns["run"](check)
    os._exit(1)
deadline = time.monotonic() + 10
while not (root / "started").exists() and time.monotonic() < deadline:
    time.sleep(0.02)
os.kill(pid, signal.SIGTERM)
os.waitpid(pid, 0)
assert (root / "stopped").exists()
`
    );
  }
);

test(
  'a check stopped by the memory guard starts once more, elsewhere if there is no room',
  { skip: !linux },
  (t) => {
    python(
      t,
      `
room = 1
def killed(command, seconds, scope, high, fd, **k):
    global room
    local.append(command)
    room = 0
    return 143
impl["execute"] = killed
answer("exit 0")
assert ns["run"](check) == 0
assert len(local) == 1 and len(calls()) == 1
impl["execute"] = lambda command, *a, **k: local.append(command) or 137
room, local[:] = 1, []
assert ns["run"](check) == 137 and len(local) == 2, "only once more"
room, local[:] = 1, []
assert ns["run"](["pnpm", "run", "deploy"]) == 137 and len(local) == 1, "never a command with effects"
`
    );
  }
);

test('remote-only land observes CI for this PR head without executing shell input', { skip: !linux }, (t) => {
  python(
    t,
    `
from unittest.mock import patch
from types import SimpleNamespace
os.environ.update(GUARDEX_HEAVY_LOCAL="0", GUARDEX_HEAVY_LAND_CHECK="1")
git("remote", "add", "origin", "git@github.com:acme/shop.git")
head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
command = ["bash", "-c", "gh pr checks 85 --watch --interval 45"]
check_output = subprocess.check_output
seen = []
def view(args, **kwargs):
    assert 0 < kwargs["timeout"] <= 30
    if args[0] == "git":
        return check_output(args, **kwargs)
    assert args[:5] == ("gh", "api", "graphql", "--hostname", "github.com")
    assert args[-6:] == ("-f", "owner=acme", "-f", "name=shop", "-F", "number=85")
    seen.append(kwargs["timeout"])
    return json.dumps({"data": {"repository": {"pullRequest": pr}}})
counts = [{"state": "SUCCESS", "count": 1}]
rollup = {"state": "SUCCESS", "contexts": {"totalCount": 1, "checkRunCountsByState": counts, "statusContextCountsByState": []}}
commit = {"oid": head, "statusCheckRollup": rollup}
pr = {"state": "OPEN", "headRefOid": head, "isCrossRepository": False, "commits": {"nodes": [{"commit": commit}]}}
# subprocess itself may call time.sleep while waiting for git. Fake only the watcher's clock.
clock = SimpleNamespace(monotonic=time.monotonic, sleep=time.sleep)
with patch.object(subprocess, "check_output", view), patch.dict(impl, time=clock):
    assert ns["run"](command) == 0
    assert seen[-1] == 30
    assert ns["run"](command, 120) == 0
    assert seen[-1] == 30
    for conclusion in ("SKIPPED", "NEUTRAL"):
        with patch.dict(counts[0], state=conclusion):
            assert ns["run"](command) == 0
    with patch.dict(counts[0], state="FAILURE"):
        assert ns["run"](command) == 1
    assert ns["run"](["bash", "-c", "gh pr checks 85 --watch"]) == 0
    with patch.dict(rollup, state="FAILURE"):
        assert ns["run"](command) == 1
    def finish(_):
        counts[0]["state"] = "SUCCESS"
        rollup["state"] = "SUCCESS"
    counts[0]["state"] = "IN_PROGRESS"
    with patch.dict(rollup, state="FAILURE"), patch.object(clock, "sleep", finish):
        assert ns["run"](command) == 0
    legacy = {"state": "PENDING", "count": 1}
    with patch.dict(rollup["contexts"], totalCount=2, statusContextCountsByState=[legacy]):
        with patch.object(clock, "sleep", lambda _: legacy.update(state="SUCCESS")):
            assert ns["run"](command) == 0 and legacy["state"] == "SUCCESS"
        legacy["state"] = "FAILURE"
        assert ns["run"](command) == 1
        # GitHub includes buckets for states that have no matching job.
        legacy["count"] = 0
        counts.append({"state": "IN_PROGRESS", "count": 0})
        with patch.object(clock, "sleep", side_effect=AssertionError("empty buckets must not block")):
            assert ns["run"](command) == 0
    def move_pr(delay):
        finish(delay)
        commit["oid"] = "other"
    with patch.dict(commit), patch.dict(rollup, state="PENDING"), patch.object(clock, "sleep", move_pr):
        assert ns["run"](command) == 1
    def move_checkout(delay):
        finish(delay)
        git("commit", "--allow-empty", "-qm", "move")
    with patch.dict(rollup, state="PENDING"), patch.object(clock, "sleep", move_checkout):
        assert ns["run"](command) == 1
    head = pr["headRefOid"] = commit["oid"] = check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    with patch.dict(rollup, state="PENDING"), patch.object(clock, "monotonic", side_effect=[0, 1, 2, 3, 4, 5, 10]), patch.object(clock, "sleep") as sleep:
        assert ns["run"](command, 10) == 124
        assert seen[-1] == 7
        sleep.assert_called_once_with(5)
    for target, change in [(commit, {"oid": "other"}), (commit, {"statusCheckRollup": None}),
                           (pr, {"state": "CLOSED"}), (pr, {"isCrossRepository": True}),
                           (pr, {"headRefOid": "other"}), (pr, {"commits": {}})]:
        with patch.dict(target, change):
            assert ns["run"](command) == 1
    assert ns["run"](command, 0) == 124
    watches = len(seen)
    for suffix in ("; pnpm test", " && pnpm build", " --repo other/shop", "\\nwhoami", " >file"):
        assert ns["run"](["bash", "-c", command[2] + suffix]) == 78
    git("remote", "set-url", "origin", "https://other.invalid/acme/shop")
    assert ns["run"](command) == 78
    assert len(seen) == watches and not local
`
  );
});

test('GUARDEX_HEAVY_LOCAL=0 runs builds and tests on the check server, never here', { skip: !linux }, (t) => {
  python(
    t,
    `
os.environ.update(XDG_CONFIG_HOME=str(root), GUARDEX_HEAVY_LOCAL="1")
(root / "gitguardex").mkdir()
settings = root / "gitguardex" / "heavy.env"
settings.write_text("GUARDEX_HEAVY_LOCAL=0")
ns["load_host_settings"]()
assert os.environ["GUARDEX_HEAVY_LOCAL"] == "0"
settings.unlink()
room = 1
answer("exit 3")
os.environ["GUARDEX_HEAVY_ACTIVE"] = "1"
assert ns["run"](["npm", "test"]) == 3
assert calls() == [f"{repo}|0|--db|npm test"], "an inherited slot cannot bypass the owner's switch"
assert ns["run"](["scripts/agent-preflight.sh"]) == 78 and not calls() and not local
del os.environ["GUARDEX_HEAVY_ACTIVE"]
assert ns["run"](check) == 3
assert calls() == [f"{repo}|0|--db|pnpm test"], "the launcher may wait in the server's line"
answer("exit 0")
assert ns["run"](["bash", "-c", "cd web && pnpm run build"]) == 0 and len(calls()) == 1, "a build goes there too"

(repo / "new").write_text("x")
assert ns["run"](check) == 78 and not calls(), "uncommitted files are only here"
(repo / "new").unlink()
for text in ("pnpm test; rm x", "pnpm test | tail", "make all", "pnpm build && vercel deploy"):
    assert ns["run"](["bash", "-c", text]) == 78 and not calls(), text
for status, asked in ((75, 1), (96, 1)):
    answer(f"exit {status}")
    assert ns["run"](check) == 75 and len(calls()) == asked
answer("exec sleep 20")
assert ns["run"](check, 1) == 124
calls()
git("config", "--unset", "guardex.heavyRemote")
assert ns["run"](check) == 78 and not calls()
os.environ["GUARDEX_HEAVY_QUEUE"] = "0"
assert ns["run"](check) == 78, "switching the queue off is no way around it"
assert not local, "nothing ran on this machine"
os.environ.update(GUARDEX_HEAVY_LOCAL="1", GUARDEX_HEAVY_QUEUE="1")
assert ns["run"](check) == 0 and local == [check]
`
  );
});

test('a dev server is no build or test, so it stays on this machine', { skip: !linux }, (t) => {
  python(
    t,
    `
def dev(text):
    return ns["is_dev_server"](["bash", "-c", text])
for text in ("pnpm dev", "cd web && pnpm run dev", "pnpm --filter web dev --port 3000", "npx vite", "vite --port 4000", "npx vite > dev.log 2>&1",
             "pnpm exec next dev", "npm run dev:web"):
    assert dev(text), text
for text in ("pnpm test", "vite build", "pnpm exec vitest run", "pnpm build && pnpm dev", "pnpm gate", "make dev-tools",
             "npx tsc -b"):
    assert not dev(text), text
os.environ["GUARDEX_HEAVY_LOCAL"] = "0"
room = 1
assert ns["run"](["pnpm", "dev"]) == 0 and local == [["pnpm", "dev"]] and not calls()
`
  );
});
