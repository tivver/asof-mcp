import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { MemoryStore, serializeDocument } from '../dist/index.js';
import { makeTempRoot, removeTempRoot } from '../testkit/helpers.mjs';

function hasCode(code) {
  return (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  };
}

/** Directory symlink on POSIX, junction on Windows (does not need admin). */
async function linkDirectory(target, linkPath) {
  await fs.symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

const outsideNote = serializeDocument(
  { id: 'leak-note', title: 'Outside note', tags: 'secret', created: '2026-12-01T00:00:00.000Z', deleted: false },
  'TOP_SECRET_OUTSIDE_NOTE should never be read, listed or searched.',
);
const outsideState = serializeDocument(
  { layer: 'state', domain: 'secret-state', status: 'active', verified_at: '2026-12-01T00:00:00.000Z' },
  'TOP_SECRET_OUTSIDE_STATE should never be read, listed or searched.',
);

test('a notes/ directory that is a symlink/junction to outside the root is not followed', async () => {
  const base = await makeTempRoot('asof-link-notes');
  try {
    const root = path.join(base, 'memory');
    const outside = path.join(base, 'outside-notes');
    await fs.mkdir(root);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'leak-note.md'), outsideNote);
    await linkDirectory(outside, path.join(root, 'notes'));
    const store = new MemoryStore({ root });

    await assert.rejects(() => store.memoryList({ layer: 'notes' }), hasCode('IO_ERROR'));
    await assert.rejects(() => store.memorySearch({ query: 'TOP_SECRET_OUTSIDE_NOTE' }), hasCode('IO_ERROR'));
    await assert.rejects(() => store.memoryRead({ id: 'leak-note' }), hasCode('NOT_FOUND'));
    await assert.rejects(() => store.memoryDelete({ id: 'leak-note', reason: 'should not touch outside' }), hasCode('NOT_FOUND'));
    await assert.rejects(() => store.memoryAppend({ title: 'Escape attempt', content: 'must not be written outside' }), hasCode('IO_ERROR'));

    assert.deepEqual(await fs.readdir(outside), ['leak-note.md']);
    assert.equal(await fs.readFile(path.join(outside, 'leak-note.md'), 'utf8'), outsideNote);
  } finally {
    await removeTempRoot(base);
  }
});

test('a state/ directory that is a symlink/junction to outside the root is not followed', async () => {
  const base = await makeTempRoot('asof-link-state');
  try {
    const root = path.join(base, 'memory');
    const outside = path.join(base, 'outside-state');
    await fs.mkdir(root);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'secret-state.md'), outsideState);
    await linkDirectory(outside, path.join(root, 'state'));
    const store = new MemoryStore({ root });

    await assert.rejects(() => store.memoryList({ layer: 'state' }), hasCode('IO_ERROR'));
    await assert.rejects(() => store.memorySearch({ query: 'TOP_SECRET_OUTSIDE_STATE', layer: 'state' }), hasCode('IO_ERROR'));
    await assert.rejects(() => store.memoryRead({ id: 'state-secret-state' }), hasCode('NOT_FOUND'));
    await assert.rejects(() => store.stateWrite({ domain: 'new-domain', content: 'must not be written outside' }), hasCode('IO_ERROR'));

    assert.deepEqual(await fs.readdir(outside), ['secret-state.md']);
    assert.equal(await fs.readFile(path.join(outside, 'secret-state.md'), 'utf8'), outsideState);
  } finally {
    await removeTempRoot(base);
  }
});

test('core.md that is a symlink/junction is refused by both core_read and core_write', async () => {
  const base = await makeTempRoot('asof-link-core');
  try {
    const root = path.join(base, 'memory');
    const outside = path.join(base, 'outside-core');
    await fs.mkdir(root);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'precious.txt'), 'OUTSIDE_FILE_MUST_SURVIVE');
    await linkDirectory(outside, path.join(root, 'core.md'));
    const store = new MemoryStore({ root });

    await assert.rejects(() => store.coreRead(), hasCode('FORBIDDEN'));
    await assert.rejects(() => store.coreWrite({ content: 'replacement rules' }), hasCode('FORBIDDEN'));
    assert.deepEqual(await fs.readdir(outside), ['precious.txt']);
    assert.equal(await fs.readFile(path.join(outside, 'precious.txt'), 'utf8'), 'OUTSIDE_FILE_MUST_SURVIVE');
    assert.equal((await fs.readdir(root)).includes('.asof.lock'), false, 'lock released after refused write');
  } finally {
    await removeTempRoot(base);
  }
});

test('a file symlink placed inside notes/ is invisible to direct read, delete, list and search', async (t) => {
  const base = await makeTempRoot('asof-link-file');
  try {
    const root = path.join(base, 'memory');
    const outsideFile = path.join(base, 'outside-secret.md');
    await fs.mkdir(root);
    await fs.mkdir(path.join(root, 'notes'));
    await fs.writeFile(outsideFile, outsideNote);
    try {
      await fs.symlink(outsideFile, path.join(root, 'notes', 'leak-note.md'), 'file');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
        t.skip(`this Windows account cannot create file symlinks (${error.code}); directory-junction cases above still ran`);
        return;
      }
      throw error;
    }
    const store = new MemoryStore({ root });

    await assert.rejects(() => store.memoryRead({ id: 'leak-note' }), hasCode('NOT_FOUND'));
    await assert.rejects(() => store.memoryDelete({ id: 'leak-note', reason: 'must not rewrite through a link' }), hasCode('NOT_FOUND'));
    const listed = await store.memoryList({ layer: 'notes' });
    assert.equal(listed.count, 0);
    assert.equal(listed.warnings, undefined, 'a symlink entry is ignored by the scan, not reported as a malformed note');
    const search = await store.memorySearch({ query: 'TOP_SECRET_OUTSIDE_NOTE', layer: 'notes' });
    assert.equal(search.count, 0);
    assert.equal(await fs.readFile(outsideFile, 'utf8'), outsideNote, 'outside target was neither read into results nor modified');
  } finally {
    await removeTempRoot(base);
  }
});
