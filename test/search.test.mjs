import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSnippet, rankDocuments, tokenize } from '../dist/index.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');

function doc(overrides) {
  return {
    id: 'note-1',
    layer: 'notes',
    title: 'Untitled',
    tags: [],
    body: '',
    date: new Date(NOW).toISOString(),
    dateMs: NOW,
    ...overrides,
  };
}

test('tokenizes English words case-insensitively', () => {
  assert.deepEqual(tokenize('Switch session-store to WAL_mode, NOW!'), ['switch', 'session', 'store', 'to', 'wal_mode', 'now']);
});

test('tokenizes Han runs as bigrams for queries and bigrams+unigrams for documents', () => {
  assert.deepEqual(tokenize('文件锁'), ['文件', '件锁']);
  assert.deepEqual(tokenize('文件锁', { includeHanUnigrams: true }), ['文', '件', '锁', '文件', '件锁']);
  assert.deepEqual(tokenize('锁'), ['锁']);
  assert.deepEqual(tokenize('锁定 A'), ['锁定', 'a']);
  assert.deepEqual(tokenize('   '), []);
});

test('ranks by BM25 and applies the snapshot weight', () => {
  const body = 'The session store uses WAL mode for concurrent writers.';
  // Identical text in both layers, so the only score difference is the layer multiplier.
  const docs = [
    doc({ id: 'note-wal', layer: 'notes', title: 'Storage notes', tags: [], body, dateMs: NOW }),
    doc({ id: 'state-storage', layer: 'state', title: 'Storage notes', tags: [], body, dateMs: NOW }),
  ];
  const ranked = rankDocuments(docs, 'WAL mode', { stateWeight: 2, notesHalfLifeDays: 90, nowMs: NOW });
  assert.equal(ranked.length, 2);
  const state = ranked.find((r) => r.doc.id === 'state-storage');
  const note = ranked.find((r) => r.doc.id === 'note-wal');
  assert.ok(state.score > note.score);
  assert.ok(Math.abs(state.score / note.score - 2) < 1e-9);
  assert.equal(ranked[0].doc.id, 'state-storage');
});

test("a snapshot's domain is counted once as its title, not again as a tag", () => {
  const body = 'The session store uses WAL mode for concurrent writers.';
  const docs = [
    doc({ id: 'note-storage', layer: 'notes', title: 'storage', tags: [], body, dateMs: NOW }),
    doc({ id: 'state-storage', layer: 'state', title: 'storage', domain: 'storage', tags: [], body, dateMs: NOW }),
  ];
  const ranked = rankDocuments(docs, 'storage WAL', { stateWeight: 2, notesHalfLifeDays: 90, nowMs: NOW });
  const state = ranked.find((r) => r.doc.id === 'state-storage');
  const note = ranked.find((r) => r.doc.id === 'note-storage');
  assert.ok(state.score > note.score);
  assert.ok(Math.abs(state.score / note.score - 2) < 1e-9, 'identical text differs only by the layer multiplier; domain is not double-counted');
});

test('applies exponential note decay from frontmatter time', () => {
  const old = doc({ id: 'note-old', title: 'Deploy checklist', body: 'Rollback cache TTL', dateMs: NOW - 90 * 86400000 });
  const fresh = doc({ id: 'note-fresh', title: 'Deploy checklist', body: 'Rollback cache TTL', dateMs: NOW });
  const decayed = rankDocuments([old, fresh], 'rollback cache', { stateWeight: 2, notesHalfLifeDays: 90, nowMs: NOW });
  assert.equal(decayed[0].doc.id, 'note-fresh');
  assert.ok(Math.abs(decayed[1].score / decayed[0].score - 0.5) < 1e-9);

  const flat = rankDocuments([old, fresh], 'rollback cache', { stateWeight: 2, notesHalfLifeDays: 0, nowMs: NOW });
  assert.equal(flat.length, 2);
  assert.ok(Math.abs(flat[0].score - flat[1].score) < 1e-12);
  assert.equal(flat[0].doc.id, 'note-fresh'); // deterministic id tie-break: fresh < old
});

test('future-dated notes are not boosted above freshly dated ones', () => {
  const a = doc({ id: 'note-a', body: 'same text', dateMs: NOW });
  const b = doc({ id: 'note-b', body: 'same text', dateMs: NOW + 10 * 86400000 });
  const ranked = rankDocuments([a, b], 'same', { stateWeight: 2, notesHalfLifeDays: 30, nowMs: NOW });
  assert.ok(Math.abs(ranked[0].score - ranked[1].score) < 1e-12);
});

test('matches Chinese bigram queries and single-character queries', () => {
  const docs = [
    doc({ id: 'n1', title: '写锁改造', body: '跨进程文件锁与原子写。' }),
    doc({ id: 'n2', title: '部署记录', body: '仅记录无关的发布步骤。' }),
  ];
  const ranked = rankDocuments(docs, '文件锁', { stateWeight: 2, notesHalfLifeDays: 90, nowMs: NOW });
  assert.ok(ranked.length >= 1);
  assert.equal(ranked[0].doc.id, 'n1');
  const single = rankDocuments(docs, '锁', { stateWeight: 2, notesHalfLifeDays: 90, nowMs: NOW });
  assert.deepEqual(single.map((r) => r.doc.id), ['n1']);
});

test('title and tag matches outrank an incidental body mention', () => {
  const titled = doc({ id: 'n-title', title: 'Backpressure guide', tags: ['http'], body: 'A fairly long article about servers and queues.' });
  const bodyOnly = doc({ id: 'n-body', title: 'Misc notes', body: 'backpressure appears once in passing.' });
  const ranked = rankDocuments([titled, bodyOnly], 'backpressure', { stateWeight: 2, notesHalfLifeDays: 90, nowMs: NOW });
  assert.equal(ranked[0].doc.id, 'n-title');
});

test('returns nothing for empty queries or no matches', () => {
  const d = doc({ body: 'alpha beta' });
  assert.deepEqual(rankDocuments([d], '   ', { stateWeight: 2, notesHalfLifeDays: 90, nowMs: NOW }), []);
  assert.deepEqual(rankDocuments([d], 'gamma', { stateWeight: 2, notesHalfLifeDays: 90, nowMs: NOW }), []);
  assert.deepEqual(rankDocuments([], 'alpha', { stateWeight: 2, notesHalfLifeDays: 90, nowMs: NOW }), []);
});

test('snippet centers on the first hit and adds ellipses when clipped', () => {
  const body = `${'前言 '.repeat(40)}文件锁保证写入串行。${'尾注 '.repeat(80)}`;
  const snippet = makeSnippet(body, '文件锁', 60);
  assert.ok(snippet.includes('文件锁'));
  assert.ok(snippet.startsWith('…'));
  assert.ok(snippet.endsWith('…'));
  assert.ok(Array.from(snippet).length <= 62);
  assert.equal(makeSnippet('short text only', 'missing'), 'short text only');
});
