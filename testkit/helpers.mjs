import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function makeTempRoot(prefix = 'asof') {
  return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
}

export async function removeTempRoot(dir) {
  await fs.rm(dir, { recursive: true, force: true });
}

export function makeClock(initialIso) {
  let ms = Date.parse(initialIso);
  return {
    now: () => new Date(ms),
    set(iso) {
      ms = Date.parse(iso);
    },
    advance(deltaMs) {
      ms += deltaMs;
    },
  };
}

export async function listTmpLeftovers(dir) {
  const out = [];
  async function walk(current) {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.tmp') || entry.name.includes('.reclaim-')) out.push(full);
    }
  }
  await walk(dir);
  return out;
}

export async function readAudit(root) {
  const raw = await fs.readFile(path.join(root, 'audit.jsonl'), 'utf8');
  return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
