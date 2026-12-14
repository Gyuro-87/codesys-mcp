# Work plan: source mirror, step A (0.15.0)

Execution plan for a Claude Code session on the maintainer's Windows machine (CODESYS V3.5 SP20 P5).
The design is `dev/SPEC_SOURCE_MIRROR.md` (reviewed 2026-12-14); this file is the order of work and the
stop points. Step B (import, PLCopenXML tools) is **not** part of this plan.

## Ground rules

- **Test project only.** Every probe and live test runs on a throwaway test project (e.g. a copy of the
  demo project under `C:\Temp\`). Never on a production project. If the open project is not a test
  project, stop and ask.
- **Project independence.** No name or data of a real PLC project in code, tests, fixtures, docs or
  commit messages. Neutral names only: `PLC_PRG`, `FB_Pump`, `GVL`, `ST_Recipe`, `TL_Status`, `VIS_Main`,
  `CFC_Probe`.
- **English** in everything in the repo; talk to the maintainer in Hungarian.
- **Stop points** (marked STOP below): report the result in Hungarian, then wait for an explicit go.
- **Irreversible actions need a question first:** tag, push, anything outside the repo and the test
  project folder.
- Follow `CLAUDE.md` (IronPython 2.7, ASCII-only scripts, `emit_result`, helper sets, ~150-char
  descriptions).

## Phase 0: preparation

1. `git pull` (`mine` remote), clean working tree, `npm ci`, `npm run build`, `npm test` green.
2. MCP server running with `--enable-eval` (needed for the probes). Check with `get_codesys_status`.
3. Test project: create or open `C:\Temp\MirrorProbe\MirrorProbe.project` (copy of the demo project or
   a new one with `create_project`). It must contain, created with the MCP tools:
   - `PLC_PRG` (ST), `FB_Pump` with a method `M_Start`, a property `Speed` (Get + Set) and an action
     `A_Reset`, a function `F_Scale`, an interface `I_Device`, `GVL`, a persistent GVL, DUT `ST_Recipe`,
     an enum `E_Mode`;
   - text list `TL_Status`, a visualization `VIS_Main` with 3-4 elements;
   - one graphical POU per language if the IDE allows it without the user's hands: `CFC_Probe` (CFC),
     `FBD_Probe` (FBD), `LD_Probe` (LD), `SFC_Probe` (SFC). If a graphical POU cannot be created by
     script, **ask the maintainer to create it in the IDE** (one minute of work) instead of guessing.
   - a folder `Utils` with one POU inside (path handling).
4. Save; `compile_project` 0 errors.

## Phase 1: probes P1-P4 (via `eval_python`)

Write every probe result as a short note in `dev/SPEC_SOURCE_MIRROR.md`, new section
`## Probe notes (SP20 P5)`, with a GO / NO-GO line per probe, the same style as the probe notes of
`dev/SPEC_IDE_PARITY.md`.

### P1 PLCopenXML determinism

```python
import scriptengine as se, os, time, difflib
p = se.projects.primary
print "project:", p.path
try:
    print "export_xml doc:", p.export_xml.__doc__
except Exception as e:
    print "doc error:", e
tmp = os.environ.get('TEMP', 'C:\\Temp')
for name in ['CFC_Probe', 'FBD_Probe', 'LD_Probe', 'SFC_Probe', 'PLC_PRG']:
    found = p.find(name, True)
    print "\n=== %s: found %d" % (name, len(found))
    if not found:
        continue
    o = found[0]
    f1 = os.path.join(tmp, 'p1_%s_a.xml' % name)
    f2 = os.path.join(tmp, 'p1_%s_b.xml' % name)
    try:
        p.export_xml([o], f1, True)
        time.sleep(1.5)
        p.export_xml([o], f2, True)
    except Exception as e:
        print "export error:", e
        continue
    a = open(f1, 'rb').read().splitlines()
    b = open(f2, 'rb').read().splitlines()
    d = list(difflib.unified_diff(a, b, lineterm='', n=0))
    print "lines: %d / %d, diff lines: %d" % (len(a), len(b), len(d))
    for l in d[:40]:
        print l
print "SCRIPT_SUCCESS"
```

If the call signature is wrong, fix it from the printed doc and rerun. Then a second run: change one
element of `CFC_Probe` in the IDE (ask the maintainer) or nothing at all, close and reopen the project,
export again and diff against the first export: the export must also be stable across a reopen.

- GO: only a fixed set of attributes differs (expected `creationDateTime`, `modificationDateTime`);
  record the exact list for the writer's strip filter.
- NO-GO: GUIDs, element order or coordinates change between identical states -> graphical
  implementations become `kind: "unsupported"` in v1 (spec section 2).

### P2 implementation language

Find a reliable way to tell ST / IL / FBD / LD / CFC / SFC apart for every POU, method, action and
transition. Candidates, in this order: `has_textual_implementation`; the implementation object type in
the object manager (`vu_object_manager().GetObjectToRead(handle, guid).Object` and its
`Implementation` member's .NET type name; see `_visu_utils.py` around line 960 for how the object
manager is reached); the PLCopenXML body element (`<ST>`, `<FBD>`, `<LD>`, `<SFC>`, `addData` for CFC).
GO when one method gives the right answer for every probe object.

### P3 object kinds

Walk the whole tree and print per object: path, `obj.type` (GUID), `is_folder`, `has_textual_declaration`,
`has_textual_implementation`, .NET type name of the object-manager object. Build the GUID -> kind table
for: program, FB, function, method, property, property Get / Set, action, transition, interface,
interface method / property, GVL, persistent GVL, DUT (struct / enum / union / alias), text list, global
text list, visualization, visualization manager, task configuration, task, library manager, folder,
device, application. Put the table in the spec (it becomes the constant table of `mirror_collect.py`).

### P4 timing

Time a full collector-like walk (declarations + implementations + one `get_visualization`-style read per
visualization) on the test project and on the largest project the maintainer is willing to open
**read-only** (ask; only timing numbers and object counts go into the notes, no names). GO if < 60 s for
~200 objects; otherwise the collector needs a `scope`-first design note.

**STOP 1.** Report P1-P4 (GO / NO-GO, the GUID table, timing) and the proposed spec edits. Wait for go.

## Phase 2: implementation (TypeScript first, then the script)

Order matters: the pure TypeScript part is testable without CODESYS, so it is built and tested first.

1. `src/mirror/line-diff.ts`: Myers line diff, multi-hunk unified output, `context` and `maxLines`
   parameters. Unit tests: empty / identical / insert / delete / multi-hunk / CRLF input.
2. `src/mirror/format.ts`: object -> file mapping (spec section 2): path sanitising (`<>:"/\|?*` -> `_`),
   `.st` section markers `(*@mirror DECLARATION*)` / `(*@mirror IMPLEMENTATION*)`, child folders for
   methods / properties / actions, JSON serialisation with sorted keys and 2-space indent, `\n` line
   endings, one trailing newline, no BOM; XML strip filter from P1.
3. `src/mirror/writer.ts`: manifest (`mirror.json`, no timestamp), sha256, refusal of a non-empty folder
   without `mirror.json`, prune only manifest-owned files (inside `scope` only), `.tmp` + rename per file,
   dryRun plan (added / changed / unchanged / removed).
4. `src/mirror/diff.ts`: mirror vs mirror; added / removed / changed / renamed (same GUID, other path);
   text files through `line-diff.ts`, JSON files as a key-level diff; total and per-file limits.
5. Unit tests in `tests/unit/mirror.test.ts` with fixture folders under `tests/fixtures/mirror/`
   (neutral names). Cover: determinism (same input twice -> identical bytes), prune safety (foreign file
   untouched, no-manifest folder refused), rename detection, scope limits, path sanitising.
6. `src/scripts/mirror_collect.py`: read-only collector (helpers `_text_utils`, `require_project_open`,
   `find_object_by_path`, plus the existing visu / textlist / task / library readers it needs); one
   `emit_result` with all objects in tree order; kinds by the P3 GUID table; graphical implementations
   per P1 / P2 (base64 XML or `unsupported`). Reuse readers, do not write new reading code where a tool
   already reads the same thing; the JSON must equal what the corresponding tool returns.
7. Register `export_source_mirror` and `diff_source_mirror` in `src/server.ts` (descriptions from the
   spec, <= ~150 chars). `diff_source_mirror` with `projectFilePath` exports to a temp folder first and
   deletes it afterwards.
8. `src/resources/workflow.md`: add the session pattern (mirror at the start, diff at the end, the user
   commits). README tool table, CHANGELOG `unreleased` section, `CLAUDE.md` pitfalls if the probes found
   any.
9. `pwsh dev/check-scripts.ps1`, `npm run build`, `npm test`: all green. Commit locally (no push).

**STOP 2.** Report what was built, test counts, anything that deviates from the spec. Wait for go.

## Phase 3: live smoke test (test project only)

Add a section `## Source mirror (0.15.0)` to `dev/SMOKE_TEST.md`, then run it:

1. `export_source_mirror` with `dryRun: true`, then for real; check the folder by eye (file per object,
   section markers, JSON files, `mirror.json`).
2. Export again without changes: 0 changed, and `git diff --no-index` of the two runs is empty
   (determinism).
3. `git init` in the mirror folder, commit. Change one line with `replace_in_pou`, rename a variable with
   `rename_variable`, change one visu element text with `update_visu_elements`, add a text list row.
4. `diff_source_mirror` (mirror vs live project): exactly those four changes, readable diffs.
5. Export again: the git diff of the mirror shows the same four changes; the rename appears as a change,
   a renamed object (`rename_object`) as `renamed`.
6. Prune safety: a foreign file in the mirror folder survives an export; an export into a non-empty
   folder without `mirror.json` is refused.
7. Umlaut / accent check: a comment with Hungarian accented characters survives export -> file -> diff
   unchanged.
8. `scope` export of one folder only; prune does not touch files outside the scope.

**STOP 3.** Report the smoke result step by step (as in earlier CHANGELOG "Live-verified" lines).

## Phase 4: release 0.15.0 (only after go)

Version bump in `package.json` and `package-lock.json`, CHANGELOG `unreleased` -> `0.15.0 - <date>` with a
"Live-verified on SP20 P5" line, mark step A as released in the spec status line, commit. **Ask before**
`git tag v0.15.0` and `git push mine main` / `git push mine v0.15.0`.
