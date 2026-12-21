import path from 'node:path';

export const VERSION = '0.2.0';
export const SERVER_NAME = 'asof-mcp';

export type Mode = 'worker' | 'curator' | 'full';
export const MODES: readonly Mode[] = ['worker', 'curator', 'full'];

export interface AsOfConfig {
  /** Absolute path of the memory root. */
  root: string;
  mode: Mode;
  /** Multiplier applied to snapshot scores in memory_search. */
  stateWeight: number;
  /** Hard character limit for core.md. */
  coreLimit: number;
  /** Half-life in days for note recency decay; 0 disables decay. */
  notesHalfLifeDays: number;
}

export const DEFAULT_STATE_WEIGHT = 2.0;
export const DEFAULT_CORE_LIMIT = 3000;
export const DEFAULT_NOTES_HALF_LIFE_DAYS = 90;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export type ParsedCli = { kind: 'help' } | { kind: 'version' } | { kind: 'run'; config: AsOfConfig };

export const USAGE = `asof-mcp ${VERSION} — as-of-now state snapshots over an append-only Markdown log

Usage:
  asof-mcp init [<dir>] [--empty] [--force]   Create a ready-to-use memory root
  asof-mcp --root <dir> [options]             Run the MCP server over stdio

Options:
  --root <dir>                 Memory root directory (or env ASOF_MEMORY_ROOT)
  --mode <worker|curator|full> Tool surface exposed to the client (default: worker)
  --state-weight <number>      Snapshot score multiplier for search (default: ${DEFAULT_STATE_WEIGHT})
  --core-limit <number>        Hard character limit for core.md (default: ${DEFAULT_CORE_LIMIT})
  --notes-half-life-days <n>   Recency half-life for notes; 0 disables decay (default: ${DEFAULT_NOTES_HALF_LIFE_DAYS})
  -h, --help                   Show this help
  -V, --version                Print version

Modes:
  worker   read + search + memory_append (cannot touch state/ or core.md)
  curator  worker + state_write + memory_delete
  full     curator + core_write (core_read is available in every mode)

Run "asof-mcp init --help" for the initializer. The server speaks MCP over
stdio; logs and warnings go to stderr only.`;

function takeValue(argv: string[], index: number, inline: string | undefined, flag: string): { value: string; next: number } {
  if (inline !== undefined) return { value: inline, next: index };
  const value = argv[index + 1];
  if (value === undefined) throw new ConfigError(`Missing value for ${flag}`);
  return { value, next: index + 1 };
}

function positiveNumber(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new ConfigError(`${flag} must be a finite number greater than 0`);
  return value;
}

/**
 * Parse command-line arguments. Throws ConfigError on invalid input; --help
 * and --version short-circuit and never require a root.
 */
export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ParsedCli {
  let root: string | undefined;
  let mode: string = 'worker';
  let stateWeight = DEFAULT_STATE_WEIGHT;
  let coreLimit = DEFAULT_CORE_LIMIT;
  let notesHalfLifeDays = DEFAULT_NOTES_HALF_LIFE_DAYS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === '-h' || arg === '--help') return { kind: 'help' };
    if (arg === '-V' || arg === '--version') return { kind: 'version' };
    if (!arg.startsWith('--')) throw new ConfigError(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    switch (flag) {
      case '--root': {
        const taken = takeValue(argv, i, inline, flag);
        root = taken.value;
        i = taken.next;
        break;
      }
      case '--mode': {
        const taken = takeValue(argv, i, inline, flag);
        mode = taken.value;
        i = taken.next;
        break;
      }
      case '--state-weight': {
        const taken = takeValue(argv, i, inline, flag);
        stateWeight = positiveNumber(taken.value, flag);
        i = taken.next;
        break;
      }
      case '--core-limit': {
        const taken = takeValue(argv, i, inline, flag);
        coreLimit = positiveNumber(taken.value, flag);
        if (!Number.isInteger(coreLimit)) throw new ConfigError(`${flag} must be an integer`);
        i = taken.next;
        break;
      }
      case '--notes-half-life-days': {
        const taken = takeValue(argv, i, inline, flag);
        notesHalfLifeDays = Number(taken.value);
        if (!Number.isFinite(notesHalfLifeDays) || notesHalfLifeDays < 0) {
          throw new ConfigError(`${flag} must be a finite number >= 0`);
        }
        i = taken.next;
        break;
      }
      default:
        throw new ConfigError(`Unknown option: ${flag}`);
    }
  }

  if (!MODES.includes(mode as Mode)) {
    throw new ConfigError(`--mode must be one of ${MODES.join(', ')} (got "${mode}")`);
  }
  const rawRoot = root ?? env.ASOF_MEMORY_ROOT;
  if (rawRoot === undefined || rawRoot.trim() === '') {
    throw new ConfigError('A memory root is required: pass --root <dir> or set ASOF_MEMORY_ROOT');
  }
  return {
    kind: 'run',
    config: {
      root: pathResolve(rawRoot),
      mode: mode as Mode,
      stateWeight,
      coreLimit,
      notesHalfLifeDays,
    },
  };
}

function pathResolve(input: string): string {
  return path.resolve(input);
}
