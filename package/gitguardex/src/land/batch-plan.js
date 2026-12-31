'use strict';

// What `gx batch` decides, without git and without the network: who is in, in which order, which part is
// checked next when the whole is red, and whether the base is still what the check was about.

/** Exit codes of a check that say nothing about the code; 126 and 127: it could not be started. */
const NO_VERDICT = new Set([75, 78, 96, 124, 126, 127]);

/** green, red, or none: one command without a result leaves the whole run without one. */
function verdict(codes) {
  if (!codes.length || codes.some((code) => NO_VERDICT.has(code) || code > 128)) return 'none';
  return codes.every((code) => code === 0) ? 'green' : 'red';
}

/** Why this pull request (as GitHub's REST shows it, with its reviewDecision) may not land; '' when it may. */
function refusal(pr, { base, label, head }) {
  if (pr.state !== 'open') return 'it is not open any more';
  if (pr.base.ref !== base) return `it goes to ${pr.base.ref}, not to ${base}`;
  if (pr.head.repo?.full_name !== pr.base.repo.full_name) return 'it comes from a fork';
  if (!pr.labels.some(({ name }) => name === label)) return `it does not carry the label ${label}`;
  if (pr.draft) return 'it is a draft';
  if (/guardex:merge-hold/.test(pr.body || '')) return 'it is on hold';
  if (pr.auto_merge) return 'auto-merge is on, it could merge outside of the batch';
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'a review requests changes';
  if (head && pr.head.sha !== head) return 'it got new commits after the check began';
  return '';
}

/** First labeled, first in; those with an unknown time come last, by number. */
function inOrder(pulls) {
  const time = ({ labeledAt }) => Date.parse(labeledAt) || Number.POSITIVE_INFINITY;
  return [...pulls].sort((a, b) =>
    time(a) === time(b) ? a.number - b.number : time(a) < time(b) ? -1 : 1
  );
}

/**
 * Finds the green part. Yields the members to check together and wants {green, members} back: members
 * are the ones that could be combined. Every check stands on top of what is green already, so the last
 * green check is about exactly the tree that `good` makes.
 * Returns {good, red: [{members, on}], unclear}: `on` is what the red members were checked on top of.
 */
function* search(all, tries) {
  let good = [];
  let left = tries;
  const red = [];
  const unclear = [];
  // good + group is known to be red.
  function* narrow(group) {
    if (group.length === 1 || left < 1) {
      red.push({ members: group, on: good });
      return;
    }
    const half = group.length >> 1;
    // When the first half is green, good + the second half is the red whole again.
    if (yield* examine(group.slice(0, half))) yield* narrow(group.slice(half));
    else yield* examine(group.slice(half));
  }
  function* examine(group) {
    if (left < 1) {
      unclear.push(...group);
      return false;
    }
    left -= 1;
    const answer = yield [...good, ...group];
    if (answer.green) good = answer.members;
    else yield* narrow(answer.members.slice(good.length));
    return answer.green;
  }
  left += 1; // the first check is not a further one
  yield* examine(all);
  return { good, red, unclear };
}

/**
 * The trees the base goes through: `start`, then one for each merge. After `done` merges it has to be
 * exactly the one of the plan; anything else was never checked.
 */
function stillTrue({ start, members }, done, tree) {
  return tree === (done ? members[done - 1].tree : start);
}

module.exports = { inOrder, refusal, search, stillTrue, verdict };
