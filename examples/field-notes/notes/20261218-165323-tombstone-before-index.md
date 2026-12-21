---
id: 20261218-165323-tombstone-before-index
title: Delete must write and verify the tombstone before touching any index
tags: audit, tombstones, durability, fix
created: 2026-12-18T08:53:23.583Z
deleted: false
---

Independent code audit, priority P0.

## Finding

The delete implementation wrote the search-index removal first, then tried to write `deleted: true` into the note, and swallowed the failure of that second write. It still reported "deleted". If the tombstone write failed, the index forgot the note while the raw file stayed active; rebuilding the index from disk would resurrect it. An acknowledgement of deletion could not be trusted.

## Fix

Order now follows what must be durable:

1. Atomically write the tombstone fields — `deleted: true`, deletion time, reason — using temp file, fsync, rename.
2. Read the file back and verify the tombstone is present.
3. Only then update or remove the entry in the derived index.

Failure handling is explicit:

- Tombstone write or verification fails → return "delete failed", state that the index was not changed, leave it untouched. Never report success.
- Tombstone succeeded but index update failed → report both facts: the note is deleted on disk, the index is stale and needs rebuild. Mark the index dirty instead of pretending it is consistent.
- Every retrieval path skips tombstoned notes: search, list, recent-note reads, index rebuild.

## Verification

Eight checks passed: normal delete leaves a tombstone and removes the entry; a forced tombstone write failure returns failure, leaves the index unchanged, and does not expose the note as deleted; a stale index still does not return a tombstoned note's body.

## Rule

The durable fact (the note on disk) is the source of truth; any index is derived. Commit the durable fact first, verify it, then acknowledge. Delete is not "remove the bytes": the tombstone hides the note from retrieval, and physical removal of sensitive content is a separate deliberate operation.
