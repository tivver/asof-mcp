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
  retryMinMs?: number;
  retryMaxMs?: number;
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
  retryMinMs: 15,
  retryMaxMs: 120,
};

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

async function tryCreate(lockPath: string, payload: LockPayload): Promise<boolean> {
  let handle: FileHandle | undefined;
  let created = false;
  try {
    handle = await fs.open(lockPath, 'wx', 0o600);
    created = true;
    await handle.writeFile(JSON.stringify(payload), 'utf8');
    await handle.sync().catch(() => undefined);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'EEXIST') return false;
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

/**
 * Inspect an existing lock and decide whether its holder is gone.
 * Age covers crashes, cross-host mounts and half-written lock files; PID
 * liveness is only trusted for locks written on this host.
 */
async function lockIsStale(lockPath: string, staleMs: number, nowMs: number): Promise<boolean> {
  let raw: string;
  let mtimeMs: number;
  try {
    const [text, stat] = await Promise.all([fs.readFile(lockPath, 'utf8'), fs.stat(lockPath)]);
    raw = text;
    mtimeMs = stat.mtimeMs;
  } catch (error) {
    // The holder released it between our open() and this inspection.
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
  const payload = parsePayload(raw);
  if (payload) {
    // Same host: PID liveness is authoritative, so a slow-but-alive local
    // writer is never evicted for age alone.
    if (payload.hostname === os.hostname()) return !pidAlive(payload.pid);
    // Another host: we cannot probe its PIDs, so only age can expire it.
    const age = nowMs - Date.parse(payload.created_at);
    return Number.isFinite(age) && age > staleMs;
  }
  // Unparseable lock file: only age can condemn it.
  return nowMs - mtimeMs > staleMs;
}

/**
 * Remove a stale lock without ever deleting a lock that someone else just
 * acquired. The lock file is renamed (atomic) to a unique name first, then the
 * moved copy is checked against what we observed before unlinking it.
 */
async function reclaimStaleLock(lockPath: string, token: string): Promise<void> {
  let observedRaw: string;
  try {
    observedRaw = await fs.readFile(lockPath, 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    throw error;
  }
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
  if (movedRaw !== observedRaw) {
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
      await fs.unlink(lockPath);
    }
  } catch (error) {
    if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
  }
}

/**
 * Run `fn` while holding a cross-process lock file.
 *
 * The lock is exclusive-create (`wx`) with PID liveness checks for dead local
 * holders, age-based expiry for crashed/foreign holders, and bounded retry
 * with jitter. A live writer is never evicted merely for being slow: age only
 * expires a lock older than `staleMs` (30 s by default), far longer than any
 * single write asof-mcp performs.
 */
export async function withFileLock<T>(
  lockPath: string,
  options: LockOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const staleMs = options.staleMs ?? DEFAULTS.staleMs;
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

  for (;;) {
    if (await tryCreate(lockPath, payload)) break;
    if (await lockIsStale(lockPath, staleMs, Date.now())) {
      await reclaimStaleLock(lockPath, token);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new MemoryError(
        'LOCK_TIMEOUT',
        `Timed out after ${timeoutMs} ms waiting for the memory write lock (${path.basename(lockPath)}). Another writer may be active; retry shortly.`,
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
}

/** Create a unique temporary sibling path for atomic replacement. */
export function tempPathFor(filePath: string): string {
  return path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
}
