#!/usr/bin/env node
import { createReadStream } from 'node:fs';
import { parseArgs } from 'node:util';
import { DEFAULT_MATCHES, DEFAULT_TIMEOUT_MS, match, runCases } from '../src/index.js';

const HELP = `Usage: bboy-regex-tester match [options] [--] <pattern> [file]
       bboy-regex-tester test <cases.json> [options]

match reads standard input when neither a file nor --text is given.
Put -- before a pattern that starts with a dash.

  --flags <flags>      JavaScript regular expression flags for match (default g)
  --text <text>        Text to search, instead of a file
  --replace <text>     Preview a replacement, with $1, $& and $<name> as in JavaScript
  --max-matches <n>    Stop after this many matches (default ${DEFAULT_MATCHES})
  --timeout <ms>       Time limit for the pattern (default ${DEFAULT_TIMEOUT_MS})
  --json               Print JSON
  -h, --help           Show this help

Exit codes: 0 matched or all cases passed, 1 no match, timeout or failed case,
2 usage, pattern or file error`;

const MAX_BYTES = 8_000_000;
const PREVIEW_LENGTH = 200;

/** @param {string} message @param {number} code */
function stop(message, code) {
  console.error(message);
  process.exitCode = code;
}

/** @param {string | undefined} file */
async function read(file) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  for await (const chunk of file === undefined ? process.stdin : createReadStream(file)) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new RangeError(`Input exceeds ${MAX_BYTES} bytes`);
    chunks.push(chunk);
  }
  // A byte order mark is part of the text in JavaScript, and dropping it would shift every offset.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  return decoder.decode(Buffer.concat(chunks));
}

/**
 * Escapes control and formatting characters so that text cannot drive the terminal.
 * @param {string} text
 */
const printable = (text) =>
  text.replace(
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`,
  );

/** @param {string | null} text */
function quote(text) {
  if (text === null) return '(not matched)';
  const short = text.length > PREVIEW_LENGTH ? text.slice(0, PREVIEW_LENGTH) : text;
  const rest = text.length - short.length;
  return printable(JSON.stringify(short)) + (rest > 0 ? ` and ${rest} more characters` : '');
}

/** @param {import('../src/index.js').Warning[]} warnings */
const warn = (warnings) => {
  for (const { index, message } of warnings) {
    console.error(`Warning: ${message} (pattern offset ${index}, heuristic)`);
  }
};

/** @param {string[]} args @param {import('../src/index.js').MatchResult} result */
function printMatch([pattern = '', flags = ''], result) {
  if (result.status !== 'ok') return;
  for (const [i, found] of result.matches.entries()) {
    console.log(`Match ${i + 1} at ${found.index}-${found.end}: ${quote(found.text)}`);
    found.captures.forEach((value, n) => {
      console.log(`  $${n + 1}: ${quote(value)}`);
    });
    for (const [name, value] of Object.entries(found.groups)) {
      console.log(`  <${printable(name)}>: ${quote(value)}`);
    }
  }
  if (!result.matched) console.log(`No match for ${printable(`/${pattern}/${flags}`)}`);
  if (result.truncated) console.log('More matches were found but not listed');
  if (result.replacement) {
    const { text, truncated } = result.replacement;
    console.log(`Replacement:\n${text.split('\n').map(printable).join('\n')}`);
    if (truncated) console.log('The replacement was cut short');
  }
}

/** @param {import('../src/index.js').CaseResult[]} results */
function printCases(results) {
  for (const result of results) {
    warn(result.warnings);
    const status = result.passed ? 'PASS' : 'FAIL';
    console.log(`${status} ${printable(result.name)} (${result.checked}/${result.total} checked)`);
    if (result.error !== undefined) console.log(`  ${printable(result.error)}`);
    for (const { input, expected, reason } of result.failures) {
      console.log(`  ${quote(input)}: expected ${expected}, ${reason}`);
    }
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      flags: { type: 'string' },
      text: { type: 'string' },
      replace: { type: 'string' },
      'max-matches': { type: 'string' },
      timeout: { type: 'string', default: String(DEFAULT_TIMEOUT_MS) },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return console.log(HELP);
  const [command, subject, file, ...extra] = positionals;
  const timeoutMs = Number(values.timeout);

  if (command === 'test' && subject !== undefined && file === undefined) {
    if ([values.flags, values.text, values.replace, values['max-matches']].some((v) => v != null)) {
      return stop('test accepts only --timeout and --json', 2);
    }
    const text = (await read(subject)).replace(/^\uFEFF/, '');
    const { passed, results } = await runCases(JSON.parse(text), { timeoutMs });
    if (values.json) console.log(JSON.stringify({ passed, results }, null, 2));
    else printCases(results);
    process.exitCode = passed ? 0 : 1;
    return;
  }

  if (command !== 'match' || subject === undefined || extra.length > 0) return stop(HELP, 2);
  if (values.text !== undefined && file !== undefined) {
    return stop('Give either --text or a file, not both', 2);
  }
  const flags = values.flags ?? 'g';
  const result = await match(subject, values.text ?? (await read(file)), {
    flags,
    timeoutMs,
    maxMatches: Number(values['max-matches'] ?? DEFAULT_MATCHES),
    ...(values.replace !== undefined && { replacement: values.replace }),
  });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else {
    warn(result.warnings);
    printMatch([subject, flags], result);
  }
  if (result.status === 'error') return stop(`Error: ${printable(result.error)}`, 2);
  if (result.status === 'timeout') return stop(`Stopped after ${result.timeoutMs} ms`, 1);
  process.exitCode = result.matched ? 0 : 1;
}

try {
  await main();
} catch (error) {
  stop(`Error: ${printable(error instanceof Error ? error.message : String(error))}`, 2);
}
