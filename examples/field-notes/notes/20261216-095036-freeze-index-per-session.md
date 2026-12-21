---
id: 20261216-095036-freeze-index-per-session
title: Freeze the injected state index per session to protect the prompt prefix
tags: prompt-cache, session-freeze, design
created: 2026-12-16T01:50:36.000Z
deleted: false
---

## Problem

A long-lived session reused the same session id across ten days. The host appends a new system block to history whenever the dynamic system prompt changes. That session accumulated 32 copies of the system block. **24 of the changes came from the injected state index** — snapshot titles, verification dates, reordering — plus the "archived notes: N" count. Every write anywhere invalidated the cached prefix and appended a fresh block of roughly 18,000 characters.

## Change

- On first prompt assembly of a session, generate the state-index block (titles, verification dates, note count) once and freeze it.
- Persist the frozen block under a cache keyed by session id, with an in-process map in front. Same session later turns reuse it; a restart reads the cached block back.
- Keep `state/` and `notes/` live on disk for `memory_search` and `memory_list`. Writes are immediately searchable. Only the *injected index* is frozen.
- Core rules, style and persona blocks remain live for now because they are edited rarely.

## Consequences

- A snapshot created mid-session does not appear in the frozen index visible to the model. It is still reachable with search or an explicit list. If the new domain matters for the task, start a fresh session.
- Freezing the index removed 24 of the 32 invalidations in the motivating session. Any other live-injected block that changes mid-session can still cause an append, so keep volatile data out of the cached prefix.
- This is a host-integration pattern, not a storage feature: asof-mcp exposes the index as the resource `asof://state-index` and tells hosts to read it once at session start.
