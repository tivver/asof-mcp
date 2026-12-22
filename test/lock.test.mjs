import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { MemoryStore } from '../dist/index.js';
import { reclaimStaleLock, withFileLock } from '../dist/lock.js';
import { listTmpLeftovers, makeClock, makeTempRoot, readAudit, removeTempRoot } from '../testkit/helpers.mjs';

const execFileAsync = promisify(execFile);
const STORE_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'store.js')).href;

// A live local process that is not this one. A lock carrying this process's
// own PID with a token it never issued is (correctly) treated as a leftover
// from an earlier process that had the same PID, so "live holder" fixtures
// must use another process. The test runner parent outlives every test file.
const LIVE_PID = process.ppid;

function lockPayload(overrides = {}) {
  return JSON.stringify({ token: 'foreign-token', pid: LIVE_PID, hostname: os.hostname(), created_at: new Date().toISOString(), ...overrides });
}

test('withFileLock creates an exclusive lock, runs the callback, and releases it', async () => {
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    let seen;
    const value = await withFileLock(lockPath, {}, async () => {
      seen = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      return 42;
    });
    assert.equal(value, 42);
    assert.equal(seen.pid, process.pid);
    assert.equal(seen.hostname, os.hostname());
    assert.equal(typeof seen.token, 'string');
    await assert.rejects(() => fs.access(lockPath), { code: 'ENOENT' });

    await assert.rejects(
      withFileLock(lockPath, { timeoutMs: 200 }, async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    await assert.rejects(() => fs.access(lockPath), { code: 'ENOENT' }, 'lock released when callback throws');
  } finally {
    await removeTempRoot(root);
  }
});

test('a live holder is respected until timeout, never stolen', async () => {
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    const original = lockPayload({ pid: LIVE_PID, hostname: os.hostname() });
    await fs.writeFile(lockPath, original);
    const started = Date.now();
    await assert.rejects(
      withFileLock(lockPath, { timeoutMs: 150, staleMs: 60_000, retryMinMs: 5, retryMaxMs: 15 }, async () => 'never'),
      (error) => error.code === 'LOCK_TIMEOUT' && /waiting for the memory write lock/.test(error.message),
    );
    assert.ok(Date.now() - started >= 120, 'waited for the configured timeout');
    assert.equal(await fs.readFile(lockPath, 'utf8'), original, 'held lock was not modified or removed');
  } finally {
    await removeTempRoot(root);
  }
});

test('a slow local holder is never stolen for age alone', async () => {
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    const slow = lockPayload({ pid: LIVE_PID, hostname: os.hostname(), created_at: new Date(Date.now() - 60_000).toISOString() });
    await fs.writeFile(lockPath, slow);
    await assert.rejects(
      withFileLock(lockPath, { timeoutMs: 100, staleMs: 50, retryMinMs: 5, retryMaxMs: 10 }, async () => 'never'),
      (error) => error.code === 'LOCK_TIMEOUT',
    );
    assert.equal(await fs.readFile(lockPath, 'utf8'), slow);
  } finally {
    await removeTempRoot(root);
  }
});

test('a fresh lock from another host is also respected', async () => {
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    await fs.writeFile(lockPath, lockPayload({ hostname: 'some-other-host', pid: 4 }));
    await assert.rejects(
      withFileLock(lockPath, { timeoutMs: 100, staleMs: 60_000, retryMinMs: 5, retryMaxMs: 10 }, async () => 'never'),
      (error) => error.code === 'LOCK_TIMEOUT',
    );
  } finally {
    await removeTempRoot(root);
  }
});

test('a lock left by a dead local process is reclaimed immediately', async () => {
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    await fs.writeFile(lockPath, lockPayload({ pid: 999_999, hostname: os.hostname(), created_at: new Date().toISOString() }));
    let ran = false;
    await withFileLock(lockPath, { timeoutMs: 1500, staleMs: 10 * 60_000, retryMinMs: 5, retryMaxMs: 10 }, async () => {
      ran = true;
      const ours = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      assert.equal(ours.pid, process.pid);
    });
    assert.equal(ran, true);
    await assert.rejects(() => fs.access(lockPath), { code: 'ENOENT' });
    assert.deepEqual(await listTmpLeftovers(root), []);
  } finally {
    await removeTempRoot(root);
  }
});

test('P0 regression: a leftover lock with our own recycled PID is reclaimed, not waited on forever', async () => {
  // Container restart: the server is PID 1 again, the hostname is fixed, and
  // the previous incarnation left its lock behind. Before the fix this was
  // judged "alive" (it is us) and every write hit LOCK_TIMEOUT forever.
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    await fs.writeFile(lockPath, lockPayload({ token: 'previous-incarnation', pid: process.pid, created_at: new Date().toISOString() }));
    let ran = false;
    await withFileLock(lockPath, { timeoutMs: 500, retryMinMs: 5, retryMaxMs: 10 }, async () => {
      ran = true;
    });
    assert.equal(ran, true);
    await assert.rejects(() => fs.access(lockPath), { code: 'ENOENT' });
    assert.deepEqual(await listTmpLeftovers(root), []);
  } finally {
    await removeTempRoot(root);
  }
});

test('P0 regression: a live local PID is only trusted up to maxLocalHoldMs (PID reuse)', async () => {
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    // LIVE_PID answers kill(pid, 0), but the lock is far older than any write
    // could take: the PID now belongs to an unrelated process.
    await fs.writeFile(lockPath, lockPayload({ token: 'recycled', created_at: new Date(Date.now() - 5_000).toISOString() }));
    let ran = false;
    await withFileLock(lockPath, { timeoutMs: 500, maxLocalHoldMs: 1_000, retryMinMs: 5, retryMaxMs: 10 }, async () => {
      ran = true;
    });
    assert.equal(ran, true);

    // Within the bound the same live PID is still respected.
    const fresh = lockPayload({ token: 'recent', created_at: new Date().toISOString() });
    await fs.writeFile(lockPath, fresh);
    await assert.rejects(
      withFileLock(lockPath, { timeoutMs: 80, maxLocalHoldMs: 60_000, retryMinMs: 5, retryMaxMs: 10 }, async () => 'never'),
      (error) => error.code === 'LOCK_TIMEOUT',
    );
    assert.equal(await fs.readFile(lockPath, 'utf8'), fresh);
  } finally {
    await removeTempRoot(root);
  }
});

test('store writes recover from a years-old lock whose PID is alive again', async () => {
  const root = await makeTempRoot('asof-lock');
  try {
    // PID 1 always exists (kill -0 gives EPERM for non-root, which counts as alive).
    const pid = process.platform === 'win32' ? LIVE_PID : 1;
    await fs.writeFile(path.join(root, '.asof.lock'), lockPayload({ token: 'ancient', pid, created_at: '2020-01-01T00:00:00.000Z' }));
    const store = new MemoryStore({ root, lockTimeoutMs: 1_000 });
    const result = await store.memoryAppend({ title: 'after restart', content: 'writes work again' });
    assert.equal(result.layer, 'notes');
  } finally {
    await removeTempRoot(root);
  }
});

test('P0 regression: a fresh lock that replaced the judged-stale lock is never deleted', async () => {
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    // The lock judged stale was left by a dead process.
    const deadRaw = lockPayload({ token: 'dead-holder', pid: 999_999, hostname: os.hostname(), created_at: new Date().toISOString() });
    await fs.writeFile(lockPath, deadRaw);

    // Between "this stale lock is observed" and reclamation, a live process
    // replaces it with its own fresh lock. This is the TOCTOU window.
    const freshRaw = lockPayload({ token: 'successor-live', pid: LIVE_PID, hostname: os.hostname(), created_at: new Date().toISOString() });
    let replaced = false;
    let ran = false;
    await assert.rejects(
      withFileLock(
        lockPath,
        {
          timeoutMs: 200,
          staleMs: 60_000,
          retryMinMs: 5,
          retryMaxMs: 10,
          onStaleObserved: async () => {
            if (replaced) return;
            replaced = true;
            await fs.writeFile(lockPath, freshRaw);
          },
        },
        async () => {
          ran = true;
        },
      ),
      (error) => error.code === 'LOCK_TIMEOUT',
    );
    assert.equal(replaced, true, 'the simulated replacement happened after staleness was observed');
    assert.equal(ran, false, 'a contender must never enter the critical section while the fresh holder owns the lock');
    assert.equal(await fs.readFile(lockPath, 'utf8'), freshRaw, 'the fresh holder lock is intact');
    const leftovers = (await fs.readdir(root)).filter((name) => name.includes('.reclaim-'));
    assert.deepEqual(leftovers, [], 'no grave files remain');
  } finally {
    await removeTempRoot(root);
  }
});

test('reclaimStaleLock only unlinks bytes that match the stale observation', async () => {
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    const staleRaw = lockPayload({ token: 'old-generation', pid: 999_999, hostname: os.hostname() });
    const freshRaw = lockPayload({ token: 'new-generation', pid: LIVE_PID, hostname: os.hostname() });
    await fs.writeFile(lockPath, freshRaw);
    await reclaimStaleLock(lockPath, 'reclaimer-1', staleRaw);
    assert.equal(await fs.readFile(lockPath, 'utf8'), freshRaw);

    // With matching bytes the stale generation is removed as intended.
    await fs.writeFile(lockPath, staleRaw);
    await reclaimStaleLock(lockPath, 'reclaimer-2', staleRaw);
    await assert.rejects(() => fs.access(lockPath), { code: 'ENOENT' });
    assert.deepEqual((await fs.readdir(root)).filter((name) => name.includes('.reclaim-')), []);
  } finally {
    await removeTempRoot(root);
  }
});

test('an expired lock from another host is reclaimed by age', async () => {
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    await fs.writeFile(lockPath, lockPayload({ hostname: 'gone-host', created_at: new Date(Date.now() - 5000).toISOString() }));
    let ran = false;
    await withFileLock(lockPath, { timeoutMs: 1500, staleMs: 1000, retryMinMs: 5, retryMaxMs: 10 }, async () => {
      ran = true;
    });
    assert.equal(ran, true);
    await assert.rejects(() => fs.access(lockPath), { code: 'ENOENT' });
  } finally {
    await removeTempRoot(root);
  }
});

test('an unparseable lock is reclaimed only once it is old enough', async () => {
  const root = await makeTempRoot('asof-lock');
  const lockPath = path.join(root, '.asof.lock');
  try {
    await fs.writeFile(lockPath, 'half-written garbage');
    await assert.rejects(
      withFileLock(lockPath, { timeoutMs: 80, staleMs: 1500, retryMinMs: 5, retryMaxMs: 10 }, async () => 'never'),
      (error) => error.code === 'LOCK_TIMEOUT',
    );
    const old = new Date(Date.now() - 5000);
    await fs.utimes(lockPath, old, old);
    let ran = false;
    await withFileLock(lockPath, { timeoutMs: 1000, staleMs: 1500, retryMinMs: 5, retryMaxMs: 10 }, async () => {
      ran = true;
    });
    assert.equal(ran, true);
  } finally {
    await removeTempRoot(root);
  }
});

test('30 concurrent in-process appends all land with unique ids and complete audit entries', async () => {
  const root = await makeTempRoot('asof-concurrent');
  try {
    const clock = makeClock('2026-12-21T13:30:05.000Z');
    const store = new MemoryStore({ root, now: clock.now });
    const settled = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) => store.memoryAppend({ title: `Concurrent ${i}`, content: `Body of writer ${i}`, slug: 'race' })),
    );
    // Let every writer finish before cleanup so a first failure is not masked
    // by ENOTEMPTY while other appends are still running.
    const failed = settled.find((outcome) => outcome.status === 'rejected');
    if (failed) throw failed.reason;
    const results = settled.map((outcome) => outcome.value);
    const ids = new Set(results.map((r) => r.id));
    assert.equal(ids.size, 30);
    for (const r of results) assert.match(r.id, /^\d{8}-\d{6}-race(-\d+)?$/);
    const files = (await fs.readdir(path.join(root, 'notes'))).filter((n) => n.endsWith('.md'));
    assert.equal(files.length, 30);
    for (const r of results) {
      const read = await store.memoryRead({ id: r.id });
      assert.match(read.content, /^Body of writer \d+$/);
    }
    const audit = await readAudit(root);
    assert.equal(audit.length, 30);
    assert.equal(new Set(audit.map((a) => a.id)).size, 30);
    await assert.rejects(() => fs.access(path.join(root, '.asof.lock')), { code: 'ENOENT' });
    assert.deepEqual(await listTmpLeftovers(root), []);
  } finally {
    await removeTempRoot(root);
  }
});

test('separate OS processes serialize through the same lock file', async () => {
  const root = await makeTempRoot('asof-multiproc');
  try {
    const script = [
      "const { MemoryStore } = await import(process.env.STORE_URL);",
      'const store = new MemoryStore({ root: process.env.ROOT });',
      'const worker = process.env.WORKER;',
      'for (let i = 0; i < 5; i += 1) {',
      '  await store.memoryAppend({ title: `Process ${worker} item ${i}`, content: `payload ${worker}-${i}`, slug: `p${worker}-n${i}` });',
      '}',
    ].join('\n');
    const workers = Array.from({ length: 4 }, (_, worker) =>
      execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, ROOT: root, STORE_URL, WORKER: String(worker) },
      }),
    );
    const settledWorkers = await Promise.allSettled(workers);
    const failedWorker = settledWorkers.find((outcome) => outcome.status === 'rejected');
    if (failedWorker) throw failedWorker.reason;
    const store = new MemoryStore({ root });
    const listed = await store.memoryList({ layer: 'notes', limit: 100 });
    assert.equal(listed.count, 20);
    const audit = await readAudit(root);
    assert.equal(audit.length, 20);
    assert.equal(new Set(audit.map((a) => a.id)).size, 20);
    await assert.rejects(() => fs.access(path.join(root, '.asof.lock')), { code: 'ENOENT' });
    assert.deepEqual(await listTmpLeftovers(root), []);
  } finally {
    await removeTempRoot(root);
  }
});
