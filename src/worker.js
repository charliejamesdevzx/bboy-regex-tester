import { parentPort, workerData } from 'node:worker_threads';
import { findMatches, previewReplacement } from './engine.js';

/** @param {import('./index.js').WorkerMessage} message */
const post = (message) => parentPort?.postMessage(message);

/** @param {import('./index.js').WorkerJob} job */
function run(job) {
  // Compiling a caller-supplied pattern is the purpose of this tool. It happens only in this
  // worker, which the parent terminates when the time limit passes.
  const regex = new RegExp(job.pattern, job.flags);
  if (job.kind === 'test') {
    for (const input of job.inputs) {
      regex.lastIndex = 0;
      post({ type: 'tested', matched: regex.test(input) });
    }
    return;
  }
  const start = performance.now();
  const found = findMatches(regex, job.input, job.limits);
  regex.lastIndex = 0;
  const replacement =
    job.replacement === undefined
      ? undefined
      : previewReplacement(regex, job.input, job.replacement, job.limits.maxOutput);
  post({ type: 'matched', ...found, replacement, durationMs: performance.now() - start });
}

post({ type: 'ready' });
try {
  run(workerData);
} catch (error) {
  post({ type: 'failed', error: error instanceof Error ? error.message : String(error) });
}
