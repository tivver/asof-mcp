import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError } from './config.js';
import { isErrnoException, MemoryError } from './errors.js';

export interface InitOptions {
  /** Directory to initialize. Resolved to an absolute path. */
  targetDir: string;
  /** Create a blank working root (notes/, state/, starter core.md) instead of the demo memory. */
  empty?: boolean;
  /** Allow a non-empty directory and add only files that do not already exist. Never overwrites. */
  force?: boolean;
}

export interface InitResult {
  root: string;
  template: 'demo' | 'empty';
  created: string[];
  skipped: string[];
}

export const DEFAULT_INIT_DIR = './asof-memory';

export const INIT_USAGE = `Usage:
  asof-mcp init [<dir>] [--empty] [--force]

Create a ready-to-use memory root. <dir> defaults to ${DEFAULT_INIT_DIR}.

Options:
  --empty    Create notes/ and state/ plus a short starter core.md, with no sample content
  --force    Allow a non-empty directory; only add starter files that are missing, never overwrite
  -h, --help Show this help

Without --empty, the bundled field-notes demo is copied in: a starter core.md,
2 example snapshots and 12 example notes. They are ordinary memory files; keep
them as a playground, edit them, or point e.g. a curator at the root and let
it take over. No frontmatter, scripts or dependencies are written outside <dir>.

After init, run the server over MCP:
  npx -y github:tivver/asof-mcp --root <absolute-dir> --mode worker`;

const STARTER_CORE = `# Core rules

Keep this file short: it is loaded into every session.

- Append what happened, what was decided, and what was learned to notes/ as you go.
- Rewrite what is true as of now only from a dedicated curator session.
- Prefer a structural boundary over asking a model to remember a rule.
`;

export type ParsedInit = { kind: 'help' } | { kind: 'run'; options: InitOptions };

export function parseInitArgs(argv: string[]): ParsedInit {
  let target: string | undefined;
  let empty = false;
  let force = false;
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') return { kind: 'help' };
    if (arg === '--empty') {
      empty = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg.startsWith('-')) {
      throw new ConfigError(`Unknown init option: ${arg}`);
    } else if (target === undefined) {
      target = arg;
    } else {
      throw new ConfigError(`init accepts at most one directory (got "${target}" and "${arg}")`);
    }
  }
  return { kind: 'run', options: { targetDir: target ?? DEFAULT_INIT_DIR, empty, force } };
}

function demoSourceRoot(): string {
  // dist/init.js -> package root -> examples/field-notes
  return fileURLToPath(new URL('../examples/field-notes/', import.meta.url));
}

async function listMarkdown(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Initialize a memory root on disk. Safe by default: refuses a non-empty
 * directory unless `force` is set, and never overwrites an existing file.
 */
export async function initMemoryRoot(options: InitOptions): Promise<InitResult> {
  const root = path.resolve(options.targetDir);
  const template: 'demo' | 'empty' = options.empty ? 'empty' : 'demo';
  const created: string[] = [];
  const skipped: string[] = [];

  let existing: import('node:fs').Stats | undefined;
  try {
    existing = await fs.lstat(root);
  } catch (error) {
    if (!(isErrnoException(error) && error.code === 'ENOENT')) {
      throw new MemoryError('IO_ERROR', `Cannot inspect target ${root}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new MemoryError('CONFLICT', `Target exists and is not a regular directory: ${root}`);
    }
    if (!options.force) {
      const entries = await fs.readdir(root);
      if (entries.length > 0) {
        throw new MemoryError(
          'CONFLICT',
          `Target directory is not empty: ${root}. Choose a new directory, or pass --force to add only missing starter files (existing files are never overwritten).`,
        );
      }
    }
  } else {
    try {
      await fs.mkdir(root, { recursive: true });
    } catch (error) {
      throw new MemoryError('IO_ERROR', `Cannot create ${root}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const dir of ['notes', 'state']) {
    const full = path.join(root, dir);
    let stat: import('node:fs').Stats | undefined;
    try {
      stat = await fs.lstat(full);
    } catch (error) {
      if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
    }
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new MemoryError('CONFLICT', `${dir}/ exists but is not a regular directory; refusing to initialize ${root}`);
      }
      continue;
    }
    await fs.mkdir(full);
    created.push(`${dir}/`);
  }

  const writeExclusive = async (rel: string, content: string): Promise<void> => {
    const dest = path.join(root, rel);
    try {
      await fs.writeFile(dest, content, { encoding: 'utf8', flag: 'wx' });
      created.push(rel);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'EEXIST') {
        skipped.push(rel);
        return;
      }
      throw new MemoryError('IO_ERROR', `Cannot write ${rel}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  if (template === 'empty') {
    await writeExclusive('core.md', STARTER_CORE);
    return { root, template, created, skipped };
  }

  let source: string;
  try {
    source = demoSourceRoot();
    const sourceStat = await fs.stat(source);
    if (!sourceStat.isDirectory()) throw new Error('not a directory');
  } catch (error) {
    throw new MemoryError(
      'IO_ERROR',
      `Bundled demo memory is missing at ${source! ?? 'examples/field-notes'}. Use --empty for a blank root, or run from a full checkout.`,
    );
  }

  const relFiles = ['core.md'];
  for (const name of await listMarkdown(path.join(source, 'state'))) relFiles.push(`state/${name}`);
  for (const name of await listMarkdown(path.join(source, 'notes'))) relFiles.push(`notes/${name}`);

  for (const rel of relFiles) {
    const dest = path.join(root, rel);
    try {
      await fs.copyFile(path.join(source, rel), dest, fsConstants.COPYFILE_EXCL);
      created.push(rel);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'EEXIST') {
        skipped.push(rel);
        continue;
      }
      throw new MemoryError('IO_ERROR', `Cannot copy ${rel}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { root, template, created, skipped };
}
