import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { AsOfConfig, Mode } from './config.js';
import {
  DEFAULT_CORE_LIMIT,
  DEFAULT_NOTES_HALF_LIFE_DAYS,
  DEFAULT_STATE_WEIGHT,
} from './config.js';
import { isErrnoException, MemoryError } from './errors.js';
import type { FieldValue, Frontmatter } from './frontmatter.js';
import {
  asBoolean,
  asString,
  FrontmatterError,
  parseDocument,
  serializeDocument,
} from './frontmatter.js';
import { tempPathFor, withFileLock } from './lock.js';
import type { Layer, SearchDocument } from './search.js';
import { makeSnippet, rankDocuments } from './search.js';

export const AUDIT_FILE = 'audit.jsonl';
export const STATE_WARN_BYTES = 16 * 1024;
export const LOCK_FILE = '.asof.lock';
export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
export const DEFAULT_STALE_LOCK_MS = 30_000;

const DOMAIN_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

export interface StoreOptions extends Partial<AsOfConfig> {
  root: string;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  /** Sink for parse warnings (stderr in the CLI). Tools also return warnings. */
  warn?: (message: string) => void;
  lockTimeoutMs?: number;
  staleLockMs?: number;
}

export interface Warning {
  file: string;
  message: string;
}

export interface NoteRecord {
  id: string;
  title: string;
  tags: string[];
  created: string;
  createdMs: number;
  deleted: boolean;
  deletedAt?: string;
  deletedReason?: string;
  body: string;
  sizeBytes: number;
}

export interface StateRecord {
  id: string;
  domain: string;
  status: string;
  verifiedAt: string;
  verifiedMs: number;
  sources: string[];
  body: string;
  sizeBytes: number;
}

export interface AppendInput {
  title: string;
  content: string;
  tags?: string[];
  slug?: string;
}

export interface AppendResult {
  id: string;
  layer: 'notes';
  title: string;
  tags: string[];
  created: string;
  bytes: number;
}

export interface StateWriteInput {
  domain: string;
  content: string;
  sources?: string[];
  status?: string;
  verified_at?: string;
}

export interface StateWriteResult {
  id: string;
  layer: 'state';
  domain: string;
  status: string;
  verified_at: string;
  sources: string[];
  chars: number;
  bytes: number;
  warning?: string;
}

export interface DeleteResult {
  id: string;
  layer: 'notes';
  deleted: true;
  already_deleted: boolean;
  deleted_at: string;
}

export interface SearchInput {
  query: string;
  limit?: number;
  layer?: 'all' | Layer;
}

export interface SearchHit {
  id: string;
  layer: Layer;
  title: string;
  domain?: string;
  tags?: string[];
  date: string;
  score: number;
  snippet: string;
}

export interface SearchResult {
  query: string;
  layer: 'all' | Layer;
  count: number;
  results: SearchHit[];
  warnings?: Warning[];
}

export interface ReadInput {
  id: string;
  offset?: number;
  length?: number;
}

export interface ReadResult {
  id: string;
  layer: Layer;
  title?: string;
  domain?: string;
  tags?: string[];
  created?: string;
  status?: string;
  verified_at?: string;
  sources?: string[];
  deleted?: boolean;
  deleted_at?: string;
  deleted_reason?: string;
  offset: number;
  total_chars: number;
  returned_chars: number;
  next_offset: number | null;
  truncated: boolean;
  content: string;
}

export interface StateSummary {
  id: string;
  layer: 'state';
  domain: string;
  status: string;
  verified_at: string;
  sources: string[];
  size_bytes: number;
}

export interface NoteSummary {
  id: string;
  layer: 'notes';
  title: string;
  tags: string[];
  created: string;
  size_bytes: number;
}

export interface ListInput {
  layer?: 'state' | 'notes' | 'all';
  limit?: number;
}

export type ListItem = StateSummary | NoteSummary;

export interface ListResult {
  layer: 'state' | 'notes' | 'all';
  count: number;
  items: ListItem[];
  warnings?: Warning[];
}

export interface CoreReadResult {
  exists: boolean;
  content: string;
  chars: number;
  limit: number;
  within_limit: boolean;
}

export interface CoreWriteResult {
  chars: number;
  limit: number;
  bytes: number;
}

function charCount(text: string): number {
  return Array.from(text).length;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/** Local-time timestamp used in generated note IDs, e.g. 20261221-211530. */
export function formatLocalStamp(date: Date): string {
  return (
    `${pad(date.getFullYear(), 4)}${pad(date.getMonth() + 1, 2)}${pad(date.getDate(), 2)}` +
    `-${pad(date.getHours(), 2)}${pad(date.getMinutes(), 2)}${pad(date.getSeconds(), 2)}`
  );
}

export function slugifyTitle(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug === '' ? 'note' : slug;
}

/** Trim, drop a leading "#", reject separators that would corrupt the flat frontmatter. */
export function normalizeTags(input: unknown): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new MemoryError('INVALID_ARGUMENT', 'tags must be an array of strings');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') throw new MemoryError('INVALID_ARGUMENT', 'tags must contain only strings');
    let tag = raw.trim();
    while (tag.startsWith('#')) tag = tag.slice(1).trim();
    if (tag === '') continue;
    if (/[,\r\n]/.test(tag)) {
      throw new MemoryError('INVALID_ARGUMENT', `Tag "${raw}" contains a comma or newline, which the frontmatter list format cannot represent`);
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

function normalizeReferences(input: unknown, field: string): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new MemoryError('INVALID_ARGUMENT', `${field} must be an array of strings`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') throw new MemoryError('INVALID_ARGUMENT', `${field} must contain only strings`);
    const item = raw.trim();
    if (item === '') continue;
    if (/[,\r\n]/.test(item)) {
      throw new MemoryError('INVALID_ARGUMENT', `${field} entry "${raw}" contains a comma or newline`);
    }
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function normalizeDomain(input: unknown): string {
  if (typeof input !== 'string' || !DOMAIN_PATTERN.test(input)) {
    throw new MemoryError(
      'INVALID_ARGUMENT',
      'domain must be a lowercase slug (a-z, 0-9, hyphens), 1-64 characters, starting with a letter or digit',
    );
  }
  return input;
}

function validateId(id: unknown): string {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    throw new MemoryError('INVALID_ARGUMENT', 'id must be an exact note id or state-<domain> id');
  }
  return id;
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function parseCommaList(value: FieldValue | undefined, field: string): string[] {
  if (value === undefined || value === null || value === '') return [];
  if (typeof value !== 'string') throw new FrontmatterError(`${field} must be a comma-separated string`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of value.split(',')) {
    const item = part.trim().replace(/^#+/, '').trim();
    if (item === '') continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function parseTime(
  value: string | undefined,
  field: string,
  makeError: (message: string) => Error = (message) => new FrontmatterError(message),
): { iso: string; ms: number } {
  if (value === undefined || value.trim() === '') throw makeError(`${field} is required`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw makeError(`${field} is not a valid timestamp: ${value}`);
  return { iso: new Date(ms).toISOString(), ms };
}

function normalizeBody(raw: unknown, field: string): string {
  if (typeof raw !== 'string') throw new MemoryError('INVALID_ARGUMENT', `${field} must be a string`);
  return raw.replace(/\r\n?/g, '\n').trim();
}

function parseNote(stem: string, raw: string): NoteRecord {
  const parsed = parseDocument(raw);
  const data = parsed.data;
  const id = asString(data.id);
  if (id === undefined || id.trim() === '') throw new FrontmatterError('Missing required field "id"');
  if (id !== stem) throw new FrontmatterError(`Frontmatter id "${id}" does not match filename "${stem}"`);
  const title = asString(data.title)?.trim();
  if (title === undefined || title === '') throw new FrontmatterError('Missing required field "title"');
  const createdRaw = asString(data.created);
  const created = parseTime(createdRaw, 'created');
  const deletedValue = data.deleted;
  const deleted = deletedValue === undefined ? false : asBoolean(deletedValue);
  if (deleted === undefined) throw new FrontmatterError('Field "deleted" must be true or false');
  const record: NoteRecord = {
    id,
    title,
    tags: parseCommaList(data.tags, 'tags'),
    created: created.iso,
    createdMs: created.ms,
    deleted,
    body: parsed.body,
    sizeBytes: Buffer.byteLength(raw, 'utf8'),
  };
  const deletedAt = asString(data.deleted_at);
  if (deletedAt !== undefined) record.deletedAt = deletedAt;
  const deletedReason = asString(data.deleted_reason);
  if (deletedReason !== undefined) record.deletedReason = deletedReason;
  return record;
}

function parseState(stem: string, raw: string): StateRecord {
  const parsed = parseDocument(raw);
  const data = parsed.data;
  if (data.layer !== 'state') throw new FrontmatterError('Snapshot must declare "layer: state"');
  const domain = asString(data.domain);
  if (domain === undefined || !DOMAIN_PATTERN.test(domain)) {
    throw new FrontmatterError('Snapshot must declare a valid "domain"');
  }
  if (domain !== stem) throw new FrontmatterError(`Frontmatter domain "${domain}" does not match filename "${stem}"`);
  const status = asString(data.status)?.trim();
  if (status === undefined || status === '') throw new FrontmatterError('Missing required field "status"');
  const verified = parseTime(asString(data.verified_at), 'verified_at');
  return {
    id: `state-${domain}`,
    domain,
    status,
    verifiedAt: verified.iso,
    verifiedMs: verified.ms,
    sources: parseCommaList(data.sources, 'sources'),
    body: parsed.body,
    sizeBytes: Buffer.byteLength(raw, 'utf8'),
  };
}

function ioMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * File-backed two-layer memory store. All mutations are serialized through a
 * root-level lock file and land atomically (temp file → fsync → rename).
 */
export class MemoryStore {
  readonly config: AsOfConfig;
  readonly notesDir: string;
  readonly stateDir: string;
  readonly corePath: string;
  readonly auditPath: string;
  readonly lockPath: string;
  private readonly clock: () => Date;
  private readonly warnSink: ((message: string) => void) | undefined;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;

  constructor(options: StoreOptions) {
    this.config = {
      root: path.resolve(options.root),
      mode: options.mode ?? 'worker',
      stateWeight: options.stateWeight ?? DEFAULT_STATE_WEIGHT,
      coreLimit: options.coreLimit ?? DEFAULT_CORE_LIMIT,
      notesHalfLifeDays: options.notesHalfLifeDays ?? DEFAULT_NOTES_HALF_LIFE_DAYS,
    };
    this.notesDir = path.join(this.config.root, 'notes');
    this.stateDir = path.join(this.config.root, 'state');
    this.corePath = path.join(this.config.root, 'core.md');
    this.auditPath = path.join(this.config.root, AUDIT_FILE);
    this.lockPath = path.join(this.config.root, LOCK_FILE);
    this.clock = options.now ?? (() => new Date());
    this.warnSink = options.warn;
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  }

  get mode(): Mode {
    return this.config.mode;
  }

  private now(): Date {
    return this.clock();
  }

  private warn(file: string, message: string, warnings: Warning[]): void {
    warnings.push({ file, message });
    this.warnSink?.(`[asof-mcp] skipped ${file}: ${message}`);
  }

  private async ensureRoot(): Promise<void> {
    try {
      await fs.mkdir(this.config.root, { recursive: true });
    } catch (error) {
      throw new MemoryError('IO_ERROR', `Cannot create memory root: ${ioMessage(error)}`);
    }
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    return withFileLock(this.lockPath, { timeoutMs: this.lockTimeoutMs, staleMs: this.staleLockMs }, fn);
  }

  private async atomicWrite(target: string, content: string): Promise<void> {
    const tmp = tempPathFor(target);
    let handle: FileHandle | undefined;
    try {
      handle = await fs.open(tmp, 'wx', 0o600);
      await handle.writeFile(content, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(tmp, target);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.unlink(tmp).catch(() => undefined);
      throw new MemoryError('IO_ERROR', `Atomic write failed for ${path.basename(target)}: ${ioMessage(error)}`);
    }
    // Directory fsync makes the rename durable on POSIX. Windows cannot open a
    // directory as a file, so failure here is ignored on purpose.
    try {
      const dirHandle = await fs.open(path.dirname(target), 'r');
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch {
      /* best effort */
    }
  }

  private async appendAudit(entry: Record<string, unknown>): Promise<void> {
    const line = `${JSON.stringify({ ts: this.now().toISOString(), ...entry })}\n`;
    try {
      await fs.appendFile(this.auditPath, line, 'utf8');
    } catch (error) {
      throw new MemoryError('IO_ERROR', `Cannot append audit log: ${ioMessage(error)}`);
    }
  }

  private async listDirectory(dir: string, label: string): Promise<import('node:fs').Dirent[]> {
    try {
      return await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      // Only a missing directory means "empty". Anything else is surfaced.
      if (isErrnoException(error) && error.code === 'ENOENT') return [];
      throw new MemoryError('IO_ERROR', `Cannot read ${label} directory: ${ioMessage(error)}`);
    }
  }

  async loadNotes(): Promise<{ records: NoteRecord[]; warnings: Warning[] }> {
    const warnings: Warning[] = [];
    const entries = (await this.listDirectory(this.notesDir, 'notes'))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const records: NoteRecord[] = [];
    for (const entry of entries) {
      const rel = `notes/${entry.name}`;
      let raw: string;
      try {
        raw = await fs.readFile(path.join(this.notesDir, entry.name), 'utf8');
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') {
          this.warn(rel, 'File disappeared while indexing', warnings);
          continue;
        }
        throw new MemoryError('IO_ERROR', `Cannot read ${rel}: ${ioMessage(error)}`);
      }
      try {
        records.push(parseNote(entry.name.slice(0, -3), raw));
      } catch (error) {
        if (error instanceof FrontmatterError) this.warn(rel, error.message, warnings);
        else throw error;
      }
    }
    return { records, warnings };
  }

  async loadStates(): Promise<{ records: StateRecord[]; warnings: Warning[] }> {
    const warnings: Warning[] = [];
    const entries = (await this.listDirectory(this.stateDir, 'state'))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const records: StateRecord[] = [];
    for (const entry of entries) {
      const rel = `state/${entry.name}`;
      let raw: string;
      try {
        raw = await fs.readFile(path.join(this.stateDir, entry.name), 'utf8');
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') {
          this.warn(rel, 'File disappeared while indexing', warnings);
          continue;
        }
        throw new MemoryError('IO_ERROR', `Cannot read ${rel}: ${ioMessage(error)}`);
      }
      try {
        records.push(parseState(entry.name.slice(0, -3), raw));
      } catch (error) {
        if (error instanceof FrontmatterError) this.warn(rel, error.message, warnings);
        else throw error;
      }
    }
    records.sort((a, b) => (b.verifiedMs - a.verifiedMs) || (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));
    return { records, warnings };
  }

  private stateSummary(record: StateRecord): StateSummary {
    return {
      id: record.id,
      layer: 'state',
      domain: record.domain,
      status: record.status,
      verified_at: record.verifiedAt,
      sources: record.sources,
      size_bytes: record.sizeBytes,
    };
  }

  private noteSummary(record: NoteRecord): NoteSummary {
    return {
      id: record.id,
      layer: 'notes',
      title: record.title,
      tags: record.tags,
      created: record.created,
      size_bytes: record.sizeBytes,
    };
  }

  // ---------------------------------------------------------------- reads

  async memoryList(input: ListInput = {}): Promise<ListResult> {
    const layer = input.layer ?? 'state';
    if (layer !== 'state' && layer !== 'notes' && layer !== 'all') {
      throw new MemoryError('INVALID_ARGUMENT', 'layer must be one of: state, notes, all');
    }
    const limit = input.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new MemoryError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 1000');
    }
    const items: ListItem[] = [];
    const warnings: Warning[] = [];
    if (layer === 'state' || layer === 'all') {
      const { records, warnings: w } = await this.loadStates();
      warnings.push(...w);
      for (const record of records) items.push(this.stateSummary(record));
    }
    if (layer === 'notes' || layer === 'all') {
      const { records, warnings: w } = await this.loadNotes();
      warnings.push(...w);
      const live = records
        .filter((record) => !record.deleted)
        .sort((a, b) => (b.createdMs - a.createdMs) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, limit);
      for (const record of live) items.push(this.noteSummary(record));
    }
    const result: ListResult = { layer, count: items.length, items };
    if (warnings.length > 0) result.warnings = warnings;
    return result;
  }

  async memoryRead(input: ReadInput): Promise<ReadResult> {
    const id = validateId(input.id);
    const offset = input.offset ?? 0;
    if (!Number.isInteger(offset) || offset < 0) {
      throw new MemoryError('INVALID_ARGUMENT', 'offset must be an integer >= 0');
    }
    let length = input.length;
    if (length !== undefined && (!Number.isInteger(length) || length < 1)) {
      throw new MemoryError('INVALID_ARGUMENT', 'length must be an integer >= 1');
    }

    let meta: Omit<ReadResult, 'offset' | 'total_chars' | 'returned_chars' | 'next_offset' | 'truncated' | 'content'>;
    let body: string;

    if (id.startsWith('state-')) {
      const domain = id.slice('state-'.length);
      if (!DOMAIN_PATTERN.test(domain)) throw new MemoryError('NOT_FOUND', `No snapshot with id "${id}"`);
      const rel = `state/${domain}.md`;
      let raw: string;
      try {
        raw = await fs.readFile(path.join(this.stateDir, `${domain}.md`), 'utf8');
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') throw new MemoryError('NOT_FOUND', `No snapshot with id "${id}"`);
        throw new MemoryError('IO_ERROR', `Cannot read ${rel}: ${ioMessage(error)}`);
      }
      let record: StateRecord;
      try {
        record = parseState(domain, raw);
      } catch (error) {
        if (error instanceof FrontmatterError) throw new MemoryError('INVALID_FRONTMATTER', `${rel}: ${error.message}`);
        throw error;
      }
      meta = {
        id: record.id,
        layer: 'state',
        title: record.domain,
        domain: record.domain,
        status: record.status,
        verified_at: record.verifiedAt,
        sources: record.sources,
      };
      body = record.body;
    } else {
      const rel = `notes/${id}.md`;
      let raw: string;
      try {
        raw = await fs.readFile(path.join(this.notesDir, `${id}.md`), 'utf8');
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') throw new MemoryError('NOT_FOUND', `No note with id "${id}"`);
        throw new MemoryError('IO_ERROR', `Cannot read ${rel}: ${ioMessage(error)}`);
      }
      let record: NoteRecord;
      try {
        record = parseNote(id, raw);
      } catch (error) {
        if (error instanceof FrontmatterError) throw new MemoryError('INVALID_FRONTMATTER', `${rel}: ${error.message}`);
        throw error;
      }
      meta = {
        id: record.id,
        layer: 'notes',
        title: record.title,
        tags: record.tags,
        created: record.created,
        deleted: record.deleted,
      };
      if (record.deletedAt !== undefined) meta.deleted_at = record.deletedAt;
      if (record.deletedReason !== undefined) meta.deleted_reason = record.deletedReason;
      body = record.body;
    }

    const chars = Array.from(body);
    const total = chars.length;
    const start = Math.min(offset, total);
    if (length === undefined) length = total - start;
    const slice = chars.slice(start, start + length);
    const next = start + slice.length < total ? start + slice.length : null;
    return {
      ...meta,
      offset,
      total_chars: total,
      returned_chars: slice.length,
      next_offset: next,
      truncated: next !== null,
      content: slice.join(''),
    };
  }

  async memorySearch(input: SearchInput): Promise<SearchResult> {
    if (typeof input.query !== 'string' || input.query.trim() === '') {
      throw new MemoryError('INVALID_ARGUMENT', 'query must be a non-empty string');
    }
    const layer = input.layer ?? 'all';
    if (layer !== 'all' && layer !== 'state' && layer !== 'notes') {
      throw new MemoryError('INVALID_ARGUMENT', 'layer must be one of: all, state, notes');
    }
    const limit = input.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new MemoryError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 100');
    }
    const query = input.query.trim();
    const docs: SearchDocument[] = [];
    const warnings: Warning[] = [];
    if (layer === 'state' || layer === 'all') {
      const { records, warnings: w } = await this.loadStates();
      warnings.push(...w);
      for (const record of records) {
        docs.push({
          id: record.id,
          layer: 'state',
          title: record.domain,
          tags: [],
          domain: record.domain,
          body: record.body,
          date: record.verifiedAt,
          dateMs: record.verifiedMs,
        });
      }
    }
    if (layer === 'notes' || layer === 'all') {
      const { records, warnings: w } = await this.loadNotes();
      warnings.push(...w);
      for (const record of records) {
        if (record.deleted) continue;
        docs.push({
          id: record.id,
          layer: 'notes',
          title: record.title,
          tags: record.tags,
          body: record.body,
          date: record.created,
          dateMs: record.createdMs,
        });
      }
    }
    const ranked = rankDocuments(docs, query, {
      stateWeight: this.config.stateWeight,
      notesHalfLifeDays: this.config.notesHalfLifeDays,
      nowMs: this.now().getTime(),
    });
    const results: SearchHit[] = ranked.slice(0, limit).map(({ doc, score }) => {
      const hit: SearchHit = {
        id: doc.id,
        layer: doc.layer,
        title: doc.title,
        date: doc.date,
        score: Math.round(score * 1e6) / 1e6,
        snippet: makeSnippet(doc.body, query),
      };
      if (doc.domain !== undefined) hit.domain = doc.domain;
      if (doc.layer === 'notes') hit.tags = doc.tags;
      return hit;
    });
    const result: SearchResult = { query, layer, count: results.length, results };
    if (warnings.length > 0) result.warnings = warnings;
    return result;
  }

  // --------------------------------------------------------------- writes

  async memoryAppend(input: AppendInput): Promise<AppendResult> {
    if (typeof input.title !== 'string' || input.title.trim() === '') {
      throw new MemoryError('INVALID_ARGUMENT', 'title must be a non-empty string');
    }
    const title = singleLine(input.title);
    if (title.length > 300) throw new MemoryError('INVALID_ARGUMENT', 'title must be at most 300 characters');
    const body = normalizeBody(input.content, 'content');
    if (body === '') throw new MemoryError('INVALID_ARGUMENT', 'content must not be empty');
    const tags = normalizeTags(input.tags);
    let requestedSlug: string | undefined;
    if (input.slug !== undefined) {
      if (typeof input.slug !== 'string' || !SLUG_PATTERN.test(input.slug)) {
        throw new MemoryError('INVALID_ARGUMENT', 'slug must be lowercase a-z, 0-9 and hyphens, 1-48 characters');
      }
      requestedSlug = input.slug;
    }
    const slug = requestedSlug ?? slugifyTitle(title);

    await this.ensureRoot();
    return this.withLock(async () => {
      await fs.mkdir(this.notesDir, { recursive: true });
      const now = this.now();
      const stamp = formatLocalStamp(now);
      let id = `${stamp}-${slug}`;
      let target = path.join(this.notesDir, `${id}.md`);
      if (await this.exists(target)) {
        let suffix = 2;
        for (;;) {
          id = `${stamp}-${slug}-${suffix}`;
          target = path.join(this.notesDir, `${id}.md`);
          if (!(await this.exists(target))) break;
          suffix += 1;
          if (suffix > 999) throw new MemoryError('CONFLICT', 'Could not allocate a unique note id in this second');
        }
      }
      const created = now.toISOString();
      const frontmatter: Frontmatter = {
        id,
        title,
        tags: tags.join(', '),
        created,
        deleted: false,
      };
      const fileContent = serializeDocument(frontmatter, body);
      await this.atomicWrite(target, fileContent);
      const bytes = Buffer.byteLength(fileContent, 'utf8');
      await this.appendAudit({ action: 'memory_append', id, title, mode: this.mode, bytes });
      return { id, layer: 'notes', title, tags, created, bytes };
    });
  }

  private async exists(target: string): Promise<boolean> {
    try {
      await fs.access(target);
      return true;
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return false;
      throw new MemoryError('IO_ERROR', `Cannot check ${path.basename(target)}: ${ioMessage(error)}`);
    }
  }

  async stateWrite(input: StateWriteInput): Promise<StateWriteResult> {
    const domain = normalizeDomain(input.domain);
    const body = normalizeBody(input.content, 'content');
    if (body === '') throw new MemoryError('INVALID_ARGUMENT', 'content must not be empty');
    let status = 'active';
    if (input.status !== undefined) {
      if (typeof input.status !== 'string' || singleLine(input.status) === '') {
        throw new MemoryError('INVALID_ARGUMENT', 'status must be a non-empty string');
      }
      status = singleLine(input.status).slice(0, 120);
    }
    const sources = normalizeReferences(input.sources, 'sources');
    let verifiedIso: string;
    if (input.verified_at !== undefined) {
      if (typeof input.verified_at !== 'string') throw new MemoryError('INVALID_ARGUMENT', 'verified_at must be an ISO timestamp string');
      verifiedIso = parseTime(input.verified_at, 'verified_at', (message) => new MemoryError('INVALID_ARGUMENT', message)).iso;
    } else {
      verifiedIso = this.now().toISOString();
    }

    const frontmatter: Frontmatter = { layer: 'state', domain, status, verified_at: verifiedIso };
    if (sources.length > 0) frontmatter.sources = sources.join(', ');
    const fileContent = serializeDocument(frontmatter, body);
    const bytes = Buffer.byteLength(fileContent, 'utf8');
    const chars = charCount(body);

    await this.ensureRoot();
    return this.withLock(async () => {
      await fs.mkdir(this.stateDir, { recursive: true });
      const target = path.join(this.stateDir, `${domain}.md`);
      await this.atomicWrite(target, fileContent);
      await this.appendAudit({
        action: 'state_write',
        id: `state-${domain}`,
        domain,
        status,
        verified_at: verifiedIso,
        mode: this.mode,
        bytes,
      });
      const result: StateWriteResult = {
        id: `state-${domain}`,
        layer: 'state',
        domain,
        status,
        verified_at: verifiedIso,
        sources,
        chars,
        bytes,
      };
      if (bytes > STATE_WARN_BYTES) {
        result.warning = `Snapshot is ${bytes} bytes, above the soft threshold of ${STATE_WARN_BYTES} bytes. Keep the current truth; move process detail to notes/ or split the domain.`;
      }
      return result;
    });
  }

  async memoryDelete(input: { id: string; reason: string }): Promise<DeleteResult> {
    const id = validateId(input.id);
    if (id.startsWith('state-')) {
      throw new MemoryError('FORBIDDEN', 'Snapshots cannot be tombstoned; only notes/ support memory_delete');
    }
    if (typeof input.reason !== 'string' || singleLine(input.reason) === '') {
      throw new MemoryError('INVALID_ARGUMENT', 'reason must be a non-empty string');
    }
    const reason = singleLine(input.reason).slice(0, 500);
    return this.withLock(async () => {
      const target = path.join(this.notesDir, `${id}.md`);
      let raw: string;
      try {
        raw = await fs.readFile(target, 'utf8');
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') throw new MemoryError('NOT_FOUND', `No note with id "${id}"`);
        throw new MemoryError('IO_ERROR', `Cannot read notes/${id}.md: ${ioMessage(error)}`);
      }
      let parsed: ReturnType<typeof parseDocument>;
      try {
        parsed = parseDocument(raw);
        parseNote(id, raw);
      } catch (error) {
        if (error instanceof FrontmatterError) throw new MemoryError('INVALID_FRONTMATTER', `notes/${id}.md: ${error.message}`);
        throw error;
      }
      const prev = parsed.data;
      if (asBoolean(prev.deleted) === true) {
        return {
          id,
          layer: 'notes',
          deleted: true as const,
          already_deleted: true,
          deleted_at: asString(prev.deleted_at) ?? '',
        };
      }
      const nowIso = this.now().toISOString();
      const next: Frontmatter = {};
      for (const key of ['id', 'title', 'tags', 'created'] as const) {
        const value = prev[key];
        if (value !== undefined) next[key] = value;
      }
      next.deleted = true;
      next.deleted_at = nowIso;
      next.deleted_reason = reason;
      for (const [key, value] of Object.entries(prev)) {
        if (!(key in next) && key !== 'deleted') next[key] = value;
      }
      await this.atomicWrite(target, serializeDocument(next, parsed.body));
      await this.appendAudit({ action: 'memory_delete', id, mode: this.mode, reason });
      return { id, layer: 'notes', deleted: true as const, already_deleted: false, deleted_at: nowIso };
    });
  }

  async coreRead(): Promise<CoreReadResult> {
    const limit = this.config.coreLimit;
    let raw: string;
    try {
      raw = await fs.readFile(this.corePath, 'utf8');
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return { exists: false, content: '', chars: 0, limit, within_limit: true };
      }
      throw new MemoryError('IO_ERROR', `Cannot read core.md: ${ioMessage(error)}`);
    }
    const content = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const chars = charCount(content);
    return { exists: true, content, chars, limit, within_limit: chars <= limit };
  }

  async coreWrite(input: { content: string }): Promise<CoreWriteResult> {
    if (typeof input.content !== 'string') throw new MemoryError('INVALID_ARGUMENT', 'content must be a string');
    const chars = charCount(input.content);
    const limit = this.config.coreLimit;
    if (chars > limit) {
      throw new MemoryError(
        'LIMIT_EXCEEDED',
        `core.md would be ${chars} characters, which exceeds the hard limit of ${limit}. Nothing was written; shorten the rules instead of relying on truncation.`,
      );
    }
    await this.ensureRoot();
    return this.withLock(async () => {
      await this.atomicWrite(this.corePath, input.content);
      const bytes = Buffer.byteLength(input.content, 'utf8');
      await this.appendAudit({ action: 'core_write', mode: this.mode, chars, bytes });
      return { chars, limit, bytes };
    });
  }
}
