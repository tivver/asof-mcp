import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { MemoryStore, serializeDocument, STATE_WARN_BYTES } from '../dist/index.js';
import { formatLocalStamp, slugifyTitle } from '../dist/store.js';
import { listTmpLeftovers, makeClock, makeTempRoot, readAudit, removeTempRoot } from '../testkit/helpers.mjs';

const T0 = '2026-12-21T13:30:05.000Z';

async function withStore(fn, options = {}) {
  const root = options.root ?? await makeTempRoot('asof-store');
  const clock = options.clock ?? makeClock(options.now ?? T0);
  const warnings = [];
  const store = new MemoryStore({ root, now: clock.now, warn: (m) => warnings.push(m), ...options.storeOptions });
  try {
    await fn({ store, root, clock, warnings });
  } finally {
    if (!options.keep) await removeTempRoot(root);
  }
}

function hasCode(code) {
  return (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  };
}

test('a missing root is an empty memory, not an error', async () => {
  await withStore(async ({ store, root }) => {
    assert.deepEqual(await store.memoryList({ layer: 'state' }), { layer: 'state', count: 0, items: [] });
    assert.deepEqual(await store.memoryList({ layer: 'notes' }), { layer: 'notes', count: 0, items: [] });
    const search = await store.memorySearch({ query: 'anything' });
    assert.deepEqual(search, { query: 'anything', layer: 'all', count: 0, results: [] });
    assert.deepEqual(await store.coreRead(), { exists: false, content: '', chars: 0, limit: 3000, within_limit: true });
    await assert.rejects(() => store.memoryRead({ id: 'missing-note' }), hasCode('NOT_FOUND'));
    await assert.rejects(() => store.memoryRead({ id: 'state-missing' }), hasCode('NOT_FOUND'));
    // Reads never create directories.
    await assert.rejects(() => fs.access(path.join(root, 'notes')), hasCode('ENOENT'));
  });
});

test('only ENOENT is treated as empty; other directory errors surface', async () => {
  const root = await makeTempRoot('asof-enotdir');
  try {
    await fs.writeFile(path.join(root, 'notes'), 'this is a file, not a directory');
    const store = new MemoryStore({ root });
    await assert.rejects(() => store.memoryList({ layer: 'notes' }), hasCode('IO_ERROR'));
  } finally {
    await removeTempRoot(root);
  }
});

test('invalid files are skipped with warnings while valid neighbours stay indexed', async () => {
  await withStore(async ({ store, root, warnings }) => {
    await fs.mkdir(path.join(root, 'notes'), { recursive: true });
    await fs.mkdir(path.join(root, 'state'), { recursive: true });
    const goodNote = serializeDocument(
      { id: '20261201-000000-good', title: 'Good note about quorum', tags: 'storage', created: '2026-12-01T00:00:00.000Z', deleted: false },
      'Quorum needs a majority.',
    );
    await fs.writeFile(path.join(root, 'notes', '20261201-000000-good.md'), goodNote);
    await fs.writeFile(path.join(root, 'notes', '20261201-000001-broken.md'), '---\nid: 20261201-000001-broken\ntitle: [unclosed\n---\nbody');
    await fs.writeFile(path.join(root, 'notes', '20261201-000002-nofm.md'), 'plain markdown without frontmatter');
    await fs.writeFile(path.join(root, 'notes', 'wrong-stem.md'), goodNote.replace('id: 20261201-000000-good', 'id: something-else'));
    await fs.writeFile(path.join(root, 'notes', '20261201-000003-badtime.md'), '---\nid: 20261201-000003-badtime\ntitle: Bad time\ncreated: not-a-date\n---\nbody');
    await fs.writeFile(
      path.join(root, 'notes', 'state-shadow.md'),
      serializeDocument({ id: 'state-shadow', title: 'Reserved prefix', tags: '', created: '2026-12-01T00:00:00.000Z', deleted: false }, 'A note may not claim the state- namespace.'),
    );
    await fs.writeFile(path.join(root, 'notes', 'ignored.txt'), 'not markdown');
    await fs.mkdir(path.join(root, 'notes', 'subdir.md'));

    const goodState = serializeDocument(
      { layer: 'state', domain: 'storage', status: 'active', verified_at: '2026-12-20T00:00:00.000Z' },
      'Storage uses quorum replication.',
    );
    await fs.writeFile(path.join(root, 'state', 'storage.md'), goodState);
    await fs.writeFile(path.join(root, 'state', 'badlayer.md'), goodState.replace('layer: state', 'layer: notes').replace('domain: storage', 'domain: badlayer'));
    await fs.writeFile(path.join(root, 'state', 'mismatch.md'), goodState.replace('domain: storage', 'domain: other').replace('domain: other', 'domain: storage'));
    await fs.writeFile(path.join(root, 'state', 'nostatus.md'), '---\nlayer: state\ndomain: nostatus\nverified_at: 2026-12-20T00:00:00.000Z\n---\nbody');

    const listed = await store.memoryList({ layer: 'all', limit: 50 });
    assert.equal(listed.count, 2);
    assert.deepEqual(listed.items.map((i) => i.id), ['state-storage', '20261201-000000-good']);
    assert.equal(listed.warnings.length, 8, JSON.stringify(listed.warnings, null, 2));
    assert.ok(listed.warnings.some((w) => w.file === 'notes/wrong-stem.md' && w.message.includes('does not match filename')));
    assert.ok(listed.warnings.some((w) => w.file === 'notes/state-shadow.md' && w.message.includes('reserved "state-" prefix')));
    assert.ok(listed.warnings.some((w) => w.file === 'state/mismatch.md' && w.message.includes('does not match filename')));
    assert.equal(warnings.length, 8, 'warning sink receives parse problems once per list call');

    const search = await store.memorySearch({ query: 'quorum' });
    assert.deepEqual(search.results.map((r) => r.id).sort(), ['20261201-000000-good', 'state-storage']);
    assert.ok(search.warnings.length >= 4);
  });
});

test('timestamps come from frontmatter, never filesystem mtime', async () => {
  await withStore(async ({ store, root }) => {
    await fs.mkdir(path.join(root, 'state'), { recursive: true });
    await fs.mkdir(path.join(root, 'notes'), { recursive: true });
    const oldState = path.join(root, 'state', 'alpha.md');
    const newState = path.join(root, 'state', 'beta.md');
    await fs.writeFile(oldState, serializeDocument({ layer: 'state', domain: 'alpha', status: 'active', verified_at: '2026-06-01T00:00:00.000Z' }, 'alpha body'));
    await fs.writeFile(newState, serializeDocument({ layer: 'state', domain: 'beta', status: 'active', verified_at: '2026-12-01T00:00:00.000Z' }, 'beta body'));
    // Give the older snapshot the newer mtime.
    await fs.utimes(oldState, new Date('2026-12-21T00:00:00Z'), new Date('2026-12-21T00:00:00Z'));
    await fs.utimes(newState, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));

    const notes = [
      ['20260601-000000-old', 'Old note', '2026-06-01T00:00:00.000Z', new Date('2026-12-21T00:00:00Z')],
      ['20261201-000000-new', 'New note', '2026-12-01T00:00:00.000Z', new Date('2026-01-01T00:00:00Z')],
    ];
    for (const [id, title, created, mtime] of notes) {
      const file = path.join(root, 'notes', `${id}.md`);
      await fs.writeFile(file, serializeDocument({ id, title, tags: '', created, deleted: false }, `body ${title}`));
      await fs.utimes(file, mtime, mtime);
    }

    const states = await store.memoryList({ layer: 'state' });
    assert.deepEqual(states.items.map((i) => i.domain), ['beta', 'alpha']);
    assert.equal(states.items[0].verified_at, '2026-12-01T00:00:00.000Z');
    const listedNotes = await store.memoryList({ layer: 'notes' });
    assert.deepEqual(listedNotes.items.map((i) => i.id), ['20261201-000000-new', '20260601-000000-old']);
  });
});

test('memory_append writes canonical, immutable notes with normalized tags', async () => {
  await withStore(async ({ store, root, clock, warnings }) => {
    assert.equal(slugifyTitle('Switch: session store to WAL'), 'switch-session-store-to-wal');
    assert.equal(slugifyTitle('把快照改成按域覆写'), 'note');
    const created = await store.memoryAppend({
      title: '  Switch: session store to WAL  ',
      content: '\nLine one\nLine two\n\n',
      tags: ['#Storage', ' storage ', 'sqlite', '#sqlite', '', '   ', 'concurrency'],
    });
    const expectedId = `${formatLocalStamp(new Date(T0))}-switch-session-store-to-wal`;
    assert.deepEqual(created, {
      id: expectedId,
      layer: 'notes',
      title: 'Switch: session store to WAL',
      tags: ['Storage', 'sqlite', 'concurrency'],
      created: T0,
      bytes: created.bytes,
    });
    const file = path.join(root, 'notes', `${expectedId}.md`);
    const raw = await fs.readFile(file, 'utf8');
    assert.equal(Buffer.byteLength(raw, 'utf8'), created.bytes);
    assert.ok(raw.startsWith('---\nid: '));
    assert.ok(raw.includes('\ntags: Storage, sqlite, concurrency\n'));
    assert.ok(raw.includes('\ncreated: 2026-12-21T13:30:05.000Z\n'));
    assert.ok(raw.includes('\ndeleted: false\n---\n\nLine one\nLine two\n'));

    const read = await store.memoryRead({ id: expectedId });
    assert.equal(read.content, 'Line one\nLine two');
    assert.equal(read.layer, 'notes');
    assert.equal(read.title, 'Switch: session store to WAL');
    assert.deepEqual(read.tags, ['Storage', 'sqlite', 'concurrency']);
    assert.equal(read.created, T0);
    assert.equal(read.deleted, false);
    assert.equal(read.truncated, false);
    assert.equal(read.next_offset, null);
    assert.deepEqual(warnings, []);

    // Same second, same title: ids stay unique.
    const second = await store.memoryAppend({ title: 'Switch: session store to WAL', content: 'Second body' });
    const third = await store.memoryAppend({ title: 'Switch: session store to WAL', content: 'Third body' });
    assert.equal(second.id, `${expectedId}-2`);
    assert.equal(third.id, `${expectedId}-3`);

    // Non-ASCII titles fall back to "note"; explicit slugs still work.
    clock.advance(1000);
    const cjk = await store.memoryAppend({ title: '中文标题也可以', content: '中文正文' });
    assert.ok(cjk.id.endsWith('-note'));
    const sl = await store.memoryAppend({ title: '中文标题', slug: 'custom-slug', content: 'body' });
    assert.ok(sl.id.endsWith('-custom-slug'));

    const audit = await readAudit(root);
    assert.equal(audit.length, 5);
    assert.equal(audit[0].action, 'memory_append');
    assert.equal(audit[0].id, expectedId);
    assert.equal(audit[0].mode, 'worker');
    assert.deepEqual(await listTmpLeftovers(root), []);
  });
});

test('memory_append validates its inputs', async () => {
  await withStore(async ({ store }) => {
    await assert.rejects(() => store.memoryAppend({ title: '  ', content: 'x' }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryAppend({ title: 'ok', content: ' \n\t ' }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryAppend({ title: 'ok', content: 'x', tags: ['bad,tag'] }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryAppend({ title: 'ok', content: 'x', tags: '#'.repeat(1) + ' fine', slug: 'Bad_Slug' }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryAppend({ title: 'ok', content: 'x', tags: 'not-an-array' }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryAppend({ title: 'long', content: 42 }), hasCode('INVALID_ARGUMENT'));
  });
});

test('memory_read pages by Unicode characters and validates offsets', async () => {
  await withStore(async ({ store }) => {
    const appended = await store.memoryAppend({ title: 'Unicode pagination', content: '甲乙丙😀丁戊', slug: 'unicode' });
    const full = await store.memoryRead({ id: appended.id });
    assert.equal(full.total_chars, 6);
    assert.equal(full.returned_chars, 6);
    assert.equal(full.next_offset, null);
    const page1 = await store.memoryRead({ id: appended.id, offset: 2, length: 2 });
    assert.equal(page1.content, '丙😀');
    assert.equal(page1.returned_chars, 2);
    assert.equal(page1.next_offset, 4);
    assert.equal(page1.truncated, true);
    const page2 = await store.memoryRead({ id: appended.id, offset: 4, length: 10 });
    assert.equal(page2.content, '丁戊');
    assert.equal(page2.next_offset, null);
    assert.equal(page2.truncated, false);
    const beyond = await store.memoryRead({ id: appended.id, offset: 999 });
    assert.equal(beyond.content, '');
    assert.equal(beyond.returned_chars, 0);
    assert.equal(beyond.next_offset, null);
    await assert.rejects(() => store.memoryRead({ id: appended.id, offset: -1 }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryRead({ id: appended.id, length: 0 }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryRead({ id: '../core' }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryRead({ id: 'state-BAD' }), hasCode('NOT_FOUND'));
  });
});

test('state_write writes canonical frontmatter, overwrites atomically and warns softly', async () => {
  await withStore(async ({ store, root, clock }) => {
    const first = await store.stateWrite({
      domain: 'backend-api',
      content: '\n# Backend API\n\nCurrent truth.\n',
      sources: ['20261221-101500-switch-to-wal', '20261221-143022-rollback-cache-ttl', '20261221-101500-switch-to-wal'],
    });
    assert.equal(first.id, 'state-backend-api');
    assert.equal(first.layer, 'state');
    assert.equal(first.domain, 'backend-api');
    assert.equal(first.status, 'active');
    assert.equal(first.verified_at, T0);
    assert.deepEqual(first.sources, ['20261221-101500-switch-to-wal', '20261221-143022-rollback-cache-ttl']);
    assert.equal(first.chars, Array.from('# Backend API\n\nCurrent truth.').length);
    assert.equal(first.warning, undefined);
    const file = path.join(root, 'state', 'backend-api.md');
    const raw = await fs.readFile(file, 'utf8');
    assert.equal(Buffer.byteLength(raw, 'utf8'), first.bytes);
    assert.ok(raw.startsWith('---\nlayer: state\ndomain: backend-api\nstatus: active\nverified_at: 2026-12-21T13:30:05.000Z\nsources: 20261221-101500-switch-to-wal, 20261221-143022-rollback-cache-ttl\n---\n\n# Backend API\n\nCurrent truth.\n'));

    const read = await store.memoryRead({ id: 'state-backend-api' });
    assert.equal(read.layer, 'state');
    assert.equal(read.title, 'backend-api');
    assert.equal(read.domain, 'backend-api');
    assert.equal(read.status, 'active');
    assert.equal(read.verified_at, T0);
    assert.deepEqual(read.sources, first.sources);
    assert.equal(read.content, '# Backend API\n\nCurrent truth.');
    assert.equal(read.total_chars, first.chars);

    clock.advance(5000);
    const second = await store.stateWrite({
      domain: 'backend-api',
      content: 'Now using WAL mode.',
      status: 'stable',
      verified_at: '2026-12-22T01:00:00+08:00',
    });
    assert.equal(second.verified_at, '2026-12-21T17:00:00.000Z');
    assert.deepEqual(second.sources, []);
    const raw2 = await fs.readFile(file, 'utf8');
    assert.ok(!raw2.includes('sources:'));
    assert.ok(raw2.includes('Now using WAL mode.'));
    assert.ok(!raw2.includes('Current truth.'));
    assert.deepEqual((await fs.readdir(path.join(root, 'state'))), ['backend-api.md']);
    const again = await store.memoryRead({ id: 'state-backend-api' });
    assert.equal(again.status, 'stable');
    assert.equal(again.content, 'Now using WAL mode.');

    const audit = await readAudit(root);
    assert.deepEqual(audit.map((a) => a.action), ['state_write', 'state_write']);
    assert.equal(audit[0].id, 'state-backend-api');
    assert.deepEqual(await listTmpLeftovers(root), []);
  });
});

test('state_write enforces contract and emits a soft warning above 16 KiB', async () => {
  await withStore(async ({ store, root }) => {
    const big = await store.stateWrite({ domain: 'big-domain', content: 'x'.repeat(STATE_WARN_BYTES + 100) });
    assert.ok(big.bytes > STATE_WARN_BYTES);
    assert.match(big.warning, /soft threshold/);
    const bad = [
      { domain: 'Backend_API', content: 'x' },
      { domain: '../escape', content: 'x' },
      { domain: '', content: 'x' },
      { domain: 'ok', content: '   ' },
      { domain: 'ok', content: 'x', verified_at: 'yesterday-ish' },
      { domain: 'ok', content: 'x', status: '   ' },
      { domain: 'ok', content: 'x', sources: ['a,b'] },
    ];
    for (const input of bad) await assert.rejects(() => store.stateWrite(input), hasCode('INVALID_ARGUMENT'), JSON.stringify(input));
    assert.deepEqual((await fs.readdir(path.join(root, 'state'))).sort(), ['big-domain.md']);
  });
});

test('memory_delete tombstones notes only and hides them from retrieval', async () => {
  await withStore(async ({ store, root, clock }) => {
    const keep = await store.memoryAppend({ title: 'Keep this one', content: 'quorum leader election notes', slug: 'keep' });
    const drop = await store.memoryAppend({ title: 'Drop this one', content: 'quorum secret typo', slug: 'drop' });
    await store.stateWrite({ domain: 'election', content: 'quorum state snapshot' });
    clock.advance(60_000);
    const deleted = await store.memoryDelete({ id: drop.id, reason: 'superseded:   duplicate\nentry' });
    assert.equal(deleted.id, drop.id);
    assert.equal(deleted.layer, 'notes');
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.already_deleted, false);
    assert.equal(deleted.deleted_at, '2026-12-21T13:31:05.000Z');

    const raw = await fs.readFile(path.join(root, 'notes', `${drop.id}.md`), 'utf8');
    assert.ok(raw.includes('deleted: true'));
    assert.ok(raw.includes('deleted_at: 2026-12-21T13:31:05.000Z'));
    assert.ok(raw.includes('deleted_reason: "superseded: duplicate entry"'));
    assert.ok(raw.includes('quorum secret typo'), 'tombstone keeps bytes on disk');
    assert.ok((await fs.stat(path.join(root, 'notes', `${drop.id}.md`))).isFile());

    const read = await store.memoryRead({ id: drop.id });
    assert.equal(read.deleted, true);
    assert.equal(read.deleted_at, '2026-12-21T13:31:05.000Z');
    assert.equal(read.deleted_reason, 'superseded: duplicate entry');
    assert.equal(read.content, 'quorum secret typo');

    const listed = await store.memoryList({ layer: 'notes' });
    assert.deepEqual(listed.items.map((i) => i.id), [keep.id]);
    const search = await store.memorySearch({ query: 'quorum' });
    assert.deepEqual(search.results.map((r) => r.id).sort(), [keep.id, 'state-election'].sort());
    assert.ok(!search.results.some((r) => r.id === drop.id));

    clock.advance(60_000);
    const again = await store.memoryDelete({ id: drop.id, reason: 'second attempt' });
    assert.equal(again.already_deleted, true);
    assert.equal(again.deleted_at, '2026-12-21T13:31:05.000Z');
    const rawAgain = await fs.readFile(path.join(root, 'notes', `${drop.id}.md`), 'utf8');
    assert.ok(rawAgain.includes('deleted_reason: "superseded: duplicate entry"'));

    await assert.rejects(() => store.memoryDelete({ id: 'state-election', reason: 'nope' }), hasCode('FORBIDDEN'));
    await assert.rejects(() => store.memoryDelete({ id: 'missing', reason: 'x' }), hasCode('NOT_FOUND'));
    await assert.rejects(() => store.memoryDelete({ id: keep.id, reason: '   ' }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryDelete({ id: '../escape', reason: 'x' }), hasCode('INVALID_ARGUMENT'));

    const audit = await readAudit(root);
    const deleteEntries = audit.filter((a) => a.action === 'memory_delete');
    assert.equal(deleteEntries.length, 1);
    assert.equal(deleteEntries[0].reason, 'superseded: duplicate entry');
    assert.equal(deleteEntries[0].id, drop.id);
  });
});

test('core.md obeys a hard Unicode character limit with no silent truncation', async () => {
  await withStore(async ({ store, root, clock }) => {
    const limited = new MemoryStore({ root, now: clock.now, coreLimit: 6 });
    const ok = await limited.coreWrite({ content: '😀'.repeat(6) });
    assert.equal(ok.chars, 6);
    assert.equal(ok.limit, 6);
    assert.equal(ok.bytes, 24);
    assert.deepEqual(await limited.coreRead(), { exists: true, content: '😀'.repeat(6), chars: 6, limit: 6, within_limit: true });

    clock.advance(1000);
    await assert.rejects(() => limited.coreWrite({ content: '😀'.repeat(6) + 'x' }), hasCode('LIMIT_EXCEEDED'));
    const afterReject = await limited.coreRead();
    assert.equal(afterReject.content, '😀'.repeat(6), 'over-limit write leaves the old rules untouched');

    const ok2 = await limited.coreWrite({ content: '规则' });
    assert.equal(ok2.chars, 2);
    assert.equal((await limited.coreRead()).content, '规则');
    const audit = await readAudit(root);
    assert.deepEqual(audit.map((a) => a.action), ['core_write', 'core_write']);
    await assert.rejects(() => limited.coreWrite({ content: 123 }), hasCode('INVALID_ARGUMENT'));

    // An over-limit file dropped in externally is still readable and flagged.
    await fs.writeFile(path.join(root, 'core.md'), '1234567');
    const external = await limited.coreRead();
    assert.equal(external.exists, true);
    assert.equal(external.within_limit, false);
    assert.equal(external.chars, 7);
  });
});

test('memory_search merges layers with boost, decay, filters, snippets and warnings', async () => {
  await withStore(async ({ store, root, clock }) => {
    clock.set('2026-10-01T00:00:00.000Z');
    const old = await store.memoryAppend({
      title: 'Deploy checklist',
      content: 'Rollback cache TTL should be short. Deployment notes from October.',
      tags: ['deploy', 'cache'],
      slug: 'deploy-checklist',
    });
    clock.set('2026-12-20T00:00:00.000Z');
    const fresh = await store.memoryAppend({
      title: 'Deploy checklist',
      content: 'Rollback cache TTL should be short. Deployment notes from December.',
      tags: ['deploy', 'cache'],
      slug: 'deploy-checklist',
    });
    clock.set(T0);
    await store.stateWrite({
      domain: 'deployment',
      content: 'The deployment runbook sets rollback cache TTL to 300 seconds.',
      verified_at: '2026-12-21T00:00:00.000Z',
      sources: [fresh.id],
    });
    await store.stateWrite({ domain: 'unrelated', content: 'Office plants watering schedule.' });

    const all = await store.memorySearch({ query: 'rollback cache TTL' });
    assert.equal(all.layer, 'all');
    assert.equal(all.count, 3);
    assert.equal(all.results[0].id, 'state-deployment');
    assert.equal(all.results[0].layer, 'state');
    assert.equal(all.results[0].title, 'deployment');
    assert.equal(all.results[0].domain, 'deployment');
    assert.equal(all.results[0].date, '2026-12-21T00:00:00.000Z');
    assert.ok(all.results[0].score > 0);
    assert.match(all.results[0].snippet, /rollback cache TTL/i);
    assert.equal(all.warnings, undefined);
    const noteHits = all.results.filter((r) => r.layer === 'notes');
    assert.deepEqual(noteHits.map((r) => r.id), [fresh.id, old.id]);
    assert.ok(noteHits[0].score > noteHits[1].score, 'newer note outranks older identical note');
    assert.deepEqual(noteHits[0].tags, ['deploy', 'cache']);
    for (let i = 1; i < all.results.length; i += 1) assert.ok(all.results[i - 1].score >= all.results[i].score);

    const onlyStates = await store.memorySearch({ query: 'rollback', layer: 'state' });
    assert.deepEqual(onlyStates.results.map((r) => r.id), ['state-deployment']);
    assert.equal(onlyStates.results[0].domain, 'deployment');
    const onlyNotes = await store.memorySearch({ query: 'rollback', layer: 'notes', limit: 1 });
    assert.equal(onlyNotes.count, 1);
    assert.equal(onlyNotes.results[0].id, fresh.id);
    assert.equal(onlyNotes.results[0].domain, undefined);

    const none = await store.memorySearch({ query: 'kubernetes' });
    assert.deepEqual(none.results, []);
    assert.equal(none.count, 0);
    await assert.rejects(() => store.memorySearch({ query: '   ' }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memorySearch({ query: 'x', limit: 0 }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memorySearch({ query: 'x', limit: 101 }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memorySearch({ query: 'x', layer: 'everything' }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryList({ layer: 'bogus' }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(() => store.memoryList({ layer: 'notes', limit: 0 }), hasCode('INVALID_ARGUMENT'));

    // Warnings ride along on search when another file in the layer is corrupt.
    await fs.writeFile(path.join(root, 'notes', 'broken.md'), 'not frontmatter');
    const warned = await store.memorySearch({ query: 'rollback' });
    assert.ok(warned.warnings?.some((w) => w.file === 'notes/broken.md'));
    const stateOnly = await store.memorySearch({ query: 'rollback', layer: 'state' });
    assert.equal(stateOnly.warnings, undefined, 'state-only search does not scan notes');
  });
});

test('memory_list defaults to the state index, newest verification first, and limits only notes', async () => {
  await withStore(async ({ store, clock }) => {
    for (const d of ['2026-01-01T00:00:00Z', '2026-03-01T00:00:00Z', '2026-02-01T00:00:00Z']) {
      const domain = `dom-${d.slice(5, 7)}`;
      await store.stateWrite({ domain, content: `Body for ${domain}`, verified_at: d });
    }
    for (let i = 0; i < 3; i += 1) {
      clock.set(`2026-12-0${i + 1}T00:00:00.000Z`);
      await store.memoryAppend({ title: `Note ${i}`, content: `content ${i}`, slug: `note-${i}` });
    }
    clock.set(T0);
    const states = await store.memoryList();
    assert.equal(states.layer, 'state');
    assert.deepEqual(states.items.map((i) => i.id), ['state-dom-03', 'state-dom-02', 'state-dom-01']);
    assert.deepEqual(Object.keys(states.items[0]).sort(), ['domain', 'id', 'layer', 'size_bytes', 'sources', 'status', 'verified_at']);
    assert.equal(states.items[0].status, 'active');

    const notes = await store.memoryList({ layer: 'notes', limit: 2 });
    assert.equal(notes.layer, 'notes');
    assert.equal(notes.count, 2);
    assert.deepEqual(notes.items.map((i) => i.id), [
      `${formatLocalStamp(new Date('2026-12-03T00:00:00.000Z'))}-note-2`,
      `${formatLocalStamp(new Date('2026-12-02T00:00:00.000Z'))}-note-1`,
    ]);
    assert.deepEqual(Object.keys(notes.items[0]).sort(), ['created', 'id', 'layer', 'size_bytes', 'tags', 'title']);
    assert.equal(notes.items[0].title, 'Note 2');

    const all = await store.memoryList({ layer: 'all', limit: 1 });
    assert.equal(all.layer, 'all');
    assert.equal(all.count, 4);
    assert.deepEqual(all.items.map((i) => i.layer), ['state', 'state', 'state', 'notes']);
  });
});

test('memory_delete on a missing root reports NOT_FOUND and does not create the root', async () => {
  const parent = await makeTempRoot('asof-missing-root');
  const root = path.join(parent, 'does-not-exist');
  try {
    const store = new MemoryStore({ root });
    await assert.rejects(() => store.memoryDelete({ id: '20261201-000000-ghost', reason: 'cleanup' }), hasCode('NOT_FOUND'));
    await assert.rejects(() => fs.access(root), hasCode('ENOENT'), 'no empty memory root was created just to fail a delete');
    await assert.rejects(() => fs.access(path.join(root, '.asof.lock')), hasCode('ENOENT'));
  } finally {
    await removeTempRoot(parent);
  }
});

test('a filesystem error while acquiring the write lock surfaces as IO_ERROR, not INTERNAL_ERROR', async () => {
  await withStore(async ({ store, root, clock }) => {
    // A directory squatting on the lock path makes opening/reading the lock fail
    // with a native errno that is neither EEXIST-retryable nor a MemoryError.
    await fs.mkdir(path.join(root, '.asof.lock'));
    await assert.rejects(
      () => store.memoryAppend({ title: 'Blocked by bad lock path', content: 'must not land' }),
      hasCode('IO_ERROR'),
    );
    await assert.rejects(() => fs.access(path.join(root, 'notes')), hasCode('ENOENT'), 'nothing was written');
    clock.advance(1);
  });
});

test('snapshot sources use exact, case-sensitive, hash-preserving semantics on read and write', async () => {
  await withStore(async ({ store, root }) => {
    const written = await store.stateWrite({
      domain: 'references',
      content: 'Snapshot whose sources exercise exact list semantics.',
      sources: ['Note-A', 'note-a', '#special', 'Note-A', 'note-a'],
    });
    assert.deepEqual(written.sources, ['Note-A', 'note-a', '#special']);
    const raw = await fs.readFile(path.join(root, 'state', 'references.md'), 'utf8');
    assert.ok(raw.includes('sources: "Note-A, note-a, #special"'), raw);
    const read = await store.memoryRead({ id: 'state-references' });
    assert.deepEqual(read.sources, ['Note-A', 'note-a', '#special']);
    const listed = await store.memoryList({ layer: 'state' });
    assert.deepEqual(listed.items.find((item) => item.id === 'state-references').sources, ['Note-A', 'note-a', '#special']);
  });
});
