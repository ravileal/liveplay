/*
 * Memory guard proof, not a test.
 *
 * This file is a `node --test` module on purpose: it leaks inside a test, so it
 * fails exactly the way a real leak would. It lives in scripts/ and not in
 * test/ because the gate collects every test/*.mjs — a permanent leak there
 * would keep the gate red.
 *
 * Two kinds of leak, because the two layers guard different memory:
 *
 *   LEAK_PROBE_KIND=heap      — arrays on the JS heap (default). The V8 cap
 *                               sees this one.
 *   LEAK_PROBE_KIND=external  — Buffers, which live outside the JS heap. The
 *                               heap cap does not see them; only the cgroup does.
 *
 * Proof, with the same invocation and scope properties as the gate:
 *
 *   # 1. heap cap — exits 1 in ~3 s, `JavaScript heap out of memory`, no OOM kill
 *   node --max-old-space-size=1024 --test scripts/leak-probe.mjs
 *
 *   # 2. cgroup wall — exits 1 in under a second, only `test failed`, no cause
 *   LEAK_PROBE_KIND=external LIVEPLAY_GATE_SCOPED=1 systemd-run --user --scope \
 *     --quiet --property MemoryMax=2G --property MemorySwapMax=0 \
 *     node --test scripts/leak-probe.mjs
 *
 * Do not add `MemoryHigh` to that scope: with anonymous memory and no swap the
 * cgroup cannot reclaim, so the leaking test stalls instead of dying and the run
 * hangs for as long as you let it. Measured both ways — the wall alone kills it
 * in well under a second, the wall behind a 1.5G MemoryHigh never finished.
 */
import test from 'node:test';
import v8 from 'node:v8';

const KIND = process.env.LEAK_PROBE_KIND === 'external' ? 'external' : 'heap';

test(`a leaking test (${KIND}) hits the guard`, () => {
  const limitMb = Math.round(v8.getHeapStatistics().heap_size_limit / 1048576);
  process.stderr.write(
    `leak-probe: heap limit ${limitMb} MB, kind ${KIND}, pid ${process.pid}\n`
  );
  globalThis.__keep = [];
  // ~800 KB per pass either way, kept alive, so the guard is reached in a few
  // thousand passes and the run stays short.
  for (let i = 0; i < 20000; i++) {
    globalThis.__keep.push(
      KIND === 'external' ? Buffer.allocUnsafe(800000).fill(i & 0xff) : new Array(100000).fill(i)
    );
  }
});
