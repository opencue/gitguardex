'use strict';

// The proof that a commit passed the checks of this clone: a commit status on GitHub. `gx batch`
// and `gx land` write it, `gx merge-guard` and `gx ready` read it. Only the newest one of a commit counts.
//   guardex.landStatus   the name of the status (default gx/gate); a script of the repository may write it too.
//                        The settings of gx merge-guard for the repository go first. Without either of them
//                        gx land writes nothing; gx batch then takes the default.

const DEFAULT_CONTEXT = 'gx/gate';
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const contextOf = (configured) => String(configured || '').trim() || DEFAULT_CONTEXT;

/** `api(args, input)` runs `gh api <args>` and gives its stdout. Throws when GitHub does not take it. */
function writeProof(api, { slug, sha, state, description, context }) {
  if (!SHA.test(sha)) throw new Error('a proof needs the full commit');
  if (!['success', 'failure', 'pending'].includes(state)) throw new Error(`unknown state ${state}`);
  const body = {
    state,
    context: contextOf(context),
    description: String(description || '').slice(0, 140)
  };
  api(['-X', 'POST', `repos/${slug}/statuses/${sha}`, '--input', '-'], JSON.stringify(body));
}

/** The newest proof {state, description, at}, or null when there is none. Throws when it cannot be read. */
function readProof(api, { slug, sha, context }) {
  if (!SHA.test(sha)) throw new Error('a proof needs the full commit');
  const name = contextOf(context);
  for (let page = 1; page <= 10; page += 1) {
    const list = JSON.parse(
      api([`repos/${slug}/commits/${sha}/statuses?per_page=100&page=${page}`])
    );
    const found = list.find((status) => status.context === name); // GitHub lists the newest first
    if (found) return { state: found.state, description: found.description, at: found.created_at };
    if (list.length < 100) return null;
  }
  throw new Error('too many statuses');
}

module.exports = { DEFAULT_CONTEXT, contextOf, readProof, writeProof };
