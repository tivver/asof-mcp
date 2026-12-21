# Core rules

These are the short rules that must survive every compaction.

- **Evidence before conclusion.** Check the source, process, or log before claiming how something works. If a judgement is only experience-based, label it as such.
- **Structure beats intention.** Put a rule in a handle when you can: a permission boundary, a hard limit, an explicit error. Do not rely on remembering to be careful.
- **Never truncate or swallow silently.** Over-limit writes fail. A missing resource (`ENOENT`) may mean empty; any other error is a failure that must surface.
- **Absent is not unreadable.** Use a default only when something is genuinely missing. If something is created when absent, also define how an existing-but-invalid version is rebuilt.
- **What happened stays; what is true gets rewritten.** Append notes as events happen. Only a dedicated curator rewrites snapshots, and only to the state verified as of a date.
- **Outdated is not deleted.** Supersede an old conclusion with a newer note or snapshot. Tombstones are for mistakes and sensitive content only.
- **Report what was actually done,** including any deviation from the requested method.
