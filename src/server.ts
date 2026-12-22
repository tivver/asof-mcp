import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Tool, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { Mode } from './config.js';
import { SERVER_NAME, VERSION } from './config.js';
import { MemoryError } from './errors.js';
import { promptsForMode, renderPrompt } from './prompts.js';
import type { MemoryStore } from './store.js';

type Args = Record<string, unknown>;

interface ToolDefinition {
  name: string;
  modes: readonly Mode[];
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  handler: (store: MemoryStore, args: Args) => Promise<unknown>;
}

const ALL: readonly Mode[] = ['worker', 'curator', 'full'];
const CURATOR: readonly Mode[] = ['curator', 'full'];
const READ_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

function requireString(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new MemoryError('INVALID_ARGUMENT', `${key} must be a string`);
  return value;
}

function optionalString(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new MemoryError('INVALID_ARGUMENT', `${key} must be a string`);
  return value;
}

function optionalInteger(args: Args, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new MemoryError('INVALID_ARGUMENT', `${key} must be an integer`);
  }
  return value;
}

function optionalStringArray(args: Args, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new MemoryError('INVALID_ARGUMENT', `${key} must be an array of strings`);
  }
  return value as string[];
}

const TOOLS: ToolDefinition[] = [
  {
    name: 'memory_search',
    modes: ALL,
    title: 'Search memory',
    description:
      'Search current-truth snapshots (state/) and the append-only log (notes/) by keywords. English words and Chinese Han bigrams are supported. Snapshots are boosted by state weight; notes decay with age from their frontmatter created time. Tombstoned notes are excluded. Returns id, layer, title, date, score and a snippet — follow up with memory_read for full text.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords to search for. Empty or whitespace-only queries are rejected.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 10, description: 'Maximum number of hits (1-100).' },
        layer: { type: 'string', enum: ['all', 'state', 'notes'], default: 'all', description: 'Restrict to snapshots, notes, or both.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: (store, args) =>
      store.memorySearch({
        query: requireString(args, 'query'),
        limit: optionalInteger(args, 'limit'),
        layer: optionalString(args, 'layer') as 'all' | 'state' | 'notes' | undefined,
      }),
  },
  {
    name: 'memory_read',
    modes: ALL,
    title: 'Read memory item',
    description:
      'Read one note or snapshot by exact id (a note id such as 20261221-211530-switch-to-wal, or a snapshot id such as state-backend-api). Returns the Markdown body without frontmatter plus metadata. Long bodies can be paged with offset and length measured in Unicode characters; next_offset is null on the last page. Reading is still possible for tombstoned notes, which include deleted: true.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Exact note id or state-<domain> id.' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Character offset to start reading from.' },
        length: { type: 'integer', minimum: 1, description: 'Maximum number of characters to return. Omit to read to the end.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: (store, args) =>
      store.memoryRead({
        id: requireString(args, 'id'),
        offset: optionalInteger(args, 'offset'),
        length: optionalInteger(args, 'length'),
      }),
  },
  {
    name: 'memory_list',
    modes: ALL,
    title: 'List snapshots or recent notes',
    description:
      'List the snapshot index or recent live notes. layer:"state" (the default) returns every valid snapshot with domain, status, verified_at and size_bytes, newest verification first — ideal as a session-start index that stays frozen in the prompt. layer:"notes" returns up to limit recent non-deleted notes, newest created first. layer:"all" returns snapshots followed by recent notes. limit (1-1000, default 20) applies only to notes. since (ISO timestamp) keeps only notes created strictly after it — pass a snapshot\'s verified_at to get exactly the notes a curator has not yet folded in.',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { type: 'string', enum: ['state', 'notes', 'all'], default: 'state', description: 'Which layer to list.' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, default: 20, description: 'Maximum notes to return (ignored for snapshots).' },
        since: { type: 'string', description: 'Optional ISO timestamp. Only notes whose frontmatter created is strictly later are listed (ignored for snapshots).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: (store, args) =>
      store.memoryList({
        layer: optionalString(args, 'layer') as 'state' | 'notes' | 'all' | undefined,
        limit: optionalInteger(args, 'limit'),
        since: optionalString(args, 'since'),
      }),
  },
  {
    name: 'memory_append',
    modes: ALL,
    title: 'Append a note',
    description:
      'Append a new immutable note to notes/. The server generates the timestamped id and canonical frontmatter (id, title, tags, created, deleted:false) and writes atomically under a cross-process lock. Use this for decisions, incidents, experiments, corrections and durable facts as they happen. Outdated notes are superseded by newer notes; they are not rewritten. Cannot touch state/.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short descriptive title.' },
        content: { type: 'string', description: 'Markdown body of the note. Should be self-contained.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional bare keywords. A leading # is stripped; duplicates are removed.' },
        slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,47}$', description: 'Optional ASCII slug for the id. Defaults to a slug derived from title (or "note" when the title has no ASCII letters).' },
      },
      required: ['title', 'content'],
      additionalProperties: false,
    },
    annotations: READ_WRITE,
    handler: (store, args) =>
      store.memoryAppend({
        title: requireString(args, 'title'),
        content: requireString(args, 'content'),
        tags: optionalStringArray(args, 'tags'),
        slug: optionalString(args, 'slug'),
      }),
  },
  {
    name: 'state_write',
    modes: CURATOR,
    title: 'Write a domain snapshot',
    description:
      'Create or atomically replace one domain snapshot under state/<domain>.md. content is the Markdown body only; the server writes canonical frontmatter (layer, domain, status, verified_at, sources). Use only in a dedicated curation role: capture what is true as of now, verified against notes, not the process history. Returns bytes and a soft-threshold warning above 16 KiB. Requires curator or full mode.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}$', description: 'Lowercase domain slug; the filename and id state-<domain> derive from it.' },
        content: { type: 'string', description: 'Markdown body: current state, hard constraints, known pitfalls, how to verify.' },
        sources: { type: 'array', items: { type: 'string' }, description: 'Optional note ids on which this snapshot is based.' },
        status: { type: 'string', description: 'Optional status label, default "active".' },
        verified_at: { type: 'string', description: 'Optional ISO timestamp of verification; defaults to now.' },
      },
      required: ['domain', 'content'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handler: (store, args) =>
      store.stateWrite({
        domain: requireString(args, 'domain'),
        content: requireString(args, 'content'),
        sources: optionalStringArray(args, 'sources'),
        status: optionalString(args, 'status'),
        verified_at: optionalString(args, 'verified_at'),
      }),
  },
  {
    name: 'memory_delete',
    modes: CURATOR,
    title: 'Tombstone a note',
    description:
      'Mark a notes/ entry as deleted:true with deleted_at and deleted_reason, and record the reason in audit.jsonl. The file is kept on disk (no physical delete); it disappears from search and lists but remains readable by exact id. Use only to retract an erroneous or sensitive note, never snapshots. Requires curator or full mode.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Exact note id (state-* ids are rejected).' },
        reason: { type: 'string', description: 'Why the note is being retracted.' },
      },
      required: ['id', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handler: (store, args) => store.memoryDelete({ id: requireString(args, 'id'), reason: requireString(args, 'reason') }),
  },
  {
    name: 'core_read',
    modes: ALL,
    title: 'Read core rules',
    description: 'Read core.md, the optional cross-domain hard rules. A missing file is reported as exists:false with empty content; it is not an error.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: (store) => store.coreRead(),
  },
  {
    name: 'core_write',
    modes: ['full'],
    title: 'Write core rules',
    description:
      'Replace core.md atomically under the hard character limit (default 3000 Unicode characters). Over-limit writes fail with LIMIT_EXCEEDED and leave the file untouched — there is no silent truncation. Available only in full mode.',
    inputSchema: {
      type: 'object',
      properties: { content: { type: 'string', description: 'Complete new contents of core.md.' } },
      required: ['content'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handler: (store, args) => store.coreWrite({ content: requireString(args, 'content') }),
  },
];

export function toolsForMode(mode: Mode): ToolDefinition[] {
  return TOOLS.filter((tool) => tool.modes.includes(mode));
}

export function toolNamesForMode(mode: Mode): string[] {
  return toolsForMode(mode).map((tool) => tool.name);
}

function publicTool(tool: ToolDefinition): Tool {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema as Tool['inputSchema'],
    annotations: tool.annotations,
  };
}

function errorResult(error: unknown): { content: { type: 'text'; text: string }[]; isError: true } {
  const code = error instanceof MemoryError ? error.code : 'INTERNAL_ERROR';
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }, null, 2) }],
    isError: true,
  };
}

/**
 * Build the low-level MCP server. The tool table is filtered by mode before
 * anything is registered, so a worker's tools/list never advertises — and its
 * tools/call handler rejects — state or core mutation tools.
 */
export function createAsOfServer(store: MemoryStore): Server {
  const mode = store.config.mode;
  const enabled = toolsForMode(mode);
  const byName = new Map(enabled.map((tool) => [tool.name, tool]));

  const server = new Server(
    { name: SERVER_NAME, version: VERSION },
    {
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
      },
      instructions:
        'asof-mcp keeps two layers of plain Markdown. state/ holds concise current-truth snapshots, each true as of its verified_at; read the asof://state-index resource once at session start and treat it as frozen for the session. notes/ is the append-only log of what happened. Read snapshots first, fetch full items on demand, and append notes for new durable events. The asof_worker prompt has the full working-session guide; curator sessions use asof_curate.',
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: enabled.map(publicTool) }));

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: promptsForMode(mode).map((prompt) => ({
      name: prompt.name,
      title: prompt.title,
      description: prompt.description,
      arguments: prompt.arguments,
    })),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const text = renderPrompt(mode, request.params.name, request.params.arguments);
    return {
      description: promptsForMode(mode).find((prompt) => prompt.name === request.params.name)?.description,
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const tool = byName.get(name);
    if (!tool) {
      return errorResult(new MemoryError('TOOL_NOT_AVAILABLE', `Tool "${name}" is not available in ${mode} mode`));
    }
    const raw = request.params.arguments;
    if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
      return errorResult(new MemoryError('INVALID_ARGUMENT', 'Tool arguments must be a JSON object'));
    }
    try {
      const result = await tool.handler(store, (raw ?? {}) as Args);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    } catch (error) {
      return errorResult(error);
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: 'asof://state-index',
        name: 'State snapshot index',
        description:
          'JSON index of every valid state/ snapshot (id, domain, status, verified_at, sources, size_bytes), newest verification first. Load once at session start and freeze it in the prompt for cache-friendly runs.',
        mimeType: 'application/json',
      },
      {
        uri: 'asof://core',
        name: 'Core hard rules',
        description: 'Contents of core.md, the optional cross-domain hard rules (empty when absent).',
        mimeType: 'text/markdown',
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    if (uri === 'asof://state-index') {
      const listed = await store.memoryList({ layer: 'state' });
      const payload: Record<string, unknown> = { snapshots: listed.items };
      if (listed.warnings) payload.warnings = listed.warnings;
      return {
        contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }],
      };
    }
    if (uri === 'asof://core') {
      const core = await store.coreRead();
      return {
        contents: [{ uri, mimeType: 'text/markdown', text: core.content }],
      };
    }
    throw new MemoryError('NOT_FOUND', `Unknown resource: ${uri}`);
  });

  return server;
}
