import { randomBytes, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isErrnoException, MemoryError } from './errors.js';

export interface LockOptions {
  /** Give up waiting after this many milliseconds. */
  timeoutMs?: number;
  /** A lock older than this is considered abandoned. */
  staleMs?: number;
  /**
   * Upper bound on how long a same-host lock whose PID still answers is
   * trusted. PIDs are reused (container restarts, reboots), so liveness alone
   * cannot prove that the process which wrote the lock is still the one
   * running. Far above any real write; only catches recycled PIDs.
   */
  maxLocalHoldMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  /**
   * Test seam, called after a lock has been judged stale and before any
   * reclamation step touches the filesystem. Production callers never set it.
   */
  onStaleObserved?: (lockPath: string, staleRaw: string) => void | Promise<void>;
}

interface LockPayload {
  token: string;
  pid: number;
  hostname: string;
  created_at: string;
}

const DEFAULTS = {
  timeoutMs: 10_000,
  staleMs: 30_000,
  maxLocalHoldMs: 10 * 60_000,
  retryMinMs: 15,
  retryMaxMs: 120,
};

/**
 * Tokens of every withFileLock call in this process that may currently own
 * the lock file. A token is registered before the exclusive create (so a
 * concurrent sibling call never observes our fresh lock as unknown) and
 * removed after release. A same-host lock carrying our own PID but a token
 * not in this set was written by an earlier process that had the same PID.
 */
const heldTokens = new Set<string>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return isErrnoException(error) && error.code === 'EPERM';
  }
}

function parsePayload(raw: string): LockPayload | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return undefined;
    const record = value as Record<string, unknown>;
    if (
      typeof record.token !== 'string' ||
      typeof record.pid !== 'number' ||
      typeof record.hostname !== 'string' ||
      typeof record.created_at !== 'string' ||
      !Number.isFinite(Date.parse(record.created_at))
    ) {
      return undefined;
    }
    return {
      token: record.token,
      pid: record.pid,
      hostname: record.hostname,
      created_at: record.created_at,
    };
  } catch {
    return undefined;
  }
}

interface TryCreateOutcome {
  acquired: boolean;
  /** Set when a transient Windows sharing error hid an existing lock from open(). */
  contentionError?: NodeJS.ErrnoException;
}

async function tryCreate(lockPath: string, payload: LockPayload): Promise<TryCreateOutcome> {
  let handle: FileHandle | undefined;
  let created = false;
  try {
    handle = await fs.open(lockPath, 'wx', 0o600);
    created = true;
    await handle.writeFile(JSON.stringify(payload), 'utf8');
    await handle.sync().catch(() => undefined);
    return { acquired: true };
  } catch (error) {
    if (isErrnoException(error) && error.code === 'EEXIST') return { acquired: false };
    if (!created && isErrnoException(error) && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY')) {
      // Windows may report a lock file that another process has open as
      // EPERM/EACCES/EBUSY instead of EEXIST. This must be treated as
      // contention even if an immediate lstat cannot see the file: under
      // heavy churn the holder may be releasing it at that exact instant. The
      // error is remembered so a timeout can still tell a live lock apart from
      // a directory that permanently denies creation.
      try {
        const stat = await fs.lstat(lockPath);
        if (!stat.isFile()) throw error; // e.g. a directory squatting on the lock path: genuine I/O failure
      } catch (probeError) {
        if (probeError === error) throw error;
        if (isErrnoException(probeError) && probeError.code === 'ENOENT') {
          return { acquired: false, contentionError: error };
        }
        if (!isErrnoException(probeError) || (probeError.code !== 'EPERM' && probeError.code !== 'EACCES' && probeError.code !== 'EBUSY')) {
          throw probeError;
        }
      }
      return { acquired: false, contentionError: error };
    }
    if (created) {
      // We own the new lock file but failed to populate it (for example the
      // disk filled up). Do not leave an empty lock behind to block others.
      await handle?.close().catch(() => undefined);
      handle = undefined;
      await fs.unlink(lockPath).catch(() => undefined);
    }
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

type LockObservation = { stale: true; raw: string } | { stale: false };

/**
 * Inspect an existing lock and decide whether its holder is gone.
 * Age covers crashes, cross-host mounts and half-written lock files; PID
 * liveness is only trusted for locks written on this host.
 *
 * When the answer is "stale", the exact bytes that were judged are returned
 * with it. Reclamation must compare against those bytes, never re-read the
 * path and treat whatever is there now as the stale lock.
 */
async function inspectLock(lockPath: string, staleMs: number, maxLocalHoldMs: number, nowMs: number): Promise<LockObservation> {
  let raw: string;
  let mtimeMs: number;
  try {
    const [text, stat] = await Promise.all([fs.readFile(lockPath, 'utf8'), fs.stat(lockPath)]);
    raw = text;
    mtimeMs = stat.mtimeMs;
  } catch (error) {
    // The holder released it between our open() and this inspection.
    if (isErrnoException(error) && error.code === 'ENOENT') return { stale: false };
    throw error;
  }
  const payload = parsePayload(raw);
  if (payload) {
    const age = nowMs - Date.parse(payload.created_at);
    if (payload.hostname === os.hostname()) {
      // Our own PID: we know exactly which locks this process may hold. Any
      // other token was written by an earlier process that had this PID
      // (typical after a container restart, where the server is PID 1 again).
      if (payload.pid === process.pid) return heldTokens.has(payload.token) ? { stale: false } : { stale: true, raw };
      // Dead local PID: reclaim immediately.
      if (!pidAlive(payload.pid)) return { stale: true, raw };
      // Live local PID: trusted, so a slow writer is not evicted at staleMs.
      // But PIDs are recycled, so liveness is only believed up to
      // maxLocalHoldMs — orders of magnitude above any real write.
      return Number.isFinite(age) && age > maxLocalHoldMs ? { stale: true, raw } : { stale: false };
    }
    // Another host: we cannot probe its PIDs, so only age can expire it.
    return Number.isFinite(age) && age > staleMs ? { stale: true, raw } : { stale: false };
  }
  // Unparseable lock file: only age can condemn it.
  return nowMs - mtimeMs > staleMs ? { stale: true, raw } : { stale: false };
}

/**
 * Remove a stale lock without ever deleting a lock that someone else just
 * acquired.
 *
 * `staleRaw` is the exact content that was judged stale, captured at decision
 * time. If the path no longer holds those bytes, a new holder is already there
 * and nothing is moved. Otherwise the path is renamed (atomic) to a unique
 * grave and only moved bytes still equal to `staleRaw` are unlinked. If the
 * lock was replaced in the instruction-scale gap between the re-check and the
 * rename, the moved bytes differ and the fresh lock is restored instead of
 * deleted. Re-reading the path as a new "observed" value would be a TOCTOU
 * bug: it could bless a brand-new lock as stale.
 */
export async function reclaimStaleLock(lockPath: string, token: string, staleRaw: string): Promise<void> {
  // Optimistic re-check: if the path no longer holds the bytes we judged
  // stale, a new holder is already there. Do not move anything at all.
  let currentRaw: string;
  try {
    currentRaw = await fs.readFile(lockPath, 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    throw error;
  }
  if (currentRaw !== staleRaw) return;

  const grave = `${lockPath}.reclaim-${token}`;
  try {
    await fs.rename(lockPath, grave);
  } catch (error) {
    if (isErrnoException(error) && (error.code === 'ENOENT' || error.code === 'EPERM' || error.code === 'EACCES')) {
      return;
    }
    throw error;
  }
  let movedRaw = '';
  try {
    movedRaw = await fs.readFile(grave, 'utf8');
  } catch {
    return;
  }
  if (movedRaw !== staleRaw) {
    // We raced with a live acquisition. Put its lock back only if the path is
    // still free: link()/copyFile(EXCL) refuse to overwrite an existing lock.
    try {
      await fs.link(grave, lockPath);
    } catch {
      await fs.copyFile(grave, lockPath, fsConstants.COPYFILE_EXCL).catch(() => undefined);
    }
    await fs.unlink(grave).catch(() => undefined);
    return;
  }
  await fs.unlink(grave).catch(() => undefined);
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  try {
    const raw = await fs.readFile(lockPath, 'utf8');
    if (parsePayload(raw)?.token === token) {
      await unlinkWithRetry(lockPath);
    }
  } catch (error) {
    if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
  }
}

/** Unlink with a short retry for transient Windows sharing errors. */
async function unlinkWithRetry(target: string): Promise<void> {
  const delaysMs = [5, 10, 20, 40, 80];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.unlink(target);
      return;
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return;
      const transient = isErrnoException(error) && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY');
      const delay = delaysMs[attempt];
      if (!transient || delay === undefined) throw error;
      await sleep(delay);
    }
  }
}

/**
 * Run `fn` while holding a cross-process lock file.
 *
 * The lock is exclusive-create (`wx`) with PID liveness checks for dead local
 * holders, age-based expiry for crashed/foreign holders, and bounded retry
 * with jitter. A live writer is never evicted merely for being slow: a
 * foreign-host lock expires after `staleMs` (30 s by default) and a live
 * same-host PID is only doubted after `maxLocalHoldMs` (10 min by default),
 * both far longer than any single write asof-mcp performs.
 */
export async function withFileLock<T>(
  lockPath: string,
  options: LockOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const staleMs = options.staleMs ?? DEFAULTS.staleMs;
  const maxLocalHoldMs = options.maxLocalHoldMs ?? DEFAULTS.maxLocalHoldMs;
  const retryMinMs = options.retryMinMs ?? DEFAULTS.retryMinMs;
  const retryMaxMs = options.retryMaxMs ?? DEFAULTS.retryMaxMs;
  const token = randomUUID();
  const payload: LockPayload = {
    token,
    pid: process.pid,
    hostname: os.hostname(),
    created_at: new Date().toISOString(),
  };
  const deadline = Date.now() + timeoutMs;
  let delay = retryMinMs;
  let lastContentionError: NodeJS.ErrnoException | undefined;

  // Registered before the first create so that a concurrent call in this
  // process never sees our brand-new lock as a leftover with our PID.
  heldTokens.add(token);
  try {
    for (;;) {
      // Stamp each attempt: the age of a lock must mean "held since", not
      // "started waiting since".
      payload.created_at = new Date().toISOString();
      const attempt = await tryCreate(lockPath, payload);
      if (attempt.acquired) break;
      if (attempt.contentionError) lastContentionError = attempt.contentionError;
      const observation = await inspectLock(lockPath, staleMs, maxLocalHoldMs, Date.now());
      if (observation.stale) {
        await options.onStaleObserved?.(lockPath, observation.raw);
        await reclaimStaleLock(lockPath, token, observation.raw);
        continue;
      }
      if (Date.now() >= deadline) {
        if (lastContentionError) {
          // Distinguish "a live lock exists but Windows hides it from open()"
          // from "we could never see a lock file at all" (e.g. the directory
          // denies creation). Only the former is a lock timeout.
          let lockPresent = false;
          try {
            lockPresent = (await fs.lstat(lockPath)).isFile();
          } catch {
            lockPresent = false;
          }
          if (!lockPresent) throw lastContentionError;
        }
        throw new MemoryError(
          'LOCK_TIMEOUT',
          `Timed out after ${timeoutMs} ms waiting for the memory write lock (${path.basename(lockPath)}). Another writer may be active; retry shortly. If no asof-mcp writer is running, the lock file is a leftover and can be deleted.`,
        );
      }
      const jitter = Math.floor(Math.random() * retryMinMs);
      await sleep(Math.min(delay + jitter, retryMaxMs, Math.max(1, deadline - Date.now())));
      delay = Math.min(Math.ceil(delay * 1.5), retryMaxMs);
    }

    try {
      return await fn();
    } finally {
      await releaseLock(lockPath, token);
    }
  } finally {
    heldTokens.delete(token);
  }
}

/** Create a unique temporary sibling path for atomic replacement. */
export function tempPathFor(filePath: string): string {
  return path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
}
