import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FrontmatterError,
  parseDocument,
  serializeDocument,
} from '../dist/index.js';

test('round-trips canonical frontmatter and body', () => {
  const text = serializeDocument(
    { id: '20261221-101500-switch-to-wal', title: 'Switch: session store to WAL', tags: 'storage, sqlite', created: '2026-12-21T10:15:00.000Z', deleted: false },
    '# Heading\n\nBody line.\n',
  );
  assert.match(text, /^---\nid: 20261221-101500-switch-to-wal\n/);
  const parsed = parseDocument(text);
  assert.equal(parsed.data.id, '20261221-101500-switch-to-wal');
  assert.equal(parsed.data.title, 'Switch: session store to WAL');
  assert.equal(parsed.data.tags, 'storage, sqlite');
  assert.equal(parsed.data.deleted, false);
  assert.equal(parsed.body, '# Heading\n\nBody line.');
});

test('handles BOM, CRLF, quoted scalars and escapes', () => {
  const raw = '\uFEFF---\r\ntitle: "Quoted: with # hash"\r\ntag: \'it\'\'s fine\'\r\ncount: 14\r\nflag: true\r\nempty: ""\r\n---\r\n\r\nHello\r\nworld\r\n';
  const parsed = parseDocument(raw);
  assert.equal(parsed.data.title, 'Quoted: with # hash');
  assert.equal(parsed.data.tag, "it's fine");
  assert.equal(parsed.data.count, '14');
  assert.equal(parsed.data.flag, true);
  assert.equal(parsed.data.empty, '');
  assert.equal(parsed.body, 'Hello\nworld');
});

test('serializes ambiguous strings safely and parses them back', () => {
  const tricky = ['true', 'false', 'null', '123', '-3.5', '#not-a-comment', 'a: b', 'Fix bug:', 'trailing ', ' leading', 'x # y', ''];
  for (const value of tricky) {
    const text = serializeDocument({ title: value }, 'body');
    assert.equal(parseDocument(text).data.title, value, `value ${JSON.stringify(value)}`);
    assert.ok(text.includes('title: "'), `expected quoting for ${JSON.stringify(value)}`);
  }
  // Plain values stay unquoted.
  assert.match(serializeDocument({ title: '普通标题 with spaces' }, 'b'), /\ntitle: 普通标题 with spaces\n/);
});

test('rejects malformed frontmatter', () => {
  assert.throws(() => parseDocument('no frontmatter'), FrontmatterError);
  assert.throws(() => parseDocument('---\ntitle: x\n'), FrontmatterError);
  assert.throws(() => parseDocument('---\nnot a pair\n---\nbody'), FrontmatterError);
  assert.throws(() => parseDocument('---\ntitle: "unterminated\n---\n'), FrontmatterError);
  assert.throws(() => parseDocument('---\nnested:\n  key: v\n---\n'), FrontmatterError);
});

test('supports --- closing and ... closing; blank lines in body survive', () => {
  const a = parseDocument('---\nid: x\n---\n\n\nindented\n\nend\n');
  assert.equal(a.body, '\nindented\n\nend');
  const b = parseDocument('---\nid: x\n...\nbody');
  assert.equal(b.data.id, 'x');
  assert.equal(b.body, 'body');
  assert.equal(b.trailingNewline, false);
});
