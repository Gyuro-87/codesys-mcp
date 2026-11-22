# Spec: IDE-parity tools (0.10.0 - 0.12.0)

Status: **reviewed 2026-11-18** (decisions in the last section). Step 1 released in 0.10.0 (live-verified on SP20 P5). Step 2 released in 0.11.0 (live-verified on SP20 P5). Step 3.2 (library documentation) released in 0.12.0 (live-verified on SP20 P5). 3.1 (IDE context): NO-GO after probes 7-10. 3.3 (reference-updating rename): GO with the CODESYS refactoring service (probes 11-16), implemented on branch `feat/ide-parity-4` (not live-verified).
Source: comparison with the official CODESYS Development System MCP Server
(1.0.0.0, PDE add-on), tool list at
`content.helpme-codesys.com/en/CODESYS Development System MCP Server/_idemcp_mcp_tools_and_ressources.html`.
The official server has 20 tools and 2 resources; this server has 51 tools and 3 resources but is weaker
at fine-grained ST editing. This spec adopts the useful ideas; tool names follow this repo's conventions,
not the official ones.

## 0. Delivery plan

| Step | Version | Content | Risk |
|---|---|---|---|
| 1 | 0.10.0 | `replace_in_pou`, `get_pou_code` (tool), `list_tasks`, `configure_task`, `remove_library` | Low: known API, small scripts |
| 2 | 0.11.0 | `create_or_replace_pou`, `browse_project`, `get_compile_messages` extension, guide resources | Medium: multi-object write with backup/restore |
| 3 | 0.12.0 | `search_libraries` + `get_library_info` (first), `get_ide_context`, reference-updating rename | High: **probe first**, go/no-go per tool |

Each step is its own release (minor bump, README + CHANGELOG + `dev/SMOKE_TEST.md` section, `check-scripts.ps1`,
`npm test`, live smoke on SP20 P5). Step 3 tools are implemented only after a probe (via `eval_python`
with `--enable-eval`) confirms the API on SP20 P5; each probe ends in a written go/no-go note in this file.

Mapping to the official tools:

| Official | Here | Step |
|---|---|---|
| `replace_text_in_structured_text` | `replace_in_pou` | 1 |
| `get_structured_text_content` (line limits) | `get_pou_code` | 1 |
| `add_or_remove_program_call_in_task` | `configure_task` (+ `list_tasks`) | 1 |
| `add_or_remove_library` (remove half) | `remove_library` | 1 |
| `create_or_replace_structured_text_object` | `create_or_replace_pou` | 2 |
| `browse_project_tree`, `search_path_by_glob` | `browse_project` | 2 |
| `check_for_errors` (precompile, no build) | `get_compile_messages` extension | 2 |
| ST dialect / UnitTest template resources | `codesys://guide/*` resources | 2 |
| `get_active_path_and_selection`, `get_active_app_as_path` | `get_ide_context` | 3 |
| `get_available_libraries_list`, `get_library_documentation`, `get_detailed_library_documentation`, `search_libraries_for_type` | `search_libraries`, `get_library_info` | 3 |
| `rename_object` (updates references) | `rename_object` + `updateReferences` | 3 |
| `get_device_and_io_configuration` | not planned (`inspect_device_node` covers it per node) | - |

## 1. Cross-cutting rules

- **Text transport.** All ST text parameters (`oldText`, `newText`, declarations, implementations) travel as
  base64(UTF-8 JSON), like `textlists.ts` / `visu.ts`. No new `{KEY:raw}` uses.
- **Line endings.** CODESYS documents use `\r\n`. Input text is normalised to `\n` for matching and
  written back with the document's own newline. Line numbers are 1-based, per section (declaration and
  implementation are numbered separately, as in `compile_project` messages).
- **dryRun** on every mutator: returns the planned change (diff or plan), writes nothing.
- **Save.** Mutators save the project at the end (same as `set_pou_code`). The reply says so.
- **Backups** for multi-object writes (`create_or_replace_pou`, rename fallback): recursive
  `export_native(path, True)` of the affected object to `<project>.pou-backup/<name>-<timestamp>.export`
  before the write; automatic `import_native` restore if the write phase fails. Same pattern as
  `_visu_utils.py` (`vu_backup` / restore); factor the shared part into a `_backup_utils.py` helper instead
  of copying it.
- **Helpers:** mutators `['_text_utils', 'ensure_project_open', 'find_object_by_path']`, read-only
  `['_text_utils', 'require_project_open', 'find_object_by_path']`.
- **Descriptions** max ~150 chars (drafts below); details go into `.describe()`.
- **Graphical languages:** read where a textual part exists, never written (same as the official server).

---

## Step 1 (0.10.0)

### 1.1 `replace_in_pou`

Targeted text replacement in one textual object, instead of rewriting it with `set_pou_code`.

Description: `Replace exact text in the declaration or implementation of a POU/Method/Property/DUT/GVL. Each oldText must match once unless replaceAll.`

| Param | Type | Default | Notes |
|---|---|---|---|
| `projectFilePath` | string | - | |
| `pouPath` | string | - | e.g. `Application/FB_Pump/Start`, also `.../Prop/Get` |
| `section` | `'declaration' \| 'implementation'` | optional | omitted: each `oldText` must be unique across both sections together |
| `edits` | array (1..50) of `{ oldText: string(min 1), newText: string, replaceAll?: boolean }` | - | applied in order, each on the result of the previous one |
| `dryRun` | boolean | false | |

Behaviour:
1. Read both sections, apply all edits **in memory**. If any edit fails, nothing is written (all-or-nothing).
2. 0 matches: error, edit index, plus a hint if a whitespace-insensitive match exists (`found 1 match ignoring
   whitespace at line 14; copy the text exactly`).
3. More than 1 match without `replaceAll`: error listing the line numbers of all matches.
4. `newText: ""` deletes. Identical result (no-op): success with `no change`, nothing saved.
5. Write each changed section once (`textual_x.replace(full_text)`, same call as `set_pou_code`), then save.
6. Reply: per edit, the section and the line range changed; a compact unified diff (2 lines of context) for
   both dryRun and real runs, capped at ~80 lines (`diff truncated`).

Errors: object not found / no textual part in the requested section / graphical body.
Tests: TS unit tests for payload encoding and diff formatting; Python matching logic is plain string code.
**Decided:** the edit is computed in TS (normalisation, match finding, diff: unit-testable). Two IPC calls:
(1) read both sections, (2) write the changed sections with `expectedHash` = SHA-256 of the UTF-8 text read in
call 1, per section; the write script recomputes the hash and refuses with `text changed since read (IDE edit?)`
if it differs. The script itself only reads, hashes and writes.

### 1.2 `get_pou_code` (tool)

Today single-object reading exists only as the resource `codesys://project/{path}/pou/{pou}/code`; many
clients do not read resources. Same script, extended.

Description: `Read the declaration and implementation of one POU/Method/Property/DUT/GVL, optionally a line range and with children (methods, properties, actions).`

| Param | Type | Default | Notes |
|---|---|---|---|
| `projectFilePath` | string | - | |
| `pouPath` | string | - | |
| `section` | `'declaration' \| 'implementation' \| 'both'` | `both` | |
| `startLine`, `endLine` | int >= 1 | whole section | applies per returned section; `endLine` past the end is clamped |
| `includeChildren` | boolean | false | methods, properties (+Get/Set), actions, each as its own block with its path |
| `lineNumbers` | boolean | true | prefix `  12| `; the prefix is never part of the text to copy into `replace_in_pou` (stated in `.describe()`) |

Reply: per block `=== path (type) ===`, section headers, total line count per section, `lines a-b of n` when
limited. The resource keeps working (same script).

### 1.3 `list_tasks`

Description: `List the task configuration of an application: tasks with kind, interval, priority and the programs they call, in call order.`

| Param | Type | Default |
|---|---|---|
| `projectFilePath` | string | - |
| `applicationPath` | string | active application |

Reply JSON/text: `{ name, kind, interval, priority, watchdog?, pous: [..] }` per task.

### 1.4 `configure_task`

Covers the official `add_or_remove_program_call_in_task` and the README roadmap item `configure_task`.

Description: `Create a task or change its kind, interval, priority and program calls (add/remove). Validates that called POUs are Programs.`

| Param | Type | Default | Notes |
|---|---|---|---|
| `projectFilePath` | string | - | |
| `applicationPath` | string | active application | |
| `taskName` | string | - | |
| `create` | boolean | false | create the task (and the Task Configuration if missing); error if it exists |
| `kind` | `'Cyclic' \| 'Freewheeling' \| 'Event' \| 'Status'` | - | exact enum names to be confirmed against the `KindOfTask` stub |
| `interval` | string | - | IEC time literal, e.g. `t#20ms`; only for Cyclic |
| `priority` | int 0..31 | - | |
| `event` | string | - | BOOL variable, for Event/Status |
| `addPous` | string[] | [] | appended in the given order; Program names (or paths, resolved to name) |
| `position` | int >= 0 | end | optional insert index for `addPous` (0 = first call); only if the `task.pous` collection supports insert, otherwise the parameter is not offered |
| `removePous` | string[] | [] | |
| `dryRun` | boolean | false | |

Rules: `addPous` entries must exist and be `Program` (an FB or Function call in a task is refused with a
clear error); already called = warning, not added twice; `removePous` entry not called = warning. Reply
shows the task before and after. Reordering: **decided** nice-to-have. Implemented only through `position` if
the API supports an insert (or a remove-all + re-add, which keeps the order deterministic); not a blocker.
API (from `create_project_device.py`): `app.create_task_configuration()`, `tc.create_task(name)`,
`task.kind_of_task`, `task.interval`, `task.priority`, `task.pous.add(name)`. To confirm in the SP20 P5
stubs: removal on `task.pous` (`remove` / index delete), how to enumerate tasks and read `pous`.

### 1.5 `remove_library`

Description: `Remove a library reference from a Library Manager. Name as shown by list_project_libraries. Run compile_project afterwards.`

| Param | Type | Default | Notes |
|---|---|---|---|
| `projectFilePath` | string | - | |
| `libraryName` | string | - | reference name from `list_project_libraries` (`Util`, `#Standard` for a placeholder) |
| `libraryManagerPath` | string | active application | same semantics as `add_library` |
| `dryRun` | boolean | false | |

Ambiguous or missing name: error with the list of reference names in that manager. API to confirm in
`ScriptLibManObject.pyi` (`remove_library` or removal on `references`). No dependency check (CODESYS has none
in scripting); the reply says `Compile recommended`.

---

## Step 2 (0.11.0)

### 2.1 `create_or_replace_pou`

One call for a POU with its methods, properties and actions (today: `create_pou` + N x `create_method` /
`create_property` + N x `set_pou_code`).

Description: `Create or replace an ST POU with its methods, properties and actions in one call. Children not listed are kept unless removeMissingChildren.`

| Param | Type | Default | Notes |
|---|---|---|---|
| `projectFilePath` | string | - | |
| `parentPath` | string | - | application or folder |
| `name` | string | - | |
| `type` | `'Program' \| 'FunctionBlock' \| 'Function'` | - | |
| `returnType` | string | - | Function only |
| `declaration` | string | - | full header incl. `FUNCTION_BLOCK X EXTENDS Y IMPLEMENTS I` and VAR blocks |
| `implementation` | string | `""` | |
| `children` | array | [] | see below |
| `mode` | `'create' \| 'replace' \| 'upsert'` | `upsert` | create: error if exists; replace: error if missing |
| `removeMissingChildren` | boolean | false | delete existing methods/properties/actions not in `children` |
| `dryRun` | boolean | false | plan: objects to create / overwrite / delete |

`children[]` item:

```
{ kind: 'Method',   name, returnType?, declaration, implementation? }
{ kind: 'Property', name, propertyType, get?: {declaration?, implementation?} | false,
                                       set?: {declaration?, implementation?} | false }
{ kind: 'Action',   name, implementation }
```

`get: false` / `set: false` removes that accessor (read-only / write-only property); omitted = keep
existing, or CODESYS default on create.

Behaviour:
1. Validate everything first: identifiers, kind of existing objects (an existing `Method` cannot become a
   `Property`), duplicate child names, ST only.
   **`type` change of an existing POU is allowed with a warning (decided):** done as backup -> delete ->
   create. Children not listed in `children` are carried over (their text is read before the delete) when
   the new type can hold them; children the new type cannot hold (e.g. methods under a `Function`) are
   dropped, listed in the warning and kept in the backup export. Additional warnings: a `Program` called by a
   task that stops being a `Program` (the task call becomes a compile error), and the number of
   `find_references` hits (instances / calls whose syntax depends on the type). The warning appears in the
   `dryRun` plan as well, so the model can show it before applying.
2. If the POU exists: backup (section 1) before writing.
3. Create/overwrite in order: POU, then children; save once at the end.
4. Any failure in the write phase: restore from backup (or delete the half-created POU in `create` mode),
   reply names the failed step and that the restore ran.
5. Reply: created / replaced / kept / removed objects, then the result of `get_compile_messages` scoped to
   this POU (2.3), so the model sees syntax errors without a build.

API to confirm: `create_action` on POU objects; accessor objects of a property (`Get`/`Set` children,
removing one); `create_pou(... return_type)` for Functions.

### 2.2 `browse_project`

Today the tree exists only as the resource `codesys://project/{path}/structure`.

Description: `Show the project tree or a subtree, optionally with methods/properties/actions, or find objects by glob pattern (e.g. **/FB_*).`

| Param | Type | Default | Notes |
|---|---|---|---|
| `projectFilePath` | string | - | |
| `rootPath` | string | project root | |
| `maxDepth` | int | 10 | |
| `includeMembers` | boolean | false | methods, properties, actions, transitions |
| `glob` | string | - | `*` within one level, `**` any depth, case-insensitive (IEC); matches the path relative to `rootPath` |
| `maxResults` | int | 500 | |

Reply: indented tree, one line per object, `name (type)`; with `glob`, only matching paths grouped under their
common ancestor (as the official tool does). Glob matching in TS (testable), tree reading in Python.

### 2.3 `get_compile_messages` extension (no new tool)

The official `check_for_errors` is a fast check without a build. Here the background precompiler already
posts syntax errors to the Precompile category; `compile_project` re-reads them until stable. Extend
`get_compile_messages` instead of adding a tool:

| New param | Type | Default | Notes |
|---|---|---|---|
| `objectPath` | string | - | only messages whose object path starts with this |
| `waitForPrecompile` | boolean | true | reuse the settle loop of `compile_project` (re-read until two reads agree) |

New description: `Read current compiler messages without a build: precompile syntax errors plus the last build's messages, optionally for one object.`
Open point: whether the precompiler runs in headless mode (probably not). In headless the reply says
`precompile messages unavailable in headless mode; run compile_project`.

### 2.4 Guide resources

Static markdown in `src/resources/`, copied to `dist/` by the build, written by us (English, no text
copied from CODESYS documentation):

| URI | Content |
|---|---|
| `codesys://guide/st-dialect` | CODESYS ST specifics an LLM gets wrong: OOP (`EXTENDS`, `IMPLEMENTS`, `SUPER^`, `THIS^`, `ABSTRACT`, access modifiers), `REFERENCE TO` vs `POINTER TO`, `__NEW`/`__DELETE`, `{attribute ...}` pragmas, `VAR_INST`, `VAR_STAT`, string escapes (`$N`, `$'`), `TIME`/`LTIME`/`DT` literals, typed literals, enum with base type, `S=`/`R=`, FB call outputs `=>`, method/property call rules, common compiler errors and their fix |
| `codesys://guide/workflow` | Recommended tool sequence: `browse_project` -> `get_pou_code` -> `replace_in_pou` / `create_or_replace_pou` -> `get_compile_messages` -> `compile_project` -> `download_to_device`; when to use which write tool |
| `codesys://template/unittest` | **Deferred** (decided): only useful with the CODESYS Test Manager / `TM.Testcase` pattern, not in use now. Cheap to add later as one more static file |

Also add one line to the server `instructions` (MCP initialize) pointing to `codesys://guide/st-dialect`,
because many clients do not list resources on their own.

---

## Step 3 (0.12.0) - probe first

Each item starts with a probe on SP20 P5 (`eval_python`), recorded here as a go/no-go note before any tool
code is written. A no-go drops the tool or switches to the stated fallback.

### 3.1 `get_ide_context`

Description: `Return the open project, active application, the object in the active editor, caret position and selected text (persistent mode only).`

Params: none. Reply:
`{ project, activeApplication, editor: { objectPath, section, caretLine, caretColumn, selection: { startLine, endLine, text } | null } | null }`.

Probe: no scripting API is known for the editor state. Candidates via .NET reflection: the engine frame's
active view (`APEnvironment` / `ComponentManager` -> frame -> `ActiveView`), the ST editor view's text
editor control (selection, caret), mapping the view back to the object GUID -> project path. Also check
that reading it from the watcher thread does not deadlock (runs inside `execute_on_primary_thread`).
Go: object path + selection readable. Partial go: project + active application only (still useful,
equals `get_active_app_as_path`). Headless: tool returns an error.

**Probe result (2026-11-22, SP20 P5): NO-GO.** Engine and frame are reachable (`LibManObject.plugin` `APEnvironment.Engine.Frame`), but while a script runs CODESYS is in a lengthy operation (`LengthyOperationIsActive = True`) and reports no editor views: `Frame.ActiveView` is the Messages view, `EditorViewInFront` is null, `GetEditorViews()` is empty, and `GetEditorViews(projectHandle, objectGuid)` returned nothing for any of the 23 objects of the test project while PLC_PRG was open with a selection. The editor tabs are not in the WinForms control tree either. MCP scripts run the same way (inside a script execution), so they would see the same. The partial variant (open project + active application) adds nothing to `get_codesys_status` and is not built.

### 3.2 `search_libraries`, `get_library_info`

Description (search): `Search installed libraries and the project's referenced libraries for a library, type, FB or function by name.`
Description (info): `Overview of a library (POUs, types, signatures) or the full declaration and comments of one element.`

`search_libraries`: `query` (substring, case-insensitive), `scope: 'installed' | 'referenced'` (default
`referenced`), `kind?: 'library' | 'element'`, `maxResults`.
`get_library_info`: `libraryName` (as in `list_project_libraries`), `element?` (FB/function/type name),
`detail: 'overview' | 'full'`.

Probe:
1. Installed library list: `librarymanager` in `scriptengine` (repositories, `get_all_libraries`,
   `find_library`) - confirm names in the stub.
2. Element content of a **referenced** library: is there a scripting path to the library's POUs and their
   declarations (e.g. the library reference's managed library, or opening the `.library` as a secondary
   project read-only)? Compiled libraries (`.compiled-library`) have no source: check whether signatures
   are still reachable.
Go: library list + element declarations of source libraries. Partial go: list only (then
`get_library_info` is dropped and `search_libraries` covers only library names).


**Probe result (2026-11-22, SP20 P5): GO, both levels.** The scripting API has the library list but no contents. Contents come from `LibManObject.plugin` `APEnvironment`: `LanguageModelMgr.LibraryContexts` / signatures (referenced libraries incl. dependencies: kind, documentation comment, variables with types and comments; compiled libraries included) and `GlobalLibraryBrowser` (every installed library, newest versions: element names and comments, ~6 s). Opening a `.library` as a secondary project was dropped: 98% of the installed libraries are compiled. Implemented as specified, with `scope` `referenced` (default) / `installed`; `get_library_info` falls back to the browser for a library the project does not reference.

### 3.3 Reference-updating rename

**Probe result (2026-11-22, SP20 P5): GO, refactoring service.** The IDE's Refactoring -> Rename engine is reachable (`Refactoring.plugin` `APEnvironment.RefactoringService`) and runs without a dialog: operation factories for objects and variables, `FindCrossReferences` for the dry run, `PerformRefactoring` with a UI object that runs the refactoring dialog's own no-preview apply branch (tree diff view, `Finish(True)`). The textual fallback below is not needed. Additions to the spec: a separate `rename_variable` tool (same engine), and task calls of a renamed program updated by the tool (the refactoring does not cover them).

Extend `rename_object` instead of a new tool:

| New param | Type | Default | Notes |
|---|---|---|---|
| `updateReferences` | boolean | false | keeps today's behaviour by default (no silent breaking change) |
| `dryRun` | boolean | false | list of references that would change |

Description: `Rename a project object; with updateReferences also rewrite references in all textual code. Fails and restores if references cannot be updated.`

Probe: is the IDE refactoring service (Refactoring -> Rename) reachable via reflection without a modal
dialog? Go: use it, `dryRun` from its preview if available.
Fallback (no-go): composite inside one script:
1. Backup all objects that `find_references` reports (section 1 backup, one export per object).
2. `rename()` the object, then word-boundary rewrite in textual bodies, **skipping comments and string
   literals** (needs a small ST tokenizer; the same fix goes into `rename_symbol` and `find_references`,
   which today match inside comments and strings).
3. Qualified forms: `OldGvl.x`, `OldEnum.Value`, `OldFb.Method` patterns included; members with the same
   name in other scopes are a known false positive, listed in `dryRun` for review.
4. `get_compile_messages` (2.3); if the error count grew, restore all backups and fail with the new errors.
Never for applications (pitfall 19) or system nodes.

---

## Decisions (review 2026-11-18)

1. `replace_in_pou`: edits computed in TS, write guarded by `expectedHash`. Accepted.
2. `configure_task` reordering: wanted if the API allows it, not required (`position`, see 1.4).
3. `create_or_replace_pou` type change: allowed, with warnings (see 2.1).
4. Unit test template resource: deferred until the Test Manager pattern is used.
5. `rename_object updateReferences`: default `false`. Accepted.
6. Step 3 starts with library documentation (3.2), then `get_ide_context`, then the rename. Probes and tests
   run on a test project only.
