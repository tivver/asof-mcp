# asof-mcp

A local, zero-database [Model Context Protocol](https://modelcontextprotocol.io/) memory server for AI agents. It separates **what happened** from **what is true as of now**, using plain Markdown files:

- `notes/` — append-only log of decisions, incidents, and corrections.
- `state/` — concise per-domain snapshots representing current ground truth.

Writes are role-separated: `worker` sessions can append notes but cannot overwrite state; `curator` sessions own the state snapshots.

> **Status:** early design stage. Implementation and full documentation are coming in the next milestone.
