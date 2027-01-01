// Worker thread: fits the pricing ladder off the main event loop.
import { parentPort } from 'node:worker_threads';
import { FeatureBuilder, calibrate } from './pricing.js';

parentPort.on('message', ({ samples, opts }) => {
  try {
    const fb = new FeatureBuilder();
    for (const s of samples) fb.push(s);
    const t0 = Date.now();
    const cal = calibrate(fb, opts);
    parentPort.postMessage({ ...cal, computeMs: Date.now() - t0 });
  } catch (e) {
    parentPort.postMessage({ ok: false, reason: `calibration failed: ${e.message}` });
  }
});
