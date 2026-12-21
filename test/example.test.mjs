import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../dist/index.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'field-notes');

test('the shipped field-notes instance loads without warnings and its sources resolve', async () => {
  const warnings = [];
  const store = new MemoryStore({ root: ROOT, warn: (m) => warnings.push(m) });

  const states = await store.memoryList({ layer: 'state' });
  assert.equal(states.warnings, undefined);
  assert.deepEqual(states.items.map((s) => s.id), ['state-memory-system', 'state-script-encoding']);
  for (const state of states.items) {
    assert.equal(state.status, 'active');
    assert.ok(state.size_bytes < 16 * 1024, `${state.id} should stay under the soft size threshold`);
  }

  const notes = await store.memoryList({ layer: 'notes', limit: 100 });
  assert.equal(notes.warnings, undefined);
  assert.equal(notes.count, 12);
  assert.equal(notes.items[0].id, '20261221-183952-snapshot-bloat-60kb', 'newest created first');
  const noteIds = new Set(notes.items.map((n) => n.id));
  for (const state of states.items) {
    for (const source of state.sources) assert.ok(noteIds.has(source), `${state.id} cites missing note ${source}`);
  }

  for (const item of [...states.items, ...notes.items]) {
    const read = await store.memoryRead({ id: item.id });
    assert.ok(read.content.length > 100, `${item.id} has substantive body`);
    assert.equal(read.truncated, false);
    if (read.layer === 'notes') assert.equal(read.deleted, false);
  }

  const core = await store.coreRead();
  assert.equal(core.exists, true);
  assert.equal(core.within_limit, true);
  assert.ok(core.chars > 200 && core.chars < 3000);

  // Mixed-language retrieval works on the real example content.
  const cjk = await store.memorySearch({ query: '快照膨胀' });
  assert.equal(cjk.results[0]?.id, '20261221-183952-snapshot-bloat-60kb');
  assert.equal(cjk.results[0]?.layer, 'notes');
  assert.match(cjk.results[0]?.snippet ?? '', /快照/);

  const bom = await store.memorySearch({ query: 'BOM PowerShell' });
  assert.ok(bom.results.some((r) => r.id === 'state-script-encoding'));
  assert.ok(bom.results.some((r) => r.id === '20261201-211146-ps1-bom-stripped'));

  const tombstone = await store.memorySearch({ query: 'tombstone index', layer: 'state' });
  assert.deepEqual(tombstone.results.map((r) => r.id), ['state-memory-system']);

  assert.deepEqual(warnings, []);
});
