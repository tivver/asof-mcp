import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStore, initMemoryRoot, parseInitArgs } from '../dist/index.js';
import { makeTempRoot, removeTempRoot } from '../testkit/helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'dist', 'cli.js');
const DEMO = path.join(HERE, '..', 'examples', 'field-notes');

function hasCode(code) {
  return (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  };
}

test('init defaults to the bundled field-notes demo and produces a working memory root', async () => {
  const base = await makeTempRoot('asof-init-demo');
  try {
    const target = path.join(base, 'nested', 'my-memory');
    const result = await initMemoryRoot({ targetDir: target });
    assert.equal(result.root, path.resolve(target));
    assert.equal(result.template, 'demo');
    assert.deepEqual(result.skipped, []);
    const files = result.created.filter((name) => !name.endsWith('/'));
    assert.equal(files.length, 15, 'core.md + 2 snapshots + 12 notes');
    assert.ok(result.created.includes('notes/'));
    assert.ok(result.created.includes('state/'));
    assert.ok(files.includes('state/memory-system.md'));
    assert.ok(files.includes('notes/20261221-183952-snapshot-bloat-60kb.md'));
    await assert.rejects(() => fs.access(path.join(target, 'README.md')), { code: 'ENOENT' }, 'example README is not copied into a memory root');
    assert.equal(await fs.readFile(path.join(target, 'core.md'), 'utf8'), await fs.readFile(path.join(DEMO, 'core.md'), 'utf8'));

    const store = new MemoryStore({ root: target });
    const states = await store.memoryList({ layer: 'state' });
    assert.equal(states.warnings, undefined);
    assert.deepEqual(states.items.map((s) => s.id), ['state-memory-system', 'state-script-encoding']);
    const notes = await store.memoryList({ layer: 'notes', limit: 100 });
    assert.equal(notes.count, 12);
    assert.equal(notes.warnings, undefined);
    const hit = await store.memorySearch({ query: '快照膨胀' });
    assert.equal(hit.results[0]?.id, '20261221-183952-snapshot-bloat-60kb');
    const core = await store.coreRead();
    assert.equal(core.exists, true);
    assert.equal(core.within_limit, true);
  } finally {
    await removeTempRoot(base);
  }
});

test('init --empty creates a blank working root with starter core rules', async () => {
  const base = await makeTempRoot('asof-init-empty');
  try {
    const target = path.join(base, 'blank-memory');
    const result = await initMemoryRoot({ targetDir: target, empty: true });
    assert.equal(result.template, 'empty');
    assert.deepEqual(result.created.sort(), ['core.md', 'notes/', 'state/'].sort());
    assert.deepEqual(result.skipped, []);
    const store = new MemoryStore({ root: target });
    assert.equal((await store.memoryList({ layer: 'state' })).count, 0);
    assert.equal((await store.memoryList({ layer: 'notes' })).count, 0);
    const core = await store.coreRead();
    assert.equal(core.exists, true);
    assert.match(core.content, /notes\/ as you go/);
    assert.equal(core.within_limit, true);
    // A worker can start appending immediately.
    const appended = await store.memoryAppend({ title: 'First note', content: 'Running from a freshly initialized root.' });
    assert.equal(appended.layer, 'notes');
    assert.equal((await store.memoryList({ layer: 'notes' })).count, 1);
  } finally {
    await removeTempRoot(base);
  }
});

test('init refuses a non-empty directory without --force and leaves it untouched', async () => {
  const base = await makeTempRoot('asof-init-refuse');
  try {
    const target = path.join(base, 'existing');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'keep.txt'), 'my precious file');
    await assert.rejects(() => initMemoryRoot({ targetDir: target }), hasCode('CONFLICT'));
    assert.deepEqual(await fs.readdir(target), ['keep.txt']);
    assert.equal(await fs.readFile(path.join(target, 'keep.txt'), 'utf8'), 'my precious file');
  } finally {
    await removeTempRoot(base);
  }
});

test('init --force only fills missing starter files and never overwrites existing ones', async () => {
  const base = await makeTempRoot('asof-init-force');
  try {
    const target = path.join(base, 'existing');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'core.md'), 'MY OWN RULES\n');
    const result = await initMemoryRoot({ targetDir: target, force: true });
    assert.deepEqual(result.skipped, ['core.md']);
    assert.equal(await fs.readFile(path.join(target, 'core.md'), 'utf8'), 'MY OWN RULES\n');
    const files = result.created.filter((name) => !name.endsWith('/'));
    assert.equal(files.length, 14, 'the other 14 demo files were added');
    assert.deepEqual(await fs.readdir(path.join(target, 'state')), ['memory-system.md', 'script-encoding.md']);
    assert.equal((await fs.readdir(path.join(target, 'notes'))).length, 12);

    // Repeating with --force is idempotent: nothing is overwritten or duplicated.
    const again = await initMemoryRoot({ targetDir: target, force: true });
    assert.deepEqual(again.created, []);
    assert.equal(again.skipped.length, 15);
  } finally {
    await removeTempRoot(base);
  }
});

test('init rejects a target that is a regular file or contains a conflicting non-directory layer', async () => {
  const base = await makeTempRoot('asof-init-conflict');
  try {
    const fileTarget = path.join(base, 'not-a-dir');
    await fs.writeFile(fileTarget, 'file');
    await assert.rejects(() => initMemoryRoot({ targetDir: fileTarget }), hasCode('CONFLICT'));
    const badLayer = path.join(base, 'bad-layer');
    await fs.mkdir(badLayer);
    await fs.writeFile(path.join(badLayer, 'notes'), 'notes is a file here');
    await assert.rejects(() => initMemoryRoot({ targetDir: badLayer, empty: true, force: true }), hasCode('CONFLICT'));
    assert.equal(await fs.readFile(path.join(badLayer, 'notes'), 'utf8'), 'notes is a file here');
  } finally {
    await removeTempRoot(base);
  }
});

test('parseInitArgs handles defaults, flags, help and bad input', () => {
  assert.deepEqual(parseInitArgs([]), { kind: 'run', options: { targetDir: './asof-memory', empty: false, force: false } });
  assert.deepEqual(parseInitArgs(['mem', '--empty', '--force']), { kind: 'run', options: { targetDir: 'mem', empty: true, force: true } });
  assert.deepEqual(parseInitArgs(['--help']), { kind: 'help' });
  assert.throws(() => parseInitArgs(['a', 'b']), /at most one directory/);
  assert.throws(() => parseInitArgs(['--bogus']), /Unknown init option/);
});

test('CLI init prints copy-paste client configs and exits 0', async () => {
  const cwd = await makeTempRoot('asof-init-cli');
  try {
    const run = spawnSync(process.execPath, [CLI, 'init', '--empty'], { encoding: 'utf8', cwd });
    assert.equal(run.status, 0, run.stderr);
    const root = path.join(cwd, 'asof-memory');
    assert.match(run.stdout, /Initialized a blank asof-mcp memory/);
    assert.ok(run.stdout.includes(JSON.stringify(root).slice(1, -1)));
    assert.match(run.stdout, /"command": "npx"/);
    assert.match(run.stdout, /"github:tivver\/asof-mcp"/);
    assert.match(run.stdout, /"asof-curator"/);
    assert.match(run.stdout, /"--mode",\s+"curator"/);
    const core = await fs.readFile(path.join(root, 'core.md'), 'utf8');
    assert.match(core, /^# Core rules/);

    const help = spawnSync(process.execPath, [CLI, 'init', '--help'], { encoding: 'utf8', cwd });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /asof-mcp init \[<dir>\] \[--empty\] \[--force\]/);

    const bad = spawnSync(process.execPath, [CLI, 'init', '--wat'], { encoding: 'utf8', cwd });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /Unknown init option: --wat/);
  } finally {
    await removeTempRoot(cwd);
  }
});
