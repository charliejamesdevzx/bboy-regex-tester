import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  findNestedQuantifiers,
  MAX_INPUT_LENGTH,
  MAX_OUTPUT_LENGTH,
  MAX_PATTERN_LENGTH,
  match,
  parseCases,
  runCases,
} from '../src/index.js';

const CATASTROPHIC = '^(a+)+$';
const ATTACK = `${'a'.repeat(60)}!`;

/** @param {Parameters<typeof match>} args */
async function ok(...args) {
  const result = await match(...args);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  return result;
}

test('reports the same matches as the engine itself', async () => {
  /** @type {[string, string, string][]} */
  const samples = [
    ['\\d+', 'g', 'a1b22c333'],
    ['\\d+', '', 'a1b22'],
    ['(?<year>\\d{4})-(?<month>\\d\\d)?', 'g', '2024-05 and 2023-'],
    ['', 'g', 'a😀b'],
    ['', 'gu', 'a😀b'],
    ['', 'gv', 'a😀b'],
    ['x*', 'gu', '😀xx😀'],
    ['[\\p{L}--[a-z]]', 'gv', 'aBcÉ'],
    ['a', 'gy', 'aab a'],
    ['b', 'y', 'ab'],
    ['^.', 'gm', 'one\ntwo'],
    ['(?<=\\$)\\d+', 'g', '$5 7 $9'],
    ['nothing', 'g', 'text'],
  ];
  for (const [pattern, flags, input] of samples) {
    const regex = new RegExp(pattern, flags);
    const native = flags.includes('g') ? [...input.matchAll(regex)] : [regex.exec(input)];
    const expected = native
      .filter((found) => found !== null)
      .map((found) => ({
        index: found.index,
        end: found.index + found[0].length,
        text: found[0],
        captures: found.slice(1).map((value) => value ?? null),
        groups: Object.entries(found.groups ?? {}).map(([name, value]) => [name, value ?? null]),
      }));
    const result = await ok(pattern, input, { flags });
    const actual = result.matches.map((found) => ({
      ...found,
      groups: Object.entries(found.groups),
    }));
    assert.deepEqual(actual, expected, `/${pattern}/${flags}`);
    assert.equal(result.matched, expected.length > 0);
    assert.equal(result.truncated, false);
  }
});

test('replacement preview agrees with String.prototype.replace', async () => {
  const templates = [
    '[$&]',
    "$`|$'",
    '$1$2$3',
    '$01$10$11$99$0$00',
    '$$1 $$ $',
    '$<a>$<none>$<a',
    '$<$1>',
    'plain',
    '',
    '$1$',
  ];
  const patterns = ['(?<a>\\d)(x)?', '(\\d)(x)?', '\\d', '', '(1)(x)?()()()()()()()()', 'none'];
  const input = '1x2 3x😀4';
  const jobs = patterns.flatMap((pattern) =>
    ['g', '', 'gu', 'y'].flatMap((flags) =>
      templates.map(async (replacement) => {
        const result = await ok(pattern, input, { flags, replacement, timeoutMs: 20_000 });
        assert.deepEqual(
          result.replacement,
          { text: input.replace(new RegExp(pattern, flags), replacement), truncated: false },
          `/${pattern}/${flags} with ${replacement}`,
        );
      }),
    ),
  );
  await Promise.all(jobs);
});

test('stops a catastrophic pattern promptly without blocking this process', async () => {
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 20);
  const start = performance.now();
  const result = await match(CATASTROPHIC, ATTACK, { timeoutMs: 300 });
  const elapsed = performance.now() - start;
  clearInterval(ticker);
  assert.equal(result.status, 'timeout');
  assert.ok(elapsed >= 290 && elapsed < 5000, `took ${elapsed} ms`);
  assert.ok(ticks >= 3, `event loop ran only ${ticks} times`);
  assert.equal(result.warnings.length, 1);
  assert.equal((await ok('a', 'a')).matched, true);
});

test('leaves no worker burning CPU after a timeout', async () => {
  await match(CATASTROPHIC, ATTACK, { timeoutMs: 100 });
  const before = process.cpuUsage();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const used = process.cpuUsage(before);
  assert.ok(used.user + used.system < 250_000, `used ${used.user + used.system} µs`);
});

test('an answer that is ready is not mistaken for a timeout when this thread is busy', async () => {
  const pending = match('a', 'a', { timeoutMs: 50 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const end = performance.now() + 400;
  while (performance.now() < end);
  assert.equal((await pending).status, 'ok');
});

test('invalid patterns and flags are results', async () => {
  for (const [pattern, flags] of [
    ['(', 'g'],
    ['a', 'gg'],
    ['a', 'uv'],
    ['\\p{Nope}', 'u'],
  ]) {
    const result = await match(pattern ?? '', 'x', { flags });
    assert.equal(result.status, 'error');
    assert.match(result.status === 'error' ? result.error : '', /Invalid/);
  }
});

test('caps matches and output', async () => {
  const many = await ok('a', 'a'.repeat(50), { maxMatches: 10 });
  assert.equal(many.matches.length, 10);
  assert.equal(many.truncated, true);
  const exact = await ok('a', 'a'.repeat(10), { maxMatches: 10 });
  assert.equal(exact.truncated, false);

  const input = 'x'.repeat(MAX_INPUT_LENGTH);
  const wide = await ok('(((((.*)))))', input, { timeoutMs: 20_000 });
  assert.deepEqual([wide.matched, wide.truncated, wide.matches.length], [true, true, 0]);

  const empties = await ok('()'.repeat(3000), 'x'.repeat(5000), {
    maxMatches: 5000,
    timeoutMs: 20_000,
  });
  assert.equal(empties.truncated, true);

  const grown = await ok('x', input, { replacement: '$`'.repeat(5000), timeoutMs: 20_000 });
  assert.equal(grown.replacement?.truncated, true);
  assert.equal(grown.replacement?.text.length, MAX_OUTPUT_LENGTH);
});

test('rejects arguments outside the limits', async () => {
  await assert.rejects(match('a'.repeat(MAX_PATTERN_LENGTH + 1), ''), RangeError);
  await assert.rejects(match('a', 'a'.repeat(MAX_INPUT_LENGTH + 1)), RangeError);
  for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 60_001]) {
    await assert.rejects(match('a', 'a', { timeoutMs }), RangeError);
  }
  await assert.rejects(match('a', 'a', { maxMatches: 10_001 }), RangeError);
  await assert.rejects(match(/** @type {any} */ (/a/), 'a'), TypeError);
});

test('a group named __proto__ is ordinary data', async () => {
  const result = await ok('(?<__proto__>a)', 'a');
  assert.deepEqual(Object.entries(result.matches[0]?.groups ?? {}), [['__proto__', 'a']]);
  assert.equal(/** @type {any} */ ({}).a, undefined);
});

test('nested quantifier heuristic', () => {
  /** @param {string} pattern @param {string} [flags] */
  const at = (pattern, flags) => findNestedQuantifiers(pattern, flags).map(({ index }) => index);
  assert.deepEqual(at('^(a+)+$'), [1]);
  assert.deepEqual(at('(?:a*)*'), [0]);
  assert.deepEqual(at('((a{2,})b)+'), [0]);
  assert.deepEqual(at('(?<n>a+){1,}'), [0]);
  assert.deepEqual(at('x(a+){2,5}'), [1]);
  for (const safe of ['(a+)', '(ab)+', '(a+)?', '(a+){3}', '(a?)+', '\\(a+\\)+', '[(a+)+]+']) {
    assert.deepEqual(at(safe), [], safe);
  }
  assert.deepEqual(at('[[(a+)]+]', 'v'), []);
  assert.deepEqual(at(')+(((('), []);
  assert.deepEqual(at('(a|a)*'), [], 'documented blind spot');
  assert.equal(at('('.repeat(200_000)).length, 0);
});

test('runs test cases', async () => {
  const { passed, results } = await runCases(
    [
      { name: 'digits', pattern: '^\\d+$', shouldMatch: ['1', '42'], shouldNotMatch: ['', 'x'] },
      { pattern: 'a', flags: 'gy', shouldMatch: ['a', 'ab', 'a'] },
      { pattern: '^a', shouldMatch: ['ba'], shouldNotMatch: ['ab', 'b'] },
      { pattern: '(', shouldMatch: ['x'] },
      { pattern: CATASTROPHIC, shouldMatch: ['aa'], shouldNotMatch: [ATTACK, 'b'] },
    ],
    { timeoutMs: 300 },
  );
  assert.equal(passed, false);
  assert.deepEqual(
    results.map((result) => result.passed),
    [true, true, false, false, false],
  );
  assert.deepEqual(results[2]?.failures, [
    { input: 'ba', expected: 'match', reason: 'got no match' },
    { input: 'ab', expected: 'no match', reason: 'got match' },
  ]);
  assert.match(results[3]?.error ?? '', /Invalid regular expression/);
  assert.equal(results[4]?.checked, 1);
  assert.deepEqual(results[4]?.failures, [
    { input: ATTACK, expected: 'no match', reason: 'stopped after 300 ms' },
  ]);
});

test('validates the shape of test cases', () => {
  const invalid = [
    [],
    null,
    'text',
    [[]],
    {},
    { pattern: 1, shouldMatch: ['a'] },
    { pattern: 'a' },
    { pattern: 'a', shouldMatch: 'a' },
    { pattern: 'a', shouldMatch: [1] },
    { pattern: 'a', shouldmatch: ['a'] },
    { pattern: 'a', flags: null, shouldMatch: ['a'] },
  ];
  for (const data of invalid) assert.throws(() => parseCases(data), TypeError);
  const crowd = { pattern: 'a', shouldMatch: Array(10_001).fill('a') };
  assert.throws(() => parseCases(crowd), RangeError);
  assert.equal(parseCases({ pattern: 'a', shouldMatch: ['a'] }).length, 1);
});
