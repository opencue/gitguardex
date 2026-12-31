# Smart review and repair

Only `gx land --smart` uses this. `gx ship` and `gx branch finish` run no AI
review; they accept `--smart` and ignore it.

Run `gx land --smart` (or `gx land --draft --smart` in the background) with the
existing land check configuration. This opens a draft for the
review and runs the normal land checks on each repair. The restricted
land fixer still cannot change tests, workflows, scripts or files outside
its allowlist. In smart mode, `guardex.landReviewSkip` excludes files from
local repair, not from review of the published PR diff.
Explicit `guardex.landFixLimit` settings still apply, and
the 64-record safety bound on land repair history remains. Cloud dispatch
is a different trust boundary and rejects this local-only flag.

GX sends the same complete review batches to Codex and Claude concurrently.
One repair call receives all blockers, preserving distinct defects even on
the same line. Exact duplicates keep the highest severity. Smart mode
updates the existing merge-status comment for ordinary failed rounds and
retains a local report. A final GitHub review is still required. Required
improvement decisions also keep their GitHub review records. Neither posts
inline comments in this mode.

There is no default fixed repair count in smart mode. Each new tree must pass
a fresh independent review. An unchanged or previously rejected tree, a
missing reviewer, unverified revision, missing evidence, holds or failed CI
must not merge. To limit spending, set `guardex.landFixLimit` or interrupt.

Optional third reviewer: supply `OPENROUTER_API_KEY` through your local secret
manager. Only public `opencue/gitguardex` PRs are eligible, on the pinned
GitHub.com head and base. GX fetches the published diff anonymously, never
sends private checkout content, and requests only `openrouter/free`.
Without a key only the two CLI reviewers participate. If enabled and the
public diff cannot be verified or the reviewer fails, the gate stops.
No key belongs in repository settings, test fixtures or PR comments.
