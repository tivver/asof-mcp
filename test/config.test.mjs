import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConfigError, parseCliArgs } from '../dist/index.js';

test('defaults: worker mode, state weight 2, core limit 3000, 90-day half-life', () => {
  const parsed = parseCliArgs(['--root', 'relative/memory'], {});
  assert.equal(parsed.kind, 'run');
  assert.deepEqual(parsed.config, {
    root: path.resolve('relative/memory'),
    mode: 'worker',
    stateWeight: 2,
    coreLimit: 3000,
    notesHalfLifeDays: 90,
  });
});

test('all flags parse, including --flag=value form', () => {
  const parsed = parseCliArgs(
    ['--root', 'C:\\data with spaces\\memory', '--mode=curator', '--state-weight', '3.5', '--core-limit=1200', '--notes-half-life-days', '0'],
    {},
  );
  assert.equal(parsed.kind, 'run');
  assert.equal(parsed.config.mode, 'curator');
  assert.equal(parsed.config.stateWeight, 3.5);
  assert.equal(parsed.config.coreLimit, 1200);
  assert.equal(parsed.config.notesHalfLifeDays, 0);
  assert.equal(parsed.config.root, path.resolve('C:\\data with spaces\\memory'));
});

test('ASOF_MEMORY_ROOT is used when --root is absent; --root wins when both exist', () => {
  const env = { ASOF_MEMORY_ROOT: path.resolve('from-env') };
  const fromEnv = parseCliArgs([], env);
  assert.equal(fromEnv.kind, 'run');
  assert.equal(fromEnv.config.root, path.resolve('from-env'));
  const both = parseCliArgs(['--root', 'from-flag'], env);
  assert.equal(both.kind, 'run');
  assert.equal(both.config.root, path.resolve('from-flag'));
});

test('help and version short-circuit without requiring a root', () => {
  assert.deepEqual(parseCliArgs(['--help'], {}), { kind: 'help' });
  assert.deepEqual(parseCliArgs(['-h'], {}), { kind: 'help' });
  assert.deepEqual(parseCliArgs(['--version'], {}), { kind: 'version' });
  assert.deepEqual(parseCliArgs(['-V'], {}), { kind: 'version' });
});

test('invalid configuration is rejected explicitly', () => {
  const cases = [
    [],
    ['--root'],
    ['--root', '  '],
    ['--root', 'x', '--mode', 'admin'],
    ['--root', 'x', '--state-weight', '0'],
    ['--root', 'x', '--state-weight', 'abc'],
    ['--root', 'x', '--state-weight', '-1'],
    ['--root', 'x', '--core-limit', '1.5'],
    ['--root', 'x', '--core-limit', '0'],
    ['--root', 'x', '--notes-half-life-days', '-2'],
    ['--root', 'x', '--notes-half-life-days'],
    ['--root', 'x', '--bogus'],
    ['positional'],
  ];
  for (const argv of cases) {
    assert.throws(() => parseCliArgs(argv, {}), (error) => error instanceof ConfigError, `argv ${JSON.stringify(argv)}`);
  }
});
