# Spec: source mirror export, diff and import (0.15.0 - 0.16.0)

Status: **reviewed 2026-12-14** (decisions in the last section). Nothing is implemented. Probes P1-P5 decide go / no-go per step.

Source: comparison with other CODESYS MCP servers (2026-12). `zbest1000/mcptoolkit-for-codesys` has
`project.mirror_export` (one `.st` file per code object, git friendly), `project.diff` (compares two mirror
exports) and `project.import_xml` / `export_xml` (PLCopenXML). This server has none of them. Tool names
and the file format below follow this repo's conventions, not theirs.

Why it matters:

- **Version control without CODESYS SVN / Git add-ons** (those need the Professional Developer Edition).
  The mirror is plain text; the user commits it with their own git. The tool never runs git.
- **Reviewing AI changes.** Mirror before a session, diff the live project against it afterwards: every
  changed POU, GVL, DUT, text list, task and visualization is listed with a unified diff.
- **Portable to the planned TwinCAT MCP.** The diff and the file writer are pure TypeScript and do not
  depend on CODESYS; only the collector script is CODESYS specific.

## 0. Delivery plan

| Step | Version | Content | Risk |
|---|---|---|---|
| A | 0.15.0 | `export_source_mirror`, `diff_source_mirror` | Low-medium: read-only on the project; known text API, PLCopenXML determinism to probe |
| B | 0.16.0 | `import_source_mirror` (textual objects only), `export_plcopen_xml`, `import_plcopen_xml` | High: writes many objects; **probe first**, dryRun default `true` |

Each step is its own release (minor bump, README + CHANGELOG + `dev/SMOKE_TEST.md` section,
`check-scripts.ps1`, `npm test`, live smoke on SP20 P5 on a **test project only**).

## 1. Cross-cutting rules

- **The CODESYS script collects, TypeScript writes.** The script walks the tree and emits one
  RESULT_JSON with every object (path, kind, GUID, texts). File writing, hashing, pruning and diffing happen
  in `src/mirror/*.ts`, so they are unit-testable without CODESYS and reusable for TwinCAT.
  Exception: PLCopenXML / native exports are written by CODESYS to a temp file; the script reads the file
  and embeds its text (base64) in the result.
- **Deterministic output.** Same project state -> byte-identical mirror. UTF-8 without BOM, `\n` line
  endings, exactly one trailing newline, no timestamps anywhere (not even in the manifest), JSON with
  sorted keys and 2-space indent. Volatile XML attributes found by probe P1 are stripped.
- **Read-only on the project in step A.** Helpers `['_text_utils', 'require_project_open',
  'find_object_by_path']`; never opens, switches or saves.
- **Only manifest-owned files are deleted.** Pruning removes files listed in the previous `mirror.json`
  and no longer produced. Any other file in the folder (`.git`, README, user notes) is never touched.
  A folder without a `mirror.json` that is not empty is refused (no accidental overwrite of a random folder).
- **Descriptions** max ~150 chars; details in `.describe()`.
- **Large projects:** script timeout 300 s; the reply is a summary, never the full file contents.

## 2. Mirror format (v1)

Default folder: `<projectDir>/<projectName>.src/` (parameter `outputDir` overrides).

```
MyProject.src/
  mirror.json                       manifest (format version, tool version, CODESYS version, objects)
  Device/Plc Logic/Application/
    PLC_PRG.st                      program: declaration + implementation
    FB_Pump.st                      function block
    FB_Pump/M_Start.st              method (child folder named after the owner)
    FB_Pump/Speed.get.st            property accessor (Get / Set)
    FB_Pump/A_Reset.st              action
    GVL.st                          GVL: declaration only
    ST_Recipe.st                    DUT: declaration only
    CFC_Mixer.st                    graphical POU: declaration only ...
    CFC_Mixer.plcopen.xml           ... implementation as PLCopenXML (probe P1)
    TL_Status.textlist.json         text list (rows as in get_textlist)
    VIS_Main.visu.json              visualization (as in get_visualization: interface, elements, actions)
    Task Configuration.tasks.json   tasks and call lists (as in list_tasks)
    Library Manager.libraries.json  libraries (as in list_project_libraries)
```

- **Paths** follow the project tree (as `browse_project` shows it). Characters invalid in Windows file
  names (`<>:"/\|?*`) are replaced with `_`; the manifest keeps the real name.
- **`.st` file layout**, sections delimited by fixed comment lines so the file stays valid-looking ST and
  diffs show which section changed:

  ```
  (*@mirror DECLARATION*)
  FUNCTION_BLOCK FB_Pump
  VAR_INPUT ...
  END_VAR
  (*@mirror IMPLEMENTATION*)
  IF bStart THEN ...
  ```

  A GVL / DUT / interface has the DECLARATION section only. A graphical implementation gets
  `(*@mirror IMPLEMENTATION external=CFC_Mixer.plcopen.xml*)` and no body.
- **Not mirrored in v1:** device tree parameters and I/O mappings, symbol configuration, image pool,
  recipe manager, alarm configuration, trace. They are listed in the manifest as `kind: "unsupported"` with
  name and type GUID, so the diff still reports when one is added or removed.
- **`mirror.json`:** `{ format: 1, tool: "codesys-mcp-hc 0.15.0", codesysVersion, project,
  objects: [{ path, file, kind, guid, typeGuid, sha256 }] }`, objects in tree order.

## Step A (0.15.0)

### A.1 `export_source_mirror`

Description draft: `Writes the project's code and settings as a git-friendly text folder (one file per object). Read-only on the project.`

Parameters:

| Name | Type | Default | Meaning |
|---|---|---|---|
| `projectFilePath` | string | - | as everywhere |
| `outputDir` | string | `<projectDir>/<projectName>.src` | target folder |
| `scope` | string | project root | tree path or glob (same syntax as `browse_project`); export only this subtree, prune only inside it |
| `includeNonText` | boolean | `true` | text lists, visualizations, tasks, libraries, PLCopenXML of graphical POUs |
| `dryRun` | boolean | `false` | list files that would be added / changed / removed, write nothing |

Reply: counts (added / changed / unchanged / removed), list of changed files (max 50, then "+N more"),
unsupported object kinds, duration. Never the file contents.

Implementation notes:

- Collector script `src/scripts/mirror_collect.py`: generalises `get_all_pou_code.py` (which stays as is).
  Kind detection by type GUID, not by `type(obj).__name__` (probe P3 lists the GUIDs on SP20 P5).
- Visualizations reuse the readers of `_visu_utils.py` (`get_visualization` output), text lists the
  `get_textlist` reader, tasks `_task_utils`, libraries the `list_project_libraries` logic. No new
  reading code where a tool already reads it; the JSON must be the same as the tool returns, so that a
  mirror file and a tool reply can be compared by eye.
- Writer `src/mirror/writer.ts`: path sanitising, deterministic serialisation, sha256, prune by
  previous manifest, atomic write (`.tmp` + rename) per file.

### A.2 `diff_source_mirror`

Description draft: `Compares a source mirror with the live project or with another mirror; lists added, removed and changed objects with diffs.`

Parameters:

| Name | Type | Default | Meaning |
|---|---|---|---|
| `baseDir` | string | - | mirror folder (the "before") |
| `projectFilePath` | string | - | compare with the live project (exported to a temp folder first) ... |
| `otherDir` | string | - | ... or with a second mirror (no CODESYS call at all); exactly one of the two |
| `scope` | string | all | path / glob filter |
| `maxDiffLines` | number | 80 per file, 400 total | cut-off; the reply says what was cut |

Reply: per object `added` / `removed` / `changed` / `renamed` (same GUID, other path), with a unified
diff for text files (`unifiedDiff` from `pou-edit.ts`, extended to multiple hunks) and a key-level diff
for JSON files (e.g. `VIS_Main.visu.json: element btnStart: Texts.Text "Start" -> "Run"`).

Implementation notes: pure TypeScript (`src/mirror/diff.ts`), unit tests with fixture folders in
`tests/fixtures/mirror/` (neutral names only: `PLC_PRG`, `FB_Pump`, `GVL`, `TL_Status`, `VIS_Main`).
`unifiedDiff` today emits one hunk between common prefix and suffix; for whole-file diffs it needs a real
line diff (Myers). Decision: write a small Myers implementation in `src/mirror/line-diff.ts` (~80 lines)
instead of adding a dependency; `replace_in_pou` keeps its current function.

### Probes for step A (via `eval_python`, test project only)

- **P1 PLCopenXML determinism:** `project.export_xml(objects, path, recursive)` signature on SP20 P5;
  export the same CFC POU twice and diff. Expected volatile parts: `fileHeader/@creationDateTime`,
  `contentHeader/@modificationDateTime`, maybe GUIDs of graphical elements. Go if stripping a fixed list
  of attributes gives identical files. No-go -> graphical implementations are listed as `unsupported` in v1.
- **P2 language detection:** how to tell ST from FBD/LD/CFC/SFC/IL (`has_textual_implementation`,
  implementation language GUID). Go if reliable for all six.
- **P3 kind GUIDs:** type GUIDs of program, FB, function, method, property, property accessor, action,
  transition, GVL, persistent GVL, DUT, interface, text list, global text list, visualization, task
  configuration, task, library manager, folder.
- **P4 timing:** collector on a test project with ~200 objects and ~10 visualizations; go if < 60 s.

## Step B (0.16.0) - probe first

### B.1 `import_source_mirror`

Writes textual objects from a mirror back into the project (the "git checkout" direction). Only `.st`
objects in step B; text lists may follow (writer exists: `set_textlist`); visualizations, tasks and
libraries are never imported from the mirror (their tools already write them with dryRun and backup).

- **dryRun defaults to `true`.** The dry run returns the diff that would be applied (same output as
  `diff_source_mirror` in the other direction).
- Writes through the `create_or_replace_pou` path (`_backup_utils.py` backup per object, rollback of the
  whole import on the first failure), then compiles and reports errors. Saves once at the end.
- Objects missing from the mirror are **not deleted** unless `deleteMissing: true` (listed in the reply).
- Refused when the manifest's `project` differs from the open project, unless `force: true`.

### B.2 `export_plcopen_xml` / `import_plcopen_xml`

Thin wrappers over `export_xml` / `import_xml` for exchange with other tools (TwinCAT, migration
tools). Import with dryRun (list of objects in the file and conflicts) and conflict mode
(`skip` / `replace` / `rename`). Backup of replaced objects as in B.1.

### Probes for step B

- **P5 import_xml:** signature, conflict handler (`ImportReporter`) on SP20 P5, behaviour on an object
  that already exists, whether import keeps the object GUID (needed for rename detection).

## Decisions (review 2026-12-14)

1. **Default folder:** `<projectDir>/<projectName>.src`, overridable with `outputDir`. It is the natural git
   root next to the project file; the manifest rule (no write into a non-empty folder without
   `mirror.json`, prune only manifest-owned files) covers the risk. If the project already sits in a git
   repository, the mirror is simply a subfolder of it; no extra setting.
2. **Visualizations as `get_visualization` JSON** in v1 (readable, diffable, not importable). Writing
   visualizations stays with the visu tools (dryRun, backup, rollback). A later `includeNativeVisu` flag may
   add a native `.export` next to the JSON for full restore; not in v1 (doubles the size, native export
   determinism would need its own probe).
3. **No automatic mirror after mutators** in v1. A full tree walk after every write costs 10-60 s on larger
   projects and would record half-finished states. Instead `codesys://guide/workflow` recommends: mirror at
   the start of a session, `diff_source_mirror` against the live project at the end, then the user commits.
