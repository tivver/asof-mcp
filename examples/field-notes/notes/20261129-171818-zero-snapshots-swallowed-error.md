---
id: 20261129-171818-zero-snapshots-swallowed-error
title: Zero snapshots shown despite ten files on disk; a swallowed ReferenceError
tags: incident, error-handling, silent-failure
created: 2026-11-29T09:18:18.000Z
deleted: false
---

After the two-layer patch was installed in a second environment and the app restarted, the injected section had the new heading but read "0 snapshots / none yet". Search never returned a snapshot hit either.

## Investigation

- **Environment ruled out**: the process read the right memory home, the state directory resolved correctly, and a direct read with the same logic returned all 10 files.
- **Sync ruled out**: the note count printed in the injected text matched that environment's own index, so the new code was reading the same store that contained the snapshots.
- **Root cause in the import list**: the patched directory-reading function called `readdirSync(stateDir())`, but the module only imported `readFileSync`. The call threw `ReferenceError: readdirSync is not defined`. It sat inside `try { ... } catch { return out }`, which swallowed the exception and returned an empty array.

So the files were present, the path was right and permissions were fine; a programming error was being reported as an empty directory.

## Fix

- Add the missing import, syntax-check, restart so the module reloads. The section then showed 10 snapshots.
- The helper was changed to treat only `ENOENT` as "empty". Every other error propagates or is logged. A bare `catch { return [] }` around code that can throw `ReferenceError` or `TypeError` is now forbidden in readers.

## Lesson

Catch only the errors you expect. A silent fallback converts a loud bug into plausible empty data, and nobody investigates plausible empty data for weeks.
