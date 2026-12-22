import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CURATOR_PROMPT_TEXT, MemoryStore, promptsForMode, renderPrompt } from '../dist/index.js';
import { makeClock, makeTempRoot, removeTempRoot } from '../testkit/helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'dist', 'cli.js');

test('embedded curator prompt is the verbatim fenced block of docs/CURATOR_PROMPT.md', async () => {
  const doc = await fs.readFile(path.join(HERE, '..', 'docs', 'CURATOR_PROMPT.md'), 'utf8');
  const match = /```text\n([\s\S]*?)\n```\n/.exec(doc.replace(/\r\n/g, '\n'));
  assert.ok(match, 'the document still has a ```text block');
  assert.equal(CURATOR_PROMPT_TEXT, match[1], 'edit docs/CURATOR_PROMPT.md and src/prompts.ts together');
});

test('prompts are filtered by mode like tools', () => {
  assert.deepEqual(promptsForMode('worker').map((p) => p.name), ['asof_worker']);
  assert.deepEqual(promptsForMode('curator').map((p) => p.name), ['asof_worker', 'asof_curate']);
  assert.deepEqual(promptsForMode('full').map((p) => p.name), ['asof_worker', 'asof_curate']);
  assert.throws(() => renderPrompt('worker', 'asof_curate', {}), (error) => error.code === 'NOT_FOUND');
});

test('curator prompt drops the placeholder line without arguments and fills it with them', () => {
  const bare = renderPrompt('curator', 'asof_curate', {});
  assert.doesNotMatch(bare, /Optional context/);
  assert.doesNotMatch(bare, /\n{3,}/);
  assert.match(bare, /state_write/);

  const filled = renderPrompt('curator', 'asof_curate', { project: 'a billing API', since: '2026-12-01' });
  assert.match(filled, /^Context: The project is: a billing API\. This run covers notes added since the last curation on 2026-12-01/m);
  assert.doesNotMatch(filled, /Optional context/);
});

test('memory_list since keeps only notes created strictly after it and leaves snapshots alone', async () => {
  const root = await makeTempRoot('asof-since');
  try {
    const clock = makeClock('2026-12-01T10:00:00.000Z');
    const store = new MemoryStore({ root, mode: 'curator', now: clock.now });
    const first = await store.memoryAppend({ title: 'Before snapshot', content: 'old' });
    clock.set('2026-12-02T10:00:00.000Z');
    const snap = await store.stateWrite({ domain: 'billing', content: 'current truth', sources: [first.id] });
    clock.set('2026-12-03T10:00:00.000Z');
    const later = await store.memoryAppend({ title: 'After snapshot', content: 'new' });

    const notes = await store.memoryList({ layer: 'notes', since: snap.verified_at });
    assert.deepEqual(notes.items.map((i) => i.id), [later.id]);
    assert.equal(notes.since, snap.verified_at);

    // Strictly later: a note created exactly at `since` is excluded.
    const exact = await store.memoryList({ layer: 'notes', since: later.created });
    assert.equal(exact.count, 0);

    const all = await store.memoryList({ layer: 'all', since: snap.verified_at });
    assert.deepEqual(all.items.map((i) => i.id), ['state-billing', later.id]);

    const unfiltered = await store.memoryList({ layer: 'notes' });
    assert.equal(unfiltered.since, undefined);
    assert.equal(unfiltered.count, 2);

    await assert.rejects(() => store.memoryList({ layer: 'notes', since: 'not a date' }), (error) => error.code === 'INVALID_ARGUMENT');
  } finally {
    await removeTempRoot(root);
  }
});

test('prompts and since work over a real stdio client', async () => {
  const root = await makeTempRoot('asof-prompts');
  const connect = async (mode) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, '--root', root, '--mode', mode], stderr: 'pipe' });
    const client = new Client({ name: 'asof-mcp-test', version: '0.2.0' });
    await client.connect(transport);
    return client;
  };
  const clients = [];
  try {
    const worker = await connect('worker');
    clients.push(worker);
    assert.deepEqual((await worker.listPrompts()).prompts.map((p) => p.name), ['asof_worker']);
    const guide = await worker.getPrompt({ name: 'asof_worker' });
    assert.equal(guide.messages[0].role, 'user');
    assert.match(guide.messages[0].content.text, /memory_append/);
    await assert.rejects(() => worker.getPrompt({ name: 'asof_curate' }), /not available in worker mode/);

    await worker.callTool({ name: 'memory_append', arguments: { title: 'Logged', content: 'something durable' } });
    const listed = await worker.callTool({ name: 'memory_list', arguments: { layer: 'notes', since: '2000-01-01T00:00:00Z' } });
    assert.notEqual(listed.isError, true);
    assert.equal(listed.structuredContent.count, 1);
    assert.equal(listed.structuredContent.since, '2000-01-01T00:00:00.000Z');

    const curator = await connect('curator');
    clients.push(curator);
    const listedPrompts = (await curator.listPrompts()).prompts;
    assert.deepEqual(listedPrompts.map((p) => p.name), ['asof_worker', 'asof_curate']);
    assert.deepEqual(listedPrompts[1].arguments.map((a) => a.name), ['project', 'since']);
    const curate = await curator.getPrompt({ name: 'asof_curate', arguments: { since: '2026-12-01' } });
    assert.match(curate.messages[0].content.text, /You are the memory curator/);
    assert.match(curate.messages[0].content.text, /since the last curation on 2026-12-01/);
  } finally {
    for (const client of clients) await client.close().catch(() => undefined);
    await removeTempRoot(root);
  }
});
