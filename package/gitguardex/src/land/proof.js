'use strict';

// The proof that a commit passed the checks of this clone: a commit status on GitHub. `gx batch`
// and `gx land` write it, `gx merge-guard` and `gx ready` read it. Only the newest one of a commit counts.
//   guardex.landStatus   the name of the status (default gx/gate); a script of the repository may write it too.
//                        The settings of gx merge-guard for the repository go first. Without either of them
//                        gx land writes nothing; gx batch then takes the default.
// A gate command of its own in those settings means that another script gives the status: then gx only reads it.

const DEFAULT_CONTEXT = 'gx/gate';
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** How every description of gx begins; a red one that begins otherwise belongs to somebody else. */
const OWN = /^gx (?:land|batch): /;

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

const isOwn = (proof) => OWN.test(proof?.description || '');

/**
 * Why another gate forbids the merge of this commit, else undefined. `gate` is the command of the gate that
 * alone gives this status; without it only a red one that gx did not write counts. `before`: the proof now.
 */
function objection(api, { gate, ...proof }, before = readProof(api, proof)) {
  if (['failure', 'error'].includes(before?.state) && !isOwn(before)) {
    const text = String(before.description || '').replace(/[^\p{L}\p{N} .,:()/_-]/gu, ' ');
    return `the status "${proof.context}" is "${before.state}" (${text}) and not from gx: it stays as it is`;
  }
  if (gate && before?.state !== 'success')
    return `the status "${proof.context}" is not green on ${proof.sha.slice(0, 12)}; the gate of this repository has to give it: ${publicCommand(gate)}`;
  return undefined;
}

/** Writes the proof, unless the status belongs to another gate. Gives the objection of that gate, if any. */
function offerProof(api, { gate, ...proof }) {
  if (gate && proof.state !== 'success') return undefined; // Only read, never written.
  const before = readProof(api, proof);
  const no = objection(api, { gate, ...proof }, before);
  if (no || gate) return no;
  // A green one is not written twice, and only our own is taken back.
  if (
    before?.state === 'success' &&
    (proof.state === 'success' || (proof.state === 'pending' && !isOwn(before)))
  )
    return undefined;
  writeProof(api, proof);
  return undefined;
}

const VALUE = String.raw`(?:'[^']*'|"(?:\\.|[^"\\])*"|\$\([^)]*\)|\\.|[^\s'"\\;&|])`;
const ASSIGNMENT = new RegExp(String.raw`(?<=^|[\s;&|("'])[A-Za-z_]\w*=${VALUE}*\s*`, 'g');
const SECRET = new RegExp(
  String.raw`((?<![\w-])--?[\w-]*(?:token|passw(?:or)?d|secret|api-?key|credential)[\w-]*(?:=|\s+))${VALUE}+`,
  'gi'
);

/** A command as everybody may read it: without its variables and without what looks like a credential. */
const publicCommand = (command) =>
  command
    .replace(ASSIGNMENT, '')
    .replace(SECRET, '$1***')
    .replace(/[^\s'"=]*:[^\s'"]*@/g, '***@')
    .trim();

module.exports = {
  DEFAULT_CONTEXT,
  contextOf,
  objection,
  offerProof,
  publicCommand,
  readProof,
  writeProof
};
