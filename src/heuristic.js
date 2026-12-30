/** @typedef {{ index: number, message: string }} Warning */

const BRACES = /\{\d+(,\d*)?\}/y;

/**
 * Reads a quantifier at `pos`. `{n}` repeats a fixed number of times, so it is not variable.
 * @param {string} pattern
 * @param {number} pos
 */
function quantifierAt(pattern, pos) {
  const char = pattern[pos];
  if (char === '*' || char === '+') return { length: 1, repeats: true };
  if (char === '?') return { length: 1, repeats: false };
  BRACES.lastIndex = pos;
  const braces = BRACES.exec(pattern);
  return braces ? { length: braces[0].length, repeats: braces[1] !== undefined } : undefined;
}

/**
 * Points out a repeated group that itself contains a repetition, such as `(a+)+`, the most common
 * cause of catastrophic backtracking. This is a heuristic: it flags some harmless patterns and
 * misses other slow ones, such as `(a|a)*`. Only the time limit is a real safeguard.
 * @param {string} pattern
 * @param {string} [flags]
 * @returns {Warning[]}
 */
export function findNestedQuantifiers(pattern, flags = '') {
  /** @type {Warning[]} */
  const warnings = [];
  /** @type {{ index: number, repeats: boolean }[]} */
  const open = [];
  let classDepth = 0;
  let pos = 0;
  while (pos < pattern.length) {
    const char = pattern[pos];
    if (char === '\\') {
      pos += 2;
      continue;
    }
    if (classDepth > 0) {
      if (char === ']') classDepth--;
      else if (char === '[' && flags.includes('v')) classDepth++;
      pos++;
      continue;
    }
    if (char === '[') {
      classDepth = 1;
      pos++;
      continue;
    }
    if (char === '(') {
      open.push({ index: pos, repeats: false });
      // Step over the "?" of (?:, (?=, (?<name> and so on, which is not a quantifier.
      pos += pattern[pos + 1] === '?' ? 2 : 1;
      continue;
    }
    if (char === ')') {
      const group = open.pop();
      const outer = quantifierAt(pattern, pos + 1);
      if (group?.repeats && outer?.repeats) {
        warnings.push({
          index: group.index,
          message: 'Repeated group contains another repetition, which can backtrack exponentially',
        });
      }
      const parent = open.at(-1);
      if (parent && group?.repeats) parent.repeats = true;
      pos++;
      continue;
    }
    const quantifier = quantifierAt(pattern, pos);
    const current = open.at(-1);
    if (quantifier?.repeats && current) current.repeats = true;
    pos += quantifier?.length ?? 1;
  }
  return warnings;
}
