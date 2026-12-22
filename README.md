# asof-mcp

**English** | [简体中文](README.zh-CN.md)

**Memory for AI agents: an append-only log of what happened, and a snapshot per domain of what is true now.**

`asof-mcp` is a local, zero-database [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) memory server. It stores both layers as plain Markdown in a directory you control:

- `notes/` — an append-only log of decisions, incidents, experiments, and corrections.
- `state/` — one short snapshot per domain, describing what is true as of its verification date.

An optional `core.md` holds hard rules that apply across every domain.

A **worker** session (the one doing the work) reads snapshots and appends notes. A separate **curator** session reads new notes and folds them into snapshots. Nothing calls an LLM automatically: your MCP host runs the sessions, and the server enforces which role may write what.

> **Version 0.2.0.** Source on GitHub, run directly with `npx` (`github:tivver/asof-mcp`). It is not published to the npm registry; `main` is the release.

## Why this design exists

Two failure modes show up quickly in long-running agent memory:

1. **Stale and current facts collide.** An old decision and the newer one that superseded it get retrieved together, leaving the agent unsure what is true now.
2. **Self-maintained summaries turn into work logs.** When the session doing the engineering also maintains its own summary, every debugging detour feels worth keeping — a 10 KB state summary balloons into a 60 KB play-by-play transcript.

`asof-mcp` addresses both structurally rather than by asking the model to stay disciplined: current truth lives in snapshots a dedicated curator rewrites; raw history stays in notes that workers only append. The bundled example is a sanitized slice of a real long-running assistant memory.

## How it works

```
worker appends ──► notes/ (what happened, append-only)
                    │
                    └── curator reads new notes, rewrites affected snapshots
                                    │
                                    ▼
                         state/ (what is true now)
                                    │
                                    ▼
                    next worker reads snapshots before acting
```

1. A worker learns that the session store needs WAL mode and appends a note. It cannot change `state/`.
2. Later, a curator session reads the new notes, reconciles them against the existing snapshots, and writes the affected domains with `state_write`.
3. The next worker reads the snapshot index at session start and continues from current truth. The old note remains in the log with its date; it is history, not current state.

Roles are enforced by tool availability:

- `--mode worker` (default): `memory_search`, `memory_read`, `memory_list`, `memory_append`, `core_read`.
- `--mode curator`: adds `state_write` and `memory_delete`.
- `--mode full`: adds `core_write`.

The tool list is filtered by mode when the server starts; a worker that calls a curator-only tool by name gets `TOOL_NOT_AVAILABLE`. Modes are a tool-surface boundary, not OS permissions — anyone who can edit the directory directly, or start the server with `--mode full`, is outside them. Use OS file permissions if untrusted local processes share the memory root.

## Quick start

Requires **Node.js 20+** and **Git**. The first `npx` run fetches this repository and builds it (`prepare` → `tsc`); later runs use the cache. Nothing runs in the background.

> **Before running:** `npx github:` downloads code from GitHub and runs its dependency installation and build scripts under your user, then launches a local stdio server over the `--root` directory. Pin a commit or tag for repeatable code. The server makes no network requests at runtime and does not sandbox that process.

### 1. Create a memory root

```bash
npx -y github:tivver/asof-mcp init ./my-memory
```

`init` creates the directory and fills it with the bundled **field-notes demo** (one starter `core.md`, 2 snapshots, 12 short notes), then prints ready-to-paste client configs. Add `--empty` for a blank memory. It refuses a non-empty directory unless you pass `--force` (only missing starter files are added; existing files are never overwritten; the default directory is `./asof-memory`).

### 2. Connect a worker

Paste the printed config into your MCP client and restart or reload it. It looks like this — use the absolute path `init` printed (forward slashes or escaped backslashes on Windows):

```json
{
  "mcpServers": {
    "asof": {
      "command": "npx",
      "args": [
        "-y", "github:tivver/asof-mcp",
        "--root", "/absolute/path/to/my-memory",
        "--mode", "worker"
      ]
    }
  }
}
```

### 3. Add a curator

In a **separate** model session, use the printed `asof-curator` config (the same block with `--mode curator`) and either the built-in `asof_curate` prompt (if your MCP host supports prompts) or the template from [`docs/CURATOR_PROMPT.md`](docs/CURATOR_PROMPT.md). Run it after a batch of notes, at the end of a work session, or on a schedule you choose. It reads recent notes and rewrites the affected snapshots. Nothing calls an LLM automatically: asof-mcp is the storage and permission boundary, your host provides the model.

Want to pin a revision? Use `github:tivver/asof-mcp#<commit-or-tag>` in place of `github:tivver/asof-mcp`.

## What you get

- **Two layers, both plain Markdown.** History stays immutable; current truth lives in per-domain snapshots a fresh session can read without digging through the log.
- **Tool-enforced roles.** The server started by a worker session exposes no snapshot-writing tool; a curator session gets the write tools it needs.
- **Prompts included.** Hosts that support MCP prompts get `asof_worker` (working-session guide) and `asof_curate` (curator procedure), filtered by mode like the tools.
- **Cheap curator catch-up.** `memory_list({ layer: "notes", since: <snapshot verified_at> })` returns only notes created after a snapshot, so a curator does not need to re-scan the whole log.
- **Prompt-cache friendly.** The snapshot index is the `asof://state-index` MCP resource, designed to be read once at session start and frozen in the prompt. Search and list still read live files, so new writes are visible immediately without changing the cached prefix.
- **Boring, durable storage.** No SQLite, vector database, embedding API, or daemon; the only runtime dependency is `@modelcontextprotocol/sdk`. Writes use a cross-process lock and atomic replacement; deletions are tombstones; ordering uses frontmatter timestamps, never filesystem `mtime`; malformed files are skipped with explicit warnings.

## What it deliberately does not do

- **No npm registry package.** Distribution is `npx github:tivver/asof-mcp` or a clone; the project is maintained on GitHub without a versioned registry release treadmill.
- **No built-in LLM or automatic curation.** The server enforces who may write what; your MCP host runs the worker and curator sessions. Without a curator you get an append-only searchable log, not self-updating snapshots.
- No embeddings, vector store, automatic fact extraction, or LLM calls. Ranking is lexical and deterministic.
- No auth, multi-tenant isolation, or network transport. It is a local stdio server over a directory you control.
- No physical deletion, undo, or backups. Tombstones are marks in Markdown; use Git if you want history of snapshot rewrites.
- No guarantee that a snapshot is correct. It records `verified_at` and `sources` so a careful reader can judge its freshness; only the curator's discipline keeps it true.

## Documentation

- [`docs/SPEC.md`](docs/SPEC.md) — full technical specification: on-disk format, every tool, CLI options, scoring, locking and failure semantics.
- [`docs/CURATOR_PROMPT.md`](docs/CURATOR_PROMPT.md) — prompt template for the dedicated curator session.
- [`examples/field-notes/README.md`](examples/field-notes/README.md) — provenance and sanitization notes for the bundled example memory.

To change the code: clone the repository, then run `npm install`, `npm run build`, and `npm test`.

## License

[MIT](LICENSE) © 2026 tivver
