const {
  TOOL_NAME,
  COMMAND_TYPO_ALIASES,
  DEPRECATED_COMMAND_ALIASES,
  SUGGESTIBLE_COMMANDS,
} = require('../context');

// Edit distance where swapping two neighbouring letters counts as one edit.
function levenshteinDistance(a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const matrix = Array.from({ length: rows }, () => Array(cols).fill(0));

  for (let i = 0; i < rows; i += 1) matrix[i][0] = i;
  for (let j = 0; j < cols; j += 1) matrix[0][j] = j;

  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        matrix[i][j] = Math.min(matrix[i][j], matrix[i - 2][j - 2] + 1);
      }
    }
  }
  return matrix[a.length][b.length];
}

// Names that change or remove something. A typo is only turned into one of these
// when it cannot mean anything else.
const RISKY_NAME = /force|delete|remove|apply|prune|clean|uninstall|reset|yes|allow|skip|no-verify|merge|finish|ship|release/;

// A dropped letter, a doubled letter, two swapped letters, or only `-` differs.
function isUnmistakable(typed, name) {
  if (typed.replace(/-/g, '') === name.replace(/-/g, '')) return true;
  if (levenshteinDistance(typed, name) !== 1) return false;
  if (typed.length < name.length) return true;
  if (typed.length === name.length) return [...typed].sort().join('') === [...name].sort().join('');
  return [...typed].some(
    (char, i) => char === typed[i + 1] && typed.slice(0, i) + typed.slice(i + 1) === name,
  );
}

// The one candidate close enough to `typed`, or null (none, or a tie).
function closest(typed, candidates) {
  const bare = (value) => value.replace(/^--/, '');
  const scored = [];
  for (const candidate of new Set(candidates)) {
    const name = bare(candidate);
    const limit = name.length <= 2 ? 0 : name.length <= 4 ? 1 : 2;
    const distance = levenshteinDistance(bare(typed), name);
    if (distance > limit || candidate === typed) continue;
    // `--no-x` (also typed `--nox`) is the opposite of `--x`, never a typo of it.
    if (name.startsWith('no') !== bare(typed).startsWith('no')) continue;
    scored.push({ candidate, name, distance });
  }
  scored.sort((a, b) => a.distance - b.distance);
  if (!scored.length || scored[1]?.distance === scored[0].distance) return null;
  // Judged last: dropping a risky name earlier would promote a farther one.
  const [best] = scored;
  if (RISKY_NAME.test(best.name) && !isUnmistakable(bare(typed), best.name)) return null;
  return best.candidate;
}

// Every command the dispatcher routes, read from its source.
function commandNames(dispatcher) {
  return Array.from(String(dispatcher).matchAll(/command === '([a-z][a-z-]*)'/g), (m) => m[1])
    .filter((name) => name !== 'internal');
}

function maybeSuggestCommand(command, candidates = SUGGESTIBLE_COMMANDS) {
  return closest(command, candidates);
}

function normalizeCommandOrThrow(command) {
  if (COMMAND_TYPO_ALIASES.has(command)) {
    const mapped = COMMAND_TYPO_ALIASES.get(command);
    console.log(`[${TOOL_NAME}] Interpreting '${command}' as '${mapped}'.`);
    return mapped;
  }
  return command;
}

function warnDeprecatedAlias(aliasName) {
  const entry = DEPRECATED_COMMAND_ALIASES.get(aliasName);
  if (!entry) return;
  console.error(
    `[${TOOL_NAME}] '${aliasName}' is deprecated and will be removed in a future major release. ` +
    `Use: ${entry.hint}`,
  );
}

function extractFlag(args, ...names) {
  const flagSet = new Set(names);
  let found = false;
  const remaining = [];
  for (const arg of args) {
    if (flagSet.has(arg)) {
      found = true;
    } else {
      remaining.push(arg);
    }
  }
  return { found, remaining };
}

module.exports = {
  levenshteinDistance,
  closest,
  commandNames,
  maybeSuggestCommand,
  normalizeCommandOrThrow,
  warnDeprecatedAlias,
  extractFlag,
};
