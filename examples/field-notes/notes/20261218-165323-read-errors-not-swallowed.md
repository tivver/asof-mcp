---
id: 20261218-165323-read-errors-not-swallowed
title: A read failure could have overwritten core rules with an empty template
tags: audit, error-handling, fix
created: 2026-12-18T08:53:23.000Z
deleted: false
---

Independent code audit, priority P0.

## Finding

A helper named `readFileSyncOrNull` caught **every** exception and returned `null`. Its caller treated `null` as "no core file yet" and fell back to an empty template. So a transient read failure — sharing violation, permission error, unreadable file — on an existing core rules file could make the next update overwrite the real rules with a blank template. Absence and unreadability were collapsed into the same value.

## Fix

- The helper now returns `null` only for `ENOENT`. Every other I/O error propagates.
- A core update that cannot read the existing file returns an explicit "operation failed: <error code>" and writes nothing. It never substitutes the template for an existing file.
- The startup/bootstrap path also aborts when an existing core file is unreadable, instead of continuing with defaults.
- A log listing may skip a single unreadable note after recording a warning; it must not mistake it for an empty directory or crash the whole index.

## Verification

On a test copy, read access was denied with an ACL to force `EPERM`/`EACCES`. The update path returned the error code explicitly, and the original core file was byte-for-byte unchanged. The startup path likewise refused to overwrite.

## Rule

Absent is not unreadable. Defaults belong to the absent case only. If something is created when missing, separately define the path for "exists but invalid or unreadable".
