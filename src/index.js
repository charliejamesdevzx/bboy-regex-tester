import { Worker } from 'node:worker_threads';
import { findNestedQuantifiers } from './heuristic.js';

export { findNestedQuantifiers };

export const MAX_PATTERN_LENGTH = 10_000;
export const MAX_INPUT_LENGTH = 1_000_000;
/** Ceiling on reported matches, and separately on a replacement preview, in characters. */
export const MAX_OUTPUT_LENGTH = 4_000_000;
export const MAX_MATCHES = 10_000;
export const DEFAULT_MATCHES = 1000;
export const DEFAULT_TIMEOUT_MS = 1000;
export const MAX_TIMEOUT_MS = 60_000;
/** Ceilings for a test-case file. */
export const MAX_CASES = 1000;
export const MAX_CASE_INPUTS = 10_000;

/** Starting a worker is not counted against the time limit, but it may not hang either. */
const STARTUP_LIMIT_MS = 10_000;
const RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 128,
  maxYoungGenerationSizeMb: 16,
  codeRangeSizeMb: 16,
  stackSizeMb: 4,
};

/**
 * @typedef {import('./heuristic.js').Warning} Warning
 * @typedef {import('./engine.js').RawMatch} RawMatch
 * @typedef {import('./engine.js').Preview} Preview
 * @typedef {{ maxMatches: number, maxOutput: number }} Limits
 * @typedef {{ kind: 'match', pattern: string, flags: string, input: string, replacement?: string, limits: Limits }} MatchJob
 * @typedef {{ kind: 'test', pattern: string, flags: string, inputs: string[] }} TestJob
 * @typedef {MatchJob | TestJob} WorkerJob
 * @typedef {{ type: 'matched', matched: boolean, matches: RawMatch[], truncated: boolean, replacement: Preview | undefined, durationMs: number }} MatchedMessage
 * @typedef {{ type: 'ready' } | { type: 'tested', matched: boolean } | { type: 'failed', error: string } | MatchedMessage} WorkerMessage
 * @typedef {{ status: 'done' } | { status: 'timeout' } | { status: 'error', error: string }} Outcome
 *
 * @typedef {{ index: number, end: number, text: string, captures: (string | null)[], groups: Record<string, string | null> }} Match
 * @typedef {{ status: 'ok', matched: boolean, matches: Match[], truncated: boolean, replacement?: Preview, durationMs: number, warnings: Warning[] }
 *   | { status: 'timeout', timeoutMs: number, warnings: Warning[] }
 *   | { status: 'error', error: string, warnings: Warning[] }} MatchResult
 * @typedef {{ name?: string, pattern: string, flags: string, shouldMatch: string[], shouldNotMatch: string[] }} TestCase
 * @typedef {{ input: string, expected: 'match' | 'no match', reason: string }} Failure
 * @typedef {{ name: string, passed: boolean, checked: number, total: number, failures: Failure[], error?: string, warnings: Warning[] }} CaseResult
 */

/**
 * @param {unknown} value
 * @param {string} label
 * @param {number} max
 * @returns {asserts value is string}
 */
function assertText(value, label, max) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`);
  if (value.length > max) throw new RangeError(`${label} exceeds ${max} characters`);
}

/** @param {number} value @param {string} label @param {number} max */
function assertCount(value, label, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${label} must be a whole number from 1 to ${max}`);
  }
}

/**
 * Runs a job in a fresh worker. The time limit applies to each message the worker owes us, and
 * the worker has always stopped by the time the promise settles.
 * @param {WorkerJob} job
 * @param {number} timeoutMs
 * @param {(message: WorkerMessage) => void} onMessage
 * @returns {Promise<Outcome>}
 */
async function runWorker(job, timeoutMs, onMessage) {
  const worker = new Worker(new URL('./worker.js', import.meta.url), {
    workerData: job,
    resourceLimits: RESOURCE_LIMITS,
    env: {},
    execArgv: [],
  });
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  try {
    return await new Promise((resolve) => {
      let received = 0;
      /** @param {number} ms */
      const arm = (ms) => {
        clearTimeout(timer);
        const expected = received;
        timer = setTimeout(() => {
          // If this thread was busy, an answer may already be waiting. Let it be read first.
          setImmediate(() => {
            if (received === expected) resolve({ status: 'timeout' });
          });
        }, ms);
      };
      arm(STARTUP_LIMIT_MS);
      worker.on('message', (/** @type {WorkerMessage} */ message) => {
        received++;
        if (message.type === 'failed') return resolve({ status: 'error', error: message.error });
        onMessage(message);
        arm(timeoutMs);
      });
      worker.on('error', (error) => {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        resolve({
          status: 'error',
          error:
            code === 'ERR_WORKER_OUT_OF_MEMORY'
              ? 'The pattern exceeded the memory limit'
              : 'The worker failed unexpectedly',
        });
      });
      worker.on('exit', () => resolve({ status: 'done' }));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

/** @param {RawMatch} match @returns {Match} */
function toMatch({ groups, ...rest }) {
  /** @type {Record<string, string | null>} */
  const named = Object.create(null);
  for (const [name, value] of groups) named[name] = value;
  return { ...rest, groups: named };
}

/**
 * Runs a pattern against text in an isolated worker. Without the g flag only the first match is
 * reported, as in JavaScript itself. An invalid pattern is a result, not an exception; only
 * arguments outside the documented limits throw.
 * @param {string} pattern
 * @param {string} input
 * @param {{ flags?: string, replacement?: string, timeoutMs?: number, maxMatches?: number }} [options]
 * @returns {Promise<MatchResult>}
 */
export async function match(pattern, input, options = {}) {
  const {
    flags = 'g',
    replacement,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxMatches = DEFAULT_MATCHES,
  } = options;
  assertText(pattern, 'Pattern', MAX_PATTERN_LENGTH);
  assertText(input, 'Input', MAX_INPUT_LENGTH);
  assertText(flags, 'Flags', 20);
  if (replacement !== undefined) assertText(replacement, 'Replacement', MAX_PATTERN_LENGTH);
  assertCount(timeoutMs, 'Timeout', MAX_TIMEOUT_MS);
  assertCount(maxMatches, 'Match limit', MAX_MATCHES);

  const warnings = findNestedQuantifiers(pattern, flags);
  /** @type {MatchedMessage | undefined} */
  let answer;
  const outcome = await runWorker(
    {
      kind: 'match',
      pattern,
      flags,
      input,
      replacement,
      limits: { maxMatches, maxOutput: MAX_OUTPUT_LENGTH },
    },
    timeoutMs,
    (message) => {
      if (message.type === 'matched') answer = message;
    },
  );
  if (answer) {
    return {
      status: 'ok',
      matched: answer.matched,
      matches: answer.matches.map(toMatch),
      truncated: answer.truncated,
      ...(answer.replacement && { replacement: answer.replacement }),
      durationMs: answer.durationMs,
      warnings,
    };
  }
  if (outcome.status === 'timeout') return { status: 'timeout', timeoutMs, warnings };
  const error = outcome.status === 'error' ? outcome.error : 'The worker stopped early';
  return { status: 'error', error, warnings };
}

const CASE_KEYS = ['name', 'pattern', 'flags', 'shouldMatch', 'shouldNotMatch'];

/**
 * Checks the shape of parsed test-case JSON: one case, or an array of them.
 * @param {unknown} data
 * @returns {TestCase[]}
 */
export function parseCases(data) {
  const list = Array.isArray(data) ? data : [data];
  if (list.length === 0) throw new TypeError('The test file contains no cases');
  if (list.length > MAX_CASES) throw new RangeError(`More than ${MAX_CASES} cases`);
  let inputs = 0;
  return list.map((item, i) => {
    const label = `Case ${i + 1}`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new TypeError(`${label} must be an object`);
    }
    const unknown = Object.keys(item).find((key) => !CASE_KEYS.includes(key));
    if (unknown !== undefined) {
      throw new TypeError(`${label} has the unknown property ${JSON.stringify(unknown)}`);
    }
    const { name, pattern, flags = '', shouldMatch = [], shouldNotMatch = [] } = item;
    if (name !== undefined) assertText(name, `${label} name`, 200);
    assertText(pattern, `${label} pattern`, MAX_PATTERN_LENGTH);
    assertText(flags, `${label} flags`, 20);
    for (const texts of [shouldMatch, shouldNotMatch]) {
      if (!Array.isArray(texts)) {
        throw new TypeError(`${label}: shouldMatch and shouldNotMatch must be arrays`);
      }
      inputs += texts.length;
      if (inputs > MAX_CASE_INPUTS) throw new RangeError(`More than ${MAX_CASE_INPUTS} inputs`);
      for (const text of texts) assertText(text, `${label} input`, MAX_INPUT_LENGTH);
    }
    if (shouldMatch.length + shouldNotMatch.length === 0) {
      throw new TypeError(`${label} has no inputs to check`);
    }
    return { ...(name !== undefined && { name }), pattern, flags, shouldMatch, shouldNotMatch };
  });
}

/**
 * Runs test cases one after another, each in its own worker. The time limit applies to each
 * input. After a timeout or error the remaining inputs of that case are not tried.
 * @param {unknown} data parsed JSON, checked with `parseCases`
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ passed: boolean, results: CaseResult[] }>}
 */
export async function runCases(data, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  assertCount(timeoutMs, 'Timeout', MAX_TIMEOUT_MS);
  /** @type {CaseResult[]} */
  const results = [];
  for (const { name, pattern, flags, shouldMatch, shouldNotMatch } of parseCases(data)) {
    const inputs = [...shouldMatch, ...shouldNotMatch];
    /** @type {Failure[]} */
    const failures = [];
    let checked = 0;
    /** @param {number} i */
    const expectation = (i) => (i < shouldMatch.length ? 'match' : 'no match');
    const outcome = await runWorker({ kind: 'test', pattern, flags, inputs }, timeoutMs, (m) => {
      if (m.type !== 'tested') return;
      const expected = expectation(checked);
      const actual = m.matched ? 'match' : 'no match';
      if (actual !== expected) {
        failures.push({ input: inputs[checked] ?? '', expected, reason: `got ${actual}` });
      }
      checked++;
    });
    /** @type {string | undefined} */
    let error;
    if (outcome.status === 'error') error = outcome.error;
    else if (outcome.status === 'timeout' && checked < inputs.length) {
      failures.push({
        input: inputs[checked] ?? '',
        expected: expectation(checked),
        reason: `stopped after ${timeoutMs} ms`,
      });
    } else if (checked < inputs.length) error = 'The worker stopped early';
    results.push({
      name: name ?? `/${pattern}/${flags}`,
      passed: failures.length === 0 && error === undefined,
      checked,
      total: inputs.length,
      failures,
      ...(error !== undefined && { error }),
      warnings: findNestedQuantifiers(pattern, flags),
    });
  }
  return { passed: results.every((result) => result.passed), results };
}
