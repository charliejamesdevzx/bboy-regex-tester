import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'regex-tester-'));
after(() => rmSync(dir, { recursive: true }));

/** @param {string[]} args @param {string} [input] */
const run = (args, input = '') =>
  spawnSync(process.execPath, [CLI, ...args], { input, encoding: 'utf8', timeout: 20_000 });

test('prints matches from standard input, a file or --text', () => {
  const expected = 'Match 1 at 1-2: "1"\n  $1: "1"\n  $2: (not matched)\n';
  const file = join(dir, 'input.txt');
  writeFileSync(file, 'a1');
  assert.equal(run(['match', '(\\d)(x)?'], 'a1').stdout, expected);
  assert.equal(run(['match', '(\\d)(x)?', file]).stdout, expected);
  assert.equal(run(['match', '(\\d)(x)?', '--text', 'a1']).stdout, expected);
  assert.equal(run(['match', '--', '-\\d'], '-1').status, 0);
});

test('keeps a byte order mark, so offsets match JavaScript', () => {
  const file = join(dir, 'bom.txt');
  writeFileSync(file, '\ufeffname');
  assert.equal(run(['match', 'name', file]).stdout, 'Match 1 at 1-5: "name"\n');
  assert.equal(run(['match', 'name'], '\ufeffname').stdout, 'Match 1 at 1-5: "name"\n');
  assert.equal(run(['match', '^name', file]).status, 1);
});

test('uses distinct exit codes', () => {
  assert.equal(run(['match', 'b', '--text', 'a']).status, 1);
  assert.equal(run(['match', '(', '--text', 'a']).status, 2);
  assert.equal(run(['match', 'a', '/no/such/file']).status, 2);
  assert.equal(run(['match', 'a', '--text', 'a', '--timeout', 'soon']).status, 2);
  assert.equal(run(['match']).status, 2);
  assert.equal(run(['match', 'a', '--nope']).status, 2);
  assert.equal(run(['--help']).status, 0);
});

test('stops a catastrophic pattern', () => {
  const start = performance.now();
  const args = ['match', '^(a+)+$', '--text', `${'a'.repeat(60)}!`, '--timeout', '200'];
  const result = run(args);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Warning: .*heuristic/);
  assert.match(result.stderr, /Stopped after 200 ms/);
  assert.ok(performance.now() - start < 10_000);
});

test('escapes terminal control characters', () => {
  const nasty = '\u001b[31m\u009b\u202e';
  const args = ['match', '.+', '--text', nasty, '--replace', '<$&>'];
  const { stdout, status } = run(args);
  assert.equal(status, 0);
  for (const char of ['\u001b', '\u009b', '\u202e']) assert.ok(!stdout.includes(char));
  assert.ok(JSON.parse(run([...args, '--json']).stdout).matches[0].text === nasty);
});

test('runs a test-case file', () => {
  const file = join(dir, 'cases.json');
  writeFileSync(file, JSON.stringify([{ name: 'n', pattern: '^a$', shouldMatch: ['a'] }]));
  const good = run(['test', file]);
  assert.equal(good.stdout, 'PASS n (1/1 checked)\n');
  assert.equal(good.status, 0);
  writeFileSync(file, JSON.stringify([{ name: 'n', pattern: '^a$', shouldMatch: ['b'] }]));
  const bad = run(['test', file]);
  assert.equal(bad.stdout, 'FAIL n (1/1 checked)\n  "b": expected match, got no match\n');
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(run(['test', file, '--json']).stdout).passed, false);
  writeFileSync(file, '{');
  assert.equal(run(['test', file]).status, 2);
  assert.equal(run(['test', file, '--flags', 'g']).status, 2);
});

test('accepts a test-case file that starts with a byte order mark', () => {
  const file = join(dir, 'bom.json');
  const cases = [{ name: 'n', pattern: '^a$', shouldMatch: ['a'] }];
  writeFileSync(file, `\ufeff${JSON.stringify(cases)}`);
  assert.equal(run(['test', file]).status, 0);
});
