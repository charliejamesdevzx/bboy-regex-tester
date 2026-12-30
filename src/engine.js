// Everything here runs inside the worker, so it may be stopped at any point.

/**
 * @typedef {{ index: number, end: number, text: string, captures: (string | null)[], groups: [string, string | null][] }} RawMatch
 * @typedef {{ text: string, truncated: boolean }} Preview
 * @typedef {string | { ref: number | string }} Part
 */

/** Charged per reported value so that thousands of empty captures still count as output. */
const VALUE_COST = 8;

/**
 * Yields matches with the semantics of the language: all of them with the g flag, otherwise at
 * most one. `matchAll` steps past zero-length matches, by code point with the u and v flags.
 * @param {RegExp} regex
 * @param {string} input
 * @returns {Iterable<RegExpExecArray>}
 */
function matchesOf(regex, input) {
  if (regex.global) return input.matchAll(regex);
  const match = regex.exec(input);
  return match ? [match] : [];
}

/**
 * @param {RegExp} regex
 * @param {string} input
 * @param {{ maxMatches: number, maxOutput: number }} limits
 */
export function findMatches(regex, input, { maxMatches, maxOutput }) {
  /** @type {RawMatch[]} */
  const matches = [];
  let budget = maxOutput;
  for (const match of matchesOf(regex, input)) {
    const [text, ...captures] = match;
    const groups = Object.entries(match.groups ?? {});
    budget -= VALUE_COST + text.length;
    for (const value of captures) budget -= VALUE_COST + (value?.length ?? 0);
    for (const [name, value] of groups) budget -= VALUE_COST + name.length + (value?.length ?? 0);
    if (matches.length >= maxMatches || budget < 0) {
      return { matched: true, matches, truncated: true };
    }
    matches.push({
      index: match.index,
      end: match.index + text.length,
      text,
      captures: captures.map((value) => value ?? null),
      groups: groups.map(([name, value]) => [name, value ?? null]),
    });
  }
  return { matched: matches.length > 0, matches, truncated: false };
}

/**
 * Splits a replacement template into literal text and references, following the rules of
 * `String.prototype.replace`.
 * @param {string} template
 * @param {number} captureCount
 * @param {boolean} hasNames
 * @returns {Part[]}
 */
function compileTemplate(template, captureCount, hasNames) {
  /** @type {Part[]} */
  const parts = [];
  let pos = 0;
  while (pos < template.length) {
    const dollar = template.indexOf('$', pos);
    if (dollar === -1) break;
    parts.push(template.slice(pos, dollar));
    const next = template[dollar + 1] ?? '';
    const close = next === '<' && hasNames ? template.indexOf('>', dollar) : -1;
    const digits = /^\d{1,2}/.exec(template.slice(dollar + 1, dollar + 3))?.[0] ?? '';
    const number = [digits, digits.slice(0, 1)].find(
      (text) => Number(text) >= 1 && Number(text) <= captureCount,
    );
    if (next === '$') {
      parts.push('$');
      pos = dollar + 2;
    } else if (next !== '' && "&`'".includes(next)) {
      parts.push({ ref: next });
      pos = dollar + 2;
    } else if (number) {
      parts.push({ ref: Number(number) });
      pos = dollar + 1 + number.length;
    } else if (close !== -1) {
      parts.push({ ref: `<${template.slice(dollar + 2, close)}` });
      pos = close + 1;
    } else {
      parts.push('$');
      pos = dollar + 1;
    }
  }
  parts.push(template.slice(pos));
  return parts.filter((part) => part !== '');
}

/**
 * @param {Part} part
 * @param {RegExpExecArray} match
 * @param {string} input
 */
function resolvePart(part, match, input) {
  if (typeof part === 'string') return part;
  const { ref } = part;
  if (typeof ref === 'number') return match[ref] ?? '';
  if (ref === '&') return match[0];
  if (ref === '`') return input.slice(0, match.index);
  if (ref === "'") return input.slice(match.index + match[0].length);
  return match.groups?.[ref.slice(1)] ?? '';
}

/**
 * Same result as `input.replace(regex, template)`, but stops once the output reaches the limit
 * instead of building a string of unbounded size.
 * @param {RegExp} regex
 * @param {string} input
 * @param {string} template
 * @param {number} maxOutput
 * @returns {Preview}
 */
export function previewReplacement(regex, input, template, maxOutput) {
  /** @type {string[]} */
  const out = [];
  let room = maxOutput;
  /** @param {string} text */
  const add = (text) => {
    if (text !== '') out.push(text.slice(0, room));
    room -= text.length;
    return room >= 0;
  };
  /** @type {Part[] | undefined} */
  let parts;
  let last = 0;
  for (const match of matchesOf(regex, input)) {
    parts ??= compileTemplate(template, match.length - 1, match.groups !== undefined);
    if (!add(input.slice(last, match.index))) return { text: out.join(''), truncated: true };
    for (const part of parts) {
      if (!add(resolvePart(part, match, input))) return { text: out.join(''), truncated: true };
    }
    last = match.index + match[0].length;
  }
  const complete = add(input.slice(last));
  return { text: out.join(''), truncated: !complete };
}
