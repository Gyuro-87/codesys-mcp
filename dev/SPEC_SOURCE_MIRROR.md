# Spec: source mirror export, diff and import (0.15.0 - 0.16.0)

Status: **reviewed 2026-12-14** (decisions and probe notes in the last sections). Step A is **released in
0.15.0** (2026-12-14, live-verified on SP20 P5, `dev/SMOKE_TEST.md`). Step B is **released in
0.16.0** as proposed in the P5 notes (2026-12-14, live-verified on SP20 P5).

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
  PLCopenXML exports come from `export_xml` as a string (no temp file) and travel in the same result.
- **Deterministic output.** Same project state -> byte-identical mirror. UTF-8 without BOM, `\n` line
  endings, exactly one trailing newline, no timestamps anywhere (not even in the manifest), JSON with
  sorted keys and 2-space indent. Of a PLCopenXML export only the object's own `<body>` is kept, so its timestamps,
  the declaration and the owner's body never reach the mirror.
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
    CFC_Mixer.plcopen.xml           ... implementation: its <body> element from the PLCopenXML export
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
  `(*@mirror IMPLEMENTATION external=CFC_Mixer.plcopen.xml*)` and no body. An IL implementation is not mirrored
  (probe P1): `(*@mirror IMPLEMENTATION unsupported=IL*)`.
- **Not mirrored in v1:** device tree parameters and I/O mappings, symbol configuration, image pool,
  recipe manager, alarm configuration, trace. They are listed in the manifest as `kind: "unsupported"` with
  name and type GUID, so the diff still reports when one is added or removed. Since 0.16.1 image files have the kind
  `imageFile` (counted in the reply), received network variable lists the kind `nvlReceiver` (declaration mirrored,
  never imported), and the reply names device parameters, I/O mappings and network settings as missing.
- **`mirror.json`:** `{ format: 1, tool: "codesys-mcp-hc 0.15.0", codesysVersion, project,
  objects: [{ path, kind, language?, guid, typeGuid, files: [{ file, sha256 }], contentSkipped? }] }`, objects in tree
  order. `files` is a list because a graphical POU and an enum with text list have two. `contentSkipped`: not read
  (`includeNonText: false`, read error), so the old file stays and the diff ignores it. `scopes`: only these parts were
  ever exported; the diff is limited to them. `incomplete`: only while an export is writing.
- **Not in the manifest:** tasks and their calls (they are in `.tasks.json`) and the hidden `__VisualizationStyle`.
- **File name collisions** (names differing only in case or in replaced characters): the later object gets
  `~<first 8 characters of its GUID>`.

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
| `projectFilePath` | string | - | compare with the live project (read into memory, nothing is written) ... |
| `otherDir` | string | - | ... or with a second mirror (no CODESYS call at all); exactly one of the two |
| `scope` | string | all | path / glob filter |
| `maxDiffLines` | number | 80 | lines per file; 5 times this in total (400); the reply says what was cut |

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

## Probe notes (SP20 P5)

Run 2026-12-14 on a throwaway project (one object of every kind below, graphical POUs empty and filled through
`import_xml`) and on a synthetic 200-object copy for the timing. The graphical POUs were created by script:
`create_pou(name=..., type=..., language=scriptengine.ImplementationLanguages.<cfc|fbd|ladder|sfc|instruction_list|page_oriented_cfc>)`.

### P1 PLCopenXML determinism: GO for CFC / FBD / LD / SFC, NO-GO for IL

- Signature: `export_xml(objects, reporter=None, path=None, recursive=False, export_folder_structure=False,
  declarations_as_plaintext=False)`. The second positional argument is the reporter: use keywords. Without `path` it
  returns the XML as a string, so no temp file is needed.
- Exported twice in one session, and again in a new CODESYS process after reopening the project: only
  `fileHeader/@creationDateTime` (always) and `contentHeader/@modificationDateTime` (after a save) differ. Local ids,
  element order and positions are stable. `contentHeader/@name` is the project file name.
- **The IL body is lost:** an IL POU exports as an empty `<ST>` body, without an error, although the networks exist
  (they are in the native export).
- The export of a method, action or transition also contains the body of the owner POU, and every export contains the
  declaration.
- CFC connections are exported (POU wired by hand in the IDE). The hand-written probe file did not get its wires through
  `import_xml`; a file exported by CODESYS does (P5).
- A property accessor exports nothing alone; its body comes with the property and `recursive=True`.
- Native export is no alternative: it differs after a project reopen (SFC: variable names and attributes of the steps;
  visualization: generated members). It also asks a modal overwrite question if the target file exists.

### P2 implementation language: GO

.NET type of `GetObjectToRead(handle, guid).Object.Implementation` (object manager), plus `DefaultViewMode` for network
objects. Right for every probe object, including methods, actions, transitions and property accessors.

| Implementation type | `DefaultViewMode` | Language |
|---|---|---|
| `_3S.CoDeSys.STObject.STImplementationObject` | - | ST |
| `_3S.CoDeSys.NWLObject.NWLImplementationObject` | `Fbd` / `Ld` / `Il` | FBD / LD / IL |
| `_3S.CODESYS.LadderObjectAP.LadderImplementationObject` | - | LD (created by `import_xml` of an `<LD>` body) |
| `_3S.CoDeSys.CFCObject.CFCImplementationObject` | - | CFC |
| `_3S.CoDeSys.CFCObject.PageOrientedCFCImplementationObject` | - | CFC (page oriented) |
| `_3S.CoDeSys.SFCObject.SFCImplementationObject` | - | SFC |

`has_textual_implementation` is true for ST only. The PLCopenXML body element is not usable (IL and CFC show `<ST>`).

### P3 object kinds: GO

| Type GUID | Kind |
|---|---|
| `6f9dac99-8de1-4efc-8465-68ac443b7d08` | program / function block / function (by declaration keyword) |
| `f8a58466-d7f6-439f-bbb8-d4600e41d099` | method |
| `8ac092e5-3128-4e26-9e7e-11016c6684f2` | action (no declaration) |
| `a10c6218-cb94-436f-91c6-e1652575253d` | transition (no declaration) |
| `5a3b8626-d3e9-4f37-98b5-66420063d91e` | property (POU and interface) |
| `792f2eb6-721e-4e64-ba20-bc98351056db` | property accessor (Get / Set by name) |
| `6654496c-404d-479a-aad2-8551054e5f1e` | interface |
| `f89f7675-27f1-46b3-8abb-b7da8e774ffd` | interface method |
| `28747452-a93d-4b34-8d05-d2c6018edd7d` | interface property accessor |
| `ffbfa93a-b94d-45fc-a329-229860183b1d` | GVL |
| `261bd6e6-249c-4232-bb6f-84c2fbeef430` | persistent GVL |
| `722bc402-e00b-490a-8138-0a7d01b3426e` | received network variable list (found 2026-12-14 on a real project) |
| `9001d745-b9c5-4d77-90b7-b29c3f77a23b` | image file |
| `2db5746d-d284-4425-9f7f-2663a34b0ebc` | DUT: struct / enum / union / alias (by declaration) |
| `40989022-e4d2-4dc7-89d2-9a412930b20e` | enum with text list support |
| `2bef0454-1bd3-412a-ac2c-af0f31dbc40f` | text list |
| `63784cbb-9ba0-45e6-9d69-babf3f040511` | global text list |
| `f18bec89-9fef-401d-9953-2f11739a6808` | visualization |
| `4d3fdb8f-ab50-4c35-9d3a-d4bb9bb9a628` | visualization manager |
| `0fdbf158-1ae0-47d9-9269-cd84be308e9d` / `bc63f5fa-d286-4786-994e-7b27e4f97bd5` | WebVisu / TargetVisu |
| `ae1de277-a207-4a28-9efb-456c06bd52f3` | task configuration |
| `98a2708a-9b18-4f31-82ed-a1465b24fa2d` / `413e2a7d-adb1-4d2c-be29-6ae6e4fab820` | task / program call in a task |
| `adb5cb65-8e1d-4a00-b70a-375ea27582f3` | library manager (application and project root) |
| `738bea1e-99bb-4f04-90bb-a7a567e74e3a` | folder |
| `225bfe47-7336-4dbc-9419-4105a7c831fa` / `40b404f9-e5dc-42c6-907f-c89f4a517386` | device / Plc Logic |
| `639b491f-5557-464c-af91-1471bac9f549` | application |
| `8753fe6f-4a22-4320-8103-e553c4fc8e04` | project settings |
| `8e687a04-7ca7-42d3-be06-fcbda676c5ef` | `__VisualizationStyle` (hidden, transient) |

### P5 import: GO (B.1 and B.2, with limits)

Run 2026-12-14 on a copy of the probe project; after the round trips of every object and after rebuilding the objects
from text the project compiled with 0 errors, 0 warnings.

**`import_xml` (B.2)**

- Signatures: `import_xml(reporter, dataOrPath, import_folder_structure=False)`,
  `import_xml(conflictResolve, dataOrPath, import_folder_structure)`, `import_xml(dataOrPath, import_folder_structure)`;
  on the project and on every tree object (the import target). The XML text can be passed directly.
- `class R(scriptengine.ImportReporter)` works: `resolve_conflict(obj)` returns `ConflictResolve.Replace / Copy / Skip`;
  `added` / `replaced` / `skipped` report per object. `resolve_conflict` is asked for the top object only, not for its members.
- **Without a conflict mode the default is Copy:** no dialog, no message, a second object `GVL_1`. Always pass a reporter.
- `Copy` renames the object in its declaration too (`FB_Motor_1`).
- `Replace` keeps the GUID of the object; **all members (methods, properties, accessors, actions) get new GUIDs**. After it
  the mirror diff has to match them by path.
- `Replace` **moves the object to the import target** (an object in folder `Utils` imported at the application leaves the
  folder). Import at its current parent, or export with `export_folder_structure=True` and import with `True`. Folders
  are resolved from the target: at the project root the same file creates a second `Utils/F_Clamp`.
- **`declarations_as_plaintext=True` is required for a lossless round trip.** With it all 10 tested kinds came back with
  the same text, type and path. Without it declarations are rebuilt: spacing, `// x` -> `/// x`, `20.0` -> `20`,
  `{attribute 'a' := ''}`, and `PERSISTENT RETAIN` is dropped.
- Graphical bodies: FBD, LD, SFC identical after the import. CFC keeps its wires and compiles; the local ids and the
  element order change on the first import, then stay stable. The same goes for some LD ids (comment, right power rail).
- Not possible: enum with text list support ("No importable objects found"), IL bodies (lost in the export, P1).
- Malformed XML raises an exception and changes nothing. `aborting = True` did not stop a one-object import.
- There is no dry run in the API: parse the file in TypeScript to list its objects and conflicts.

**Text import (B.1)**

- `textual_declaration.replace(text)` / `textual_implementation.replace(text)` on an existing object keeps its GUID and
  gives the text back unchanged.
- Deleted objects can be rebuilt from the mirror text alone with the right type, text and path: program, function, function
  block, method, property with accessors, action, transition, interface with members, GVL, persistent GVL, struct / enum /
  union / alias (`create_dut` as Structure, then the text). A rebuilt object has a new GUID.
- Rollback through native backup (`_backup_utils.py`): remove + `import_native` gives back every GUID, member and text.
- Not rebuildable from text: enum with text list support (`create_dut` makes a plain DUT) and graphical / IL bodies
  (members come back as empty ST). Existing ones can still get their declaration; a missing one must be refused and listed.

**Proposed changes to step B**

1. B.1 writes in place, creates what is missing, refuses what cannot be rebuilt (above); a language difference between
   mirror and project (ST against graphical / IL) is refused, never converted.
2. B.2 always exports with `declarations_as_plaintext=True`, always imports with a reporter, imports an existing object at
   its current parent, and defaults to `skip` + `dryRun: true`.
3. `rename` conflict mode = `Copy` of the API.

Implemented that way (`src/mirror/import.ts`, `src/mirror/plcopen.ts`, `mirror_import.py`, `plcopen_export.py`,
`plcopen_import.py`). Decided during the implementation: a renamed or moved object is refused instead of renamed back
(references would need the refactoring); for a replace the import runs once and the replaced objects are moved back to
their folder; a missing accessor of an existing property is refused (no script function creates one).

### P4 timing: GO

200 objects, 10 visualizations (274 elements), 13 graphical bodies, 2 text lists: 9.1 s on the first run, 4.7 s on the
second. Visualizations dominate (6.6 s / 1.8 s); all texts together take 0.4 s. Result 1.1 million characters of JSON.
Tasks, libraries and visualization interfaces were not part of that measurement; the finished
`export_source_mirror` takes 15.7 s right after opening the project, a following `diff_source_mirror` 8.7 s. Not measured
on a real project.
