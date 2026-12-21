---
layer: state
domain: script-encoding
status: active
verified_at: 2026-12-01T13:30:00.000Z
sources: 20261201-211146-ps1-bom-stripped
---

# Windows script encoding (current truth)

Scope: PowerShell 5.1 scripts that run as scheduled or background jobs on Windows, especially scripts containing CJK comments or strings.

## The rule

**A `.ps1` file containing any non-ASCII character must be saved as UTF-8 with BOM (`EF BB BF`).** Pure-ASCII scripts work with or without a BOM.

## Why

- PowerShell 5.1 reads a BOM-less script with the system ANSI code page. On a Chinese-locale machine that is GBK, so UTF-8 Chinese text is mis-decoded.
- The failure is silent: text after certain bytes is swallowed into the previous comment or string, variables become `$null`, and regex matches simply stop matching. A scheduled job can keep "running" while doing the wrong thing or nothing at all.

## The trap

Whole-file rewrite paths (editors, formatters, scripted replacements) may drop the BOM without touching the visible text. The script looks identical in an editor and still passes a casual read.

## Repair

```powershell
$p = 'C:\scripts\scheduled-job.ps1'
$t = [IO.File]::ReadAllText($p, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText($p, $t, [Text.UTF8Encoding]::new($true))
```

Then verify, do not assume:

1. The first three bytes are `EF BB BF`.
2. The PowerShell parser reports zero errors:

```powershell
$errs = $null
[System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$null, [ref]$errs) | Out-Null
$errs.Count   # expected: 0
```

## Prevention

- After any bulk edit or rewrite touching a non-ASCII `.ps1`, check the first bytes before finishing.
- Prefer writing such files through a helper that explicitly selects UTF-8 with BOM.
- For configuration JSON parsed by other programs the opposite often holds: UTF-8 **without** BOM. Check each file type's consumer; do not apply one encoding rule to every file.
