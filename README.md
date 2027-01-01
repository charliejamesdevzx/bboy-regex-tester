# bboy-regex-tester

Test JavaScript regular expressions from the command line or JavaScript. Each pattern runs in its own worker thread, which is terminated when a time limit passes, so a pattern with catastrophic backtracking cannot hang your terminal or your program. Everything runs locally and there are no runtime dependencies.

## Install

Requires Node.js 22 or later.

```bash
npm install --global github:charliejamesdevzx/bboy-regex-tester#v1.0.0
```

## Command line

```bash
bboy-regex-tester match '\d+' notes.txt
bboy-regex-tester match '\d+' --flags '' < notes.txt
bboy-regex-tester match '(?<year>\d{4})-(\d\d)' --text 'from 2023-11 to 2024-05' --replace '$2/$<year>'
```

The last command prints:

```text
Match 1 at 5-12: "2023-11"
  $1: "2023"
  $2: "11"
  <year>: "2023"
Match 2 at 16-23: "2024-05"
  $1: "2024"
  $2: "05"
  <year>: "2024"
Replacement:
from 11/2023 to 05/2024
```

Positions are JavaScript string offsets, so an emoji counts as two. The default flag is `g`. Without it only the first match is reported, as in JavaScript. A trailing newline in a file is part of the text, so `\w+$` needs the `m` flag to match its last line. A byte order mark at the start of a file is also kept, so `^name` does not match a file that has one before `name`.

A runaway pattern is stopped after one second, or after `--timeout <ms>`:

```text
$ bboy-regex-tester match '^(a+)+$' --text aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa! --timeout 500
Warning: Repeated group contains another repetition, which can backtrack exponentially (pattern offset 1, heuristic)
Stopped after 500 ms
```

### Test cases

Keep a pattern's expected behaviour in a JSON file, holding one case or an array of them. `flags` defaults to none here, and `name` is optional.

```json
[
  {
    "name": "ISO date",
    "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
    "flags": "",
    "shouldMatch": ["2024-05-01"],
    "shouldNotMatch": ["2024-5-1", "01/05/2024"]
  },
  { "name": "word", "pattern": "^\\w+$", "shouldMatch": ["two words"] }
]
```

```text
$ bboy-regex-tester test cases.json
PASS ISO date (3/3 checked)
FAIL word (1/1 checked)
  "two words": expected match, got no match
```

Add `--json` to either command for machine-readable output. Exit codes are `0` when there is a match or every case passes, `1` for no match, a timeout or a failed case, and `2` for a usage, pattern or file error.

## Library

```js
import { findNestedQuantifiers, match, runCases } from 'bboy-regex-tester';

const result = await match('\\d+', 'a1b22', { flags: 'g', timeoutMs: 500, replacement: '#' });
if (result.status === 'ok') console.log(result.matches, result.replacement);
// The other statuses are 'timeout' and 'error', the latter for an invalid pattern.

await runCases([{ pattern: '^a', shouldMatch: ['ab'], shouldNotMatch: ['ba'] }]);
findNestedQuantifiers('(a+)+'); // [{ index: 0, message: '…' }]
```

## Limits and security

- Patterns are limited to 10,000 characters and input to 1 million. At most 1,000 matches are listed, or up to 10,000 with `--max-matches`. Reported matches and the replacement preview are each limited to 4 million characters, and output says when it was cut short.
- The time limit covers compiling and running the pattern, not starting the worker. In a test file it applies to each input, and a case stops at its first timeout.
- Worker threads limit time and JavaScript heap use. They are not a security sandbox for hostile code. A pattern is not code, but a flaw in the engine's regular expression implementation would not be contained.
- The nested-quantifier warning is a heuristic. It flags some harmless patterns and misses slow ones such as `(a|a)*`. No warning does not mean a pattern is safe, and a fast result only covers the input you tried.
- Results come from the Node.js version you run. Other languages and older browsers differ.

See [SECURITY.md](SECURITY.md) to report a vulnerability and [CONTRIBUTING.md](CONTRIBUTING.md) to contribute.

## License

[MIT](LICENSE)
