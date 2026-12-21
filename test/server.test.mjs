import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { toolNamesForMode } from '../dist/index.js';
import { makeTempRoot, removeTempRoot } from '../testkit/helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'dist', 'cli.js');

function parseText(result) {
  return JSON.parse(result.content[0].text);
}

async function connect(root, mode, extraArgs = [], env = undefined) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, '--root', root, '--mode', mode, ...extraArgs],
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'asof-mcp-test', version: '0.2.0' });
  await client.connect(transport);
  return { client, transport };
}

test('tool tables are filtered by mode before registration', () => {
  assert.deepEqual(toolNamesForMode('worker'), ['memory_search', 'memory_read', 'memory_list', 'memory_append', 'core_read']);
  assert.deepEqual(toolNamesForMode('curator'), ['memory_search', 'memory_read', 'memory_list', 'memory_append', 'state_write', 'memory_delete', 'core_read']);
  assert.deepEqual(toolNamesForMode('full'), ['memory_search', 'memory_read', 'memory_list', 'memory_append', 'state_write', 'memory_delete', 'core_read', 'core_write']);
});

test('worker cannot even call state_write, memory_delete or core_write', async () => {
  const root = await makeTempRoot('asof-mcp-worker');
  let conn;
  try {
    conn = await connect(root, 'worker');
    const { client } = conn;
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((t) => t.name), toolNamesForMode('worker'));
    assert.ok(listed.tools.every((t) => typeof t.description === 'string' && t.description.length > 20));
    assert.equal(listed.tools.find((t) => t.name === 'memory_append').annotations.readOnlyHint, false);
    assert.equal(listed.tools.find((t) => t.name === 'memory_search').annotations.readOnlyHint, true);

    for (const [name, args] of [
      ['state_write', { domain: 'hack', content: 'should not land' }],
      ['memory_delete', { id: 'whatever', reason: 'nope' }],
      ['core_write', { content: 'should not land' }],
      ['nonexistent_tool', {}],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true, `${name} must be refused`);
      assert.equal(parseText(result).error.code, 'TOOL_NOT_AVAILABLE');
    }
    // Nothing was created by the refused mutations.
    const fs = await import('node:fs/promises');
    await assert.rejects(() => fs.access(path.join(root, 'state')), { code: 'ENOENT' });
    await assert.rejects(() => fs.access(path.join(root, 'core.md')), { code: 'ENOENT' });

    const bad = await client.callTool({ name: 'memory_search', arguments: { query: '   ' } });
    assert.equal(bad.isError, true);
    assert.equal(parseText(bad).error.code, 'INVALID_ARGUMENT');

    const ok = await client.callTool({ name: 'memory_append', arguments: { title: 'Worker survives', content: 'Only the log is writable here.', tags: ['#mode'] } });
    assert.notEqual(ok.isError, true);
    assert.equal(ok.structuredContent.layer, 'notes');
    assert.deepEqual(ok.structuredContent.tags, ['mode']);
    assert.equal(parseText(ok).id, ok.structuredContent.id);

    const core = await client.callTool({ name: 'core_read', arguments: {} });
    assert.equal(parseText(core).exists, false);
  } finally {
    await conn?.client.close();
    await removeTempRoot(root);
  }
});

test('curator can write snapshots and tombstone notes but not write core.md', async () => {
  const root = await makeTempRoot('asof-mcp-curator');
  let conn;
  try {
    conn = await connect(root, 'curator');
    const { client } = conn;
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((t) => t.name), toolNamesForMode('curator'));

    const note = parseText(await client.callTool({ name: 'memory_append', arguments: { title: 'Incident note', content: 'Rollback cache TTL was wrong.', slug: 'incident' } }));
    const written = await client.callTool({
      name: 'state_write',
      arguments: { domain: 'backend-api', content: '# Backend API\n\nWAL mode is enabled.', sources: [note.id], status: 'active', verified_at: '2026-12-21T18:00:00Z' },
    });
    assert.notEqual(written.isError, true);
    assert.equal(written.structuredContent.id, 'state-backend-api');
    assert.equal(written.structuredContent.verified_at, '2026-12-21T18:00:00.000Z');

    const search = parseText(await client.callTool({ name: 'memory_search', arguments: { query: 'WAL' } }));
    assert.equal(search.count, 1);
    assert.equal(search.results[0].id, 'state-backend-api');
    const noteHits = parseText(await client.callTool({ name: 'memory_search', arguments: { query: 'rollback cache', layer: 'notes' } }));
    assert.deepEqual(noteHits.results.map((r) => r.id), [note.id]);

    const tomb = await client.callTool({ name: 'memory_delete', arguments: { id: note.id, reason: 'mistaken entry' } });
    assert.equal(tomb.structuredContent.deleted, true);
    assert.equal(tomb.structuredContent.already_deleted, false);
    const after = parseText(await client.callTool({ name: 'memory_search', arguments: { query: 'rollback cache' } }));
    assert.equal(after.count, 0);

    const denied = await client.callTool({ name: 'core_write', arguments: { content: 'not allowed' } });
    assert.equal(denied.isError, true);
    assert.equal(parseText(denied).error.code, 'TOOL_NOT_AVAILABLE');
  } finally {
    await conn?.client.close();
    await removeTempRoot(root);
  }
});

test('full mode adds core_write with the hard limit, and resources serve the frozen index', async () => {
  const root = await makeTempRoot('asof-mcp-full');
  let conn;
  try {
    conn = await connect(root, 'full', ['--core-limit', '12']);
    const { client } = conn;
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((t) => t.name), toolNamesForMode('full'));

    const resources = await client.listResources();
    assert.deepEqual(resources.resources.map((r) => r.uri), ['asof://state-index', 'asof://core']);
    const emptyCore = await client.readResource({ uri: 'asof://core' });
    assert.equal(emptyCore.contents[0].text, '');

    const tooLong = await client.callTool({ name: 'core_write', arguments: { content: '规则一二三四五六七八九十甲乙' } });
    assert.equal(tooLong.isError, true);
    assert.equal(parseText(tooLong).error.code, 'LIMIT_EXCEEDED');
    const okCore = await client.callTool({ name: 'core_write', arguments: { content: '规则一二三' } });
    assert.equal(okCore.structuredContent.chars, 5);
    const coreResource = await client.readResource({ uri: 'asof://core' });
    assert.equal(coreResource.contents[0].text, '规则一二三');

    await client.callTool({ name: 'state_write', arguments: { domain: 'storage', content: 'WAL is on.', verified_at: '2026-12-20T00:00:00Z' } });
    await client.callTool({ name: 'state_write', arguments: { domain: 'network', content: 'Retries are bounded.', verified_at: '2026-12-21T00:00:00Z' } });
    const index = await client.readResource({ uri: 'asof://state-index' });
    assert.equal(index.contents[0].mimeType, 'application/json');
    const payload = JSON.parse(index.contents[0].text);
    assert.deepEqual(payload.snapshots.map((s) => s.id), ['state-network', 'state-storage']);
    assert.equal(payload.snapshots[0].verified_at, '2026-12-21T00:00:00.000Z');
    assert.equal(payload.snapshots[0].status, 'active');

    const listedStates = parseText(await client.callTool({ name: 'memory_list', arguments: { layer: 'state' } }));
    assert.deepEqual(listedStates.items, payload.snapshots);
    await assert.rejects(() => client.readResource({ uri: 'asof://nope' }), /Unknown resource/);
  } finally {
    await conn?.client.close();
    await removeTempRoot(root);
  }
});

test('worker → curator handoff works over real stdio processes', async () => {
  const root = await makeTempRoot('asof-mcp-e2e');
  let worker;
  let curator;
  try {
    worker = await connect(root, 'worker');
    const appended = parseText(await worker.client.callTool({
      name: 'memory_append',
      arguments: {
        title: 'Switch session store to WAL',
        content: 'We switched the session store to WAL after lock contention. Old rollback journals are kept for one release.',
        tags: ['storage', 'sqlite', 'concurrency'],
      },
    }));
    assert.match(appended.id, /^\d{8}-\d{6}-switch-session-store-to-wal$/);
    const seen = parseText(await worker.client.callTool({ name: 'memory_search', arguments: { query: 'WAL lock contention' } }));
    assert.equal(seen.results[0].id, appended.id);
    const read = parseText(await worker.client.callTool({ name: 'memory_read', arguments: { id: appended.id, length: 30 } }));
    assert.equal(read.truncated, true);
    assert.equal(read.returned_chars, 30);
    const rest = parseText(await worker.client.callTool({ name: 'memory_read', arguments: { id: appended.id, offset: 30 } }));
    assert.equal(rest.truncated, false);
    assert.equal(read.content + rest.content, 'We switched the session store to WAL after lock contention. Old rollback journals are kept for one release.');
    await worker.client.close();
    worker = undefined;

    // Second process: the curator sees what the worker appended and rewrites current truth.
    curator = await connect(root, 'curator');
    const notes = parseText(await curator.client.callTool({ name: 'memory_list', arguments: { layer: 'notes' } }));
    assert.deepEqual(notes.items.map((n) => n.id), [appended.id]);
    const written = parseText(await curator.client.callTool({
      name: 'state_write',
      arguments: {
        domain: 'storage',
        content: 'Session storage runs in WAL mode. Rollback journals are kept for one release; lock contention was the trigger for the switch.',
        sources: [appended.id],
        verified_at: '2026-12-21T19:00:00+08:00',
      },
    }));
    assert.equal(written.id, 'state-storage');
    const hits = parseText(await curator.client.callTool({ name: 'memory_search', arguments: { query: 'WAL lock', limit: 2 } }));
    assert.equal(hits.count, 2);
    assert.equal(hits.results[0].id, 'state-storage');
    assert.equal(hits.results[0].layer, 'state');
    assert.ok(hits.results[1].score < hits.results[0].score);
  } finally {
    await worker?.client.close();
    await curator?.client.close();
    await removeTempRoot(root);
  }
});

test('CLI help, version and usage errors have clean exit codes', () => {
  const env = { ...process.env };
  delete env.ASOF_MEMORY_ROOT;
  const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /asof-mcp init \[<dir>\]/);
  assert.match(help.stdout, /asof-mcp --root <dir>/);
  assert.equal(help.stderr, '');

  const version = spawnSync(process.execPath, [CLI, '--version'], { encoding: 'utf8', env });
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), '0.2.0');

  const missing = spawnSync(process.execPath, [CLI], { encoding: 'utf8', env });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /memory root is required/i);
  assert.match(missing.stderr, /Usage:/);

  const badMode = spawnSync(process.execPath, [CLI, '--root', 'x', '--mode', 'admin'], { encoding: 'utf8', env });
  assert.equal(badMode.status, 2);
  assert.match(badMode.stderr, /--mode must be one of/);

  const unknown = spawnSync(process.execPath, [CLI, '--root', 'x', '--wat'], { encoding: 'utf8', env });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown option: --wat/);
});
