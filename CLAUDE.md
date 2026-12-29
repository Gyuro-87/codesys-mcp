# CLAUDE.md - codesys-mcp

Orientation for a future Claude / agent session working on this repo. Read first.

## What this is

`codesys-mcp` is an MCP server that wraps the **CODESYS V3.5 IDE scripting API** (IronPython 2.7) as MCP tools. It is a standalone project maintained by László Gyurkovics (`Gyuro-87`) in [Gyuro-87/codesys-mcp](https://github.com/Gyuro-87/codesys-mcp). The only git remote is `mine` (push here: `git push mine main`, `git push mine vX.Y.Z`). Parts of the code come from an earlier MIT-licensed project: the copyright notices in `LICENSE` must stay. Session files live in `%TEMP%/codesys-mcp/`.

- **Target runtime:** Windows + **CODESYS V3.5 SP20 Patch 5** (the maintainer's production version; everything in 0.7.0 is live-verified there) + Node 18+. SP19 is reported to work but not verified here. Not portable. The tool is project-independent; never add names or data of a specific PLC project to code, tests or docs (use neutral examples such as `GVL.astRows[5]`, `TL_Status`).
- **SP21+ persistent mode is currently broken.** The watcher's `se.system.execute_on_primary_thread()` call no longer exists in SP21 P5 / SP22 P1 (and possibly earlier patches — SP21 P3 release note `CDS-94322 "Scripting: Context object for Python calls needed"` is the closest paper trail but unconfirmed). Symptom: every persistent-mode tool call returns `Marshal error: The functionality 'system.execute_on_primary_thread(...)' is no longer supported`. Headless mode (`--noUI` per command) is unaffected. The fix is well-understood (single-thread watcher + `se.system.delay()` between polls — see [phobicdotno/Codesys-MCP-SP21-plus](https://github.com/phobicdotno/Codesys-MCP-SP21-plus) v0.4.2 for the reference implementation) but not yet adopted here. See known pitfall #12 and the deferred-work entry.
- **Wire format:** stdio JSON-RPC (MCP) on the outside; file-based IPC on the inside.
- **Two execution modes:** `persistent` (CODESYS UI stays open, watcher.py running, commands marshalled onto its primary thread) and `headless` (`--noUI` spawn-per-command). Persistent is the point of the project; headless is `--mode headless` (the only SP21+-compatible mode until the watcher rewrite lands) or, in persistent mode, an explicit opt-in fallback (`--fallback-headless`). Without that flag, calls made while no persistent instance is available go to `UnavailableExecutor` and fail with a recovery hint; do not reintroduce a silent headless fallback. Headless UTF-8 handling is not live-verified.
- **Opt-in tools:** `eval_python` is registered only with `--enable-eval`.

Read `README.md` for tool surface, `ARCHITECTURE.md` for IPC details, `CHANGELOG.md` for the per-version journey.

## Hard architectural constraints (don't fight these)

1. **IronPython 2.7 inside CODESYS.** Scripts run there, not in CPython. No `f""` strings, no `print()` parens, no `nonlocal`, `unicode` is a separate type from `str`, ints can be `long`, `range()` returns a list. The default `json.dumps(..., ensure_ascii=True)` calls a defective decode path that crashes on cp1252 bytes - **always use `ensure_ascii=False` and emit utf-8 via `_text_utils.emit_result()`**.
2. **ASCII-only Python source** (no `# -*- coding -*-` header in current scripts). Em-dashes, smart quotes, `§` are forbidden in source. The static checker `dev/check-scripts.ps1` enforces this; run it before every commit.
3. **CODESYS scripting API is single-threaded.** Current watcher marshals from a .NET background thread onto the IDE's primary UI thread via `se.system.execute_on_primary_thread()` (src/scripts/watcher.py:230). A long-running script (regex DoS, big bulk read) freezes the IDE. **This API was removed in SP21+** — see pitfall #12. The forward fix runs the watcher directly on the primary thread and yields via `se.system.delay()` between polls; the IDE stays interactive because `system.delay()` services the message loop. Until that rewrite ships, SP21+ users must run with `--mode headless`.
4. **`scriptengine.online` ops need an executor frame on real PLCs.** `create_online_application`, `oa.login`, `oa.start`, `oa.read_value`, `oa.set_prepared_value`, etc. raise `InvalidOperationException: Stack empty.` from a pure IPC-driven script — the IDE-internal `_executionStack` is only populated by the script executor's `Executing` event, which the IPC bridge bypasses. Fixed in 0.6.3 by `ensure_online_connection.py`: reflects into `scriptengine.online._executor` and routes every online call through its public `ExecuteSource(source)` method (see `with_executor`). **When writing a new online tool, wrap each `online_app.X(...)` call in `with_executor(online_app.X, ...args)`** — without it the call hits Stack empty on real PLCs.
5. **`set_pou_code` auto-saves to disk.** UI Ctrl+Z does NOT recover prior content. Read before overwriting; treat the project file as the source of truth, not the IDE buffer.

## How scripts are delivered

Scripts in `src/scripts/*.py` are **templates with `{KEY}` placeholders**. They are NOT imported by Python; they are **concatenated at the TS layer** via `ScriptManager.prepareScriptWithHelpers(name, params, helpers)`:

1. Helper files (e.g. `_text_utils`, `ensure_project_open`, `find_object_by_path`) are loaded and concatenated first.
2. The main script is appended.
3. `interpolate()` runs `{KEY}` substitution with **automatic Python string escaping** (`pyEscape` in `script-manager.ts`). Use `{KEY:raw}` to bypass escaping (rare; only `set_pou_code` declaration/implementation use this).

**Consequence:** helpers and the main script share module scope. A function defined in `_text_utils.py` is callable from any script that includes it. Variables like `PROJECT_FILE_PATH = "{PROJECT_FILE_PATH}"` declared in a helper are visible to the main script. **If a tool script uses a name, either it or one of its declared helpers must define it.** (See "Known pitfall" #1.)

## Substrate primitives that earn their keep

These exist for real reasons. Don't simplify them away without reading their CHANGELOG entry first.

| Primitive | File | Why it exists |
|---|---|---|
| `ExecutorProxy` | `src/executor-proxy.ts` | Stable proxy reference + readiness-promise gate so persistent-mode auto-launch doesn't race with in-flight tool calls. The `swapVersion` counter handles the case where `launch_codesys` and the background auto-launch race; minor surface, leave it. |
| `### RESULT_JSON ###` markers | `src/scripts/_text_utils.py` (`emit_result`) + `src/result-parser.ts` (`parseResultJson`) | Standardised structured-payload channel that survives interleaved DEBUG/print noise. The parser scans from `lastIndexOf(START)` so a stray marker copy in debug output doesn't confuse it. |
| `_text_utils._to_unicode` | `src/scripts/_text_utils.py` | Coerce CODESYS-returned bytes (frequently cp1252) to unicode before json.dumps. Without this every script crashes on POU comments containing `§`. |
| `_text_utils._json_default` | same | Coerces .NET-backed `long` sentinels (e.g. message position 281474976710655L) into ints. Without it, `json.dumps` raises TypeError on real compile messages. |
| `ensure_project_open` (helper) | `src/scripts/ensure_project_open.py` | Mutator helper. Opens the project if none is open; with another project primary it fails at once (`PROJECT_MISMATCH`, never switches since 0.23.0; switching is `open_project` / `close_project` via `_project_switch.py`, which refuse with unsaved changes or a PLC login). Declares `PROJECT_FILE_PATH = "{PROJECT_FILE_PATH}"` so any script using it for free. |
| `require_project_open` (helper) | `src/scripts/require_project_open.py` | Read-only sibling. Raises if the requested project isn't currently primary; never opens or switches. Use this in resource handlers and read-only tools (inspect_device_node, create_project_archive). Also declares `PROJECT_FILE_PATH`. |
| `find_object_by_path_robust` | `src/scripts/find_object_by_path.py` | Walks a slash- or dot-separated path under a start node. Refuses ambiguous matches (returns `None` rather than picking a winner). Used by every CRUD script. |
| `with_executor` + `resolve_device_address` (helpers) | `src/scripts/ensure_online_connection.py` | `with_executor(fn, *args)` drives every `scriptengine.online` / `OnlineApplication` call inside an `ExecuteSource` frame so the IDE-internal `_executionStack` is populated; without it, online ops raise `Stack empty` from IPC scripts. `resolve_device_address` scans the gateway after `set_gateway_and_address(IP)` and re-sets the device to the scan node form (V3 login routes by node, not IP). Both fall back gracefully on SPs where the API differs. See known pitfall #5. |

## Substrate that was deliberately deleted (don't bring back as bandaid)

| Removed | Reason | If you're tempted to add it back |
|---|---|---|
| `MutationTracker` (0.6.1) | Lossy heuristic - tracked only TS-side mutator calls, missed IDE edits and watcher restarts; produced one warning string that a static note delivers identically. | Verify the new use-case isn't authoritative on the TS side either. The CODESYS compile cache is the truth, not us. |
| Script-template cache (0.6.1) | Solved an imaginary perf problem (~1ms vs ~100ms CODESYS calls); existed because it broke template iteration during dev. | Don't. Disk reads aren't the bottleneck. |
| `formatMutatorResponse` (0.6.1) | Just `markMutated` + `formatToolResponse`. Vestige of the removed tracker. | Use `formatToolResponse` directly. |
| Per-script `try/except: print SCRIPT_ERROR; sys.exit(1)` boilerplate | Audit flagged it; held back because `SCRIPT_SUCCESS` is load-bearing (server.ts checks `output.includes('SCRIPT_SUCCESS')`). The watcher already catches uncaught exceptions cleanly. | If you tackle this, it's its own release - touches every script. |
| `simpleTool()` registration helper | Audit recommended; held back because ~30% of tools have bespoke parsing (`compile_project`, `read_variable`, `monitor_variables`, `search_code`, `rename_symbol`). | Possible future cut, but verify the helper actually fits the bespoke shapes before generalizing. |

## Conventions

### Adding a new tool

1. Write `src/scripts/<name>.py`. Start with a placeholder block:
   ```python
   import sys, scriptengine as script_engine, traceback

   PARAM_A = "{PARAM_A}"  # always use placeholders for inputs

   try:
       primary_project = ensure_project_open(PROJECT_FILE_PATH)
       # ... do the work ...
       emit_result({u"key": value})  # if structured output needed
       print("SCRIPT_SUCCESS: <one-line summary>")
       sys.exit(0)
   except Exception as e:
       print("Error: %s\n%s" % (e, traceback.format_exc()))
       print("SCRIPT_ERROR: %s" % e)
       sys.exit(1)
   ```
2. Register in `src/server.ts`:
   - Use `s.tool(name, description, zodSchema, handler)`.
   - **Description: ~150 chars max.** It loads into every model turn.
   - For mutators: helpers `['_text_utils', 'ensure_project_open', 'find_object_by_path']`.
   - For read-only: helpers `['_text_utils', 'require_project_open', 'find_object_by_path']`.
   - For non-project-state (global like `list_device_repository`): just `['_text_utils']`.
   - Use `formatToolResponse(result, successMessage)` for plain-text response, or `parseResultJson<T>(result.output)` for structured returns.
3. Run `pwsh dev/check-scripts.ps1` (ASCII + template-reference check).
4. `npm run build && npm test`.
5. After Python script changes: no MCP restart needed (cache removed in 0.6.1; templates read from disk every call).
6. After TS changes: `/mcp` reconnect required.
7. Update `README.md` tool table and `CHANGELOG.md`.

### Choosing the right helpers

- **Read-only tool that needs the project loaded** → `require_project_open` (raises if wrong project is primary; never switches). Use in resource handlers.
- **Mutator** → `ensure_project_open` (opens when nothing is open; never switches).
- **Global state, no project** → no helper. Just `['_text_utils']` if you emit RESULT_JSON.

### When NOT to escape strings yourself

`pyEscape()` in `script-manager.ts:interpolate()` runs on every `{KEY}` substitution. Don't double-escape in the script. The one exception: `set_pou_code.py` does its own targeted escape inside triple-quoted code blocks (uses `{KEY:raw}` to opt out of central escaping for the code body). Don't add new uses of `{KEY:raw}` without thinking carefully about injection.

### When NOT to add multi-version API probes

The `set_device_parameter.py` and `create_project_archive.py` scripts have multi-method probes (`add_device.py` and `list_device_repository.py` had them too until 0.8.0, where they were replaced by the SP20 P5 stub API: `device.add(...)`, `entry.device_id` / `entry.device_info`). Some are grounded in real SP-version differences; some are speculative defensive code. **Only add a fallback when you've actually hit the divergence.** A speculative `try X except Y try Z` chain hides bugs.

## Known pitfalls (the recurring ones)

1. **`PROJECT_FILE_PATH` not defined** if your script uses `ensure_project_open(PROJECT_FILE_PATH)` or `require_project_open(PROJECT_FILE_PATH)` but doesn't declare the placeholder. Fixed in 0.6.2 by having both helpers declare it themselves; if you write a NEW helper, declare it there too.
2. **Em-dashes / smart quotes / `§`** in `.py` source crash IronPython without a coding header. `dev/check-scripts.ps1` catches this. Run before commit.
3. **`json.dumps` default `ensure_ascii=True` crashes** on cp1252 bytes returned by CODESYS textual fields. Always `ensure_ascii=False` + emit utf-8 via `emit_result()`.
4. **Claude Code ends the server's whole process tree** on `/mcp` and on exit (closed stdin first, then a hard kill on Windows: the SIGINT/SIGTERM handlers never run). A CODESYS spawned by the server died with it and lost unsaved edits, leaving `<project>.~u` (probe L3). Since 0.23.0 `launcher.ts` starts CODESYS through a short-lived PowerShell (`spawnOutsideTree`, PID from `Start-Process -PassThru`), so it has no living parent in the tree; there is no exit event, the 2 s health check notices a dead CODESYS. Don't go back to a direct `spawn` for persistent mode. The server stops on a closed stdin and closes CODESYS only when nothing is unsaved and no application is logged in to a PLC (`shutdown('keep')`; closing a logged-in project asks "This operation will close all connections and logout" in a modal dialog, 0.23.1 F4: the quit script keeps CODESYS open then, in every mode, via `OnlineMgr.GetLoggedInApplications(False)`); the next server adopts it. A lock file of a dead CODESYS blocks opening (`... currently in use by '<user>'`): delete it when no CODESYS runs.
5. **Online ops historically raised `Stack empty` from IPC scripts** (see hard constraint #4). Fixed in 0.6.3 — `ensure_online_connection.py` now exports `with_executor(fn, *args)` which reflects into `scriptengine.online._executor` and runs the call inside an `ExecuteSource(source)` frame. Every online tool (`connect_to_device`, `download_to_device`, `start_stop_application`, `get_application_state`, `read_variable`, `write_variable`, `force_variable`, `release_force`, `list_forced_variables`, `monitor_variables`) routes through this. On SPs where the private `_executor` field is renamed, `with_executor` degrades to a direct call and the helper raises an actionable error pointing at the manual `Online -> Login` IDE workaround. Plus: `connect_to_device` now calls `resolve_device_address` after `set_gateway_and_address(IP)` to re-resolve the device address from the IP-encoded form (`0192.0000.0002.0247`) to the gateway-scan node form (`0301.10F7`) that V3 login actually routes by — without that step, login raises `Network error: No route to host` even when IP-level routing is fine.
6. **`set_pou_code` empty-string semantics**: passing `""` for `declarationCode` or `implementationCode` is **a no-op**, not a clear. To explicitly clear a section, pass a single-line placeholder like `// cleared`. Hardened in 0.5.2 with explicit `UPDATE_DECL/UPDATE_IMPL` flags.
7. **`add_library` placeholder format**: bare names like `"Util"` fail with "placeholder library X could not be resolved". Pass the fully-qualified Library Manager string: `"Standard, * (System)"`.
8. **`set_default_credentials` rejects empty username** with `ValueError`. The Zod schema enforces `username.min(1)`. For no-auth runtimes, **do not call set_credentials at all**.
9. **DUT names with `.`** are rejected by CODESYS. Don't use dots in identifier names (they're parsed as namespace separators).
10. **`set_pou_code` content not formatted for diff inspection.** Every successful call hits disk and the project file's XML changes. There's no staging. Always read before overwriting; keep prior content in conversation context.
11. **The simulation getter is `get_simulation_mode()`**, not `is_simulation_mode` (that attribute does not exist; reading it made `set_simulation_mode` report `None` until 0.21.0). Readable offline on Control Win and Control for Raspberry Pi SL (probe G2). In simulation `get_device_identification()` reports another device (type 4097) and the node address is `0000`.
12. **`se.system.execute_on_primary_thread()` is gone in SP21+.** The current watcher's marshalling call (watcher.py:230) raises on SP21 P5 and SP22 P1; the SP21 P5 stub `ScriptLib/Stubs/scriptengine/ScriptSystem.pyi` has zero matches for `primary_thread|invoke|marshal|dispatch|defer|async`. Persistent mode boots cleanly (ready.signal fires before the first marshal) and then every tool call fails with `Marshal error: The functionality 'system.execute_on_primary_thread(...)' is no longer supported`. **There is no per-command auto-fallback** — `--fallback-headless` is launch-time only. Workarounds: (a) restart with `--mode headless` (CODESYS spawns per-command, no marshalling, works on SP21+), or (b) apply the watcher rewrite documented in the deferred-work section. SP21 has NOT been verified by this project (production is SP20 P5); the breakpoint between P0 and P5 is unknown. If you're on SP21 and getting "Marshal error", that's this issue.

13. **Visualization scripting API has no stub.** `ScriptDriverVisualization.plugin` (SP20 P5: 4.7.0.0) adds `create_visualobject`, `visual_element_list`, `input_action_factory`, `create_frame_reference` and `get_property`/`set_property` on elements; `dir()` on the proxies shows nothing, the surface was found by .NET reflection (`GetType().GetMethods()` on the plugin assembly). Property paths are the localized display names of the property editor (`LocalizedProperties.Singleton.GetName(typeNode)`), not the internal `m_...` paths. See `dev/VISU_NATIVE_FORMAT.md` and `_visu_utils.py` header.
14. **Visualization element `id` is reused after a delete.** Use `ReadOnlyElement.Identification` (GUID) as the stable key.
15. **`create_frame_reference(name)` never fails** for a non-existent visualization; check existence first. Frame parameters (`References.<VIS>.<param>`) only exist if the referenced interface was valid when the reference was set and the device is installed (not with the uninstalled `PLCWinNT` of `Standard.project`). After an interface change, `set_frame_references([])` then the old list re-resolves the parameters and keeps their values; setting the same list again does nothing. The batch command `visual updateframeparametersall` needs undocumented arguments; don't use it.
16. **Native replace import drops children of a non-recursive export.** Always `export_native(path, True)`. Never write the Visualization Manager or `__VisualizationStyle` (a VM replace lost WebVisu/TargetVisu and the VisuElems libraries).
17. **`add_element_copy` copies the element name** (duplicate-name compile error) and text field / check box / combo box have no `VisualElementType` value: they come from `src/scripts/assets/visu_templates.export` (regenerate the catalog with `dev/visu-catalog-gen.py` after changing it). `get_property` returns .NET `Int16`/`Int32`, not Python `int`; `Type of element` reads back empty on fresh elements (shape: `m_StaticType` member). `open_project` does not switch away from another open project ("A primary project is already open"). **Regenerate the catalog only on a project with an installed device**: with the uninstalled `PLCWinNT` of the probe project that holds `VIS_Templates` many paths are missing (`Center.*`, rotation, most TextField / ComboBox paths); there, append the new type's entry to the existing catalog instead. Some expression properties sit under group nodes without display text (Web Browser `Control variables.URL/Show/Back/Forward`) and are listed in `VU_TYPE_EXTRA_PATHS` (`_visu_utils.py`) and `TYPE_EXTRA_PATHS` (generator).
18. **Start visualization = `ViewSettings.StartVisu` of WebVisu / TargetVisu, no scripting API.** Written through the object manager (`GetObjectToModify(handle, guid)` -> `Object.ViewSettings.StartVisu` -> `SetObject(mo, True, None)`, `_visu_utils.vu_set_start`); a native replace import works for WebVisu but is *skipped* for TargetVisu. CODESYS makes the first visualization of an application (the one that creates the Visualization Manager, VISU_TASK, GlobalTextList and the project-level Library Manager) the start visualization, even with an interface, which is a compile error ("... is not instantiated"); an empty one is warning C373.
19. **Renaming an application always asks a modal question** ("no online change on this application will be possible any more"), via `ScriptObject.rename` and `ObjectManager.RenameObject` alike; `system.prompt_answers` does not catch it (no message key). Never rename applications from a tool.
20. **`add_input_action` does not commit the action.** The action is stored, but the generated input code of the visualization is refreshed only by the next modification, so the action added last (typically the navigation button at the end of a screen) is dead at runtime while compile and `get_visualization` look fine. `vu_add_action` writes `Position.X` back with its own value after every `add_input_action`; keep that when touching the action code. Found in WebVisu, 0.9.0. The same holds for a removal: without the write-back a removed action keeps running, even after a project reopen, a full compile and a full download (`vu_commit_actions`, 0.19.0 probe A3).
21. **`task.pous` (`ScriptPouObjectList`) has no stub and cannot remove.** Members (reflection, SP20 P5): `add(pou_name, comment)`, `insert(index, pou_name, comment)`, `replace(index, pou_name, comment)`, `remove(Int32 index)`, `remove(String pou_name)`; iterating yields the names, `Item[i]` a tuple. `remove(pou_name)` returns without error and removes nothing; `remove(index)` raises "...not found in the specified Collection". `_task_utils.tk_remove_call` removes through the object manager instead (`GetObjectToModify(handle, guid)` -> `TaskObject.POUs` (`_3S.CoDeSys.TaskObject.PouObjectList`, `RemoveAt(int)`, items with `Name`) -> `SetObject`) and re-reads the list. `configure_task` compares the final call list with the plan before saving.
22. **Library contents have no scripting API.** `scriptengine.librarymanager` lists libraries only (`find_library` wants the full display name `Standard, 3.5.18.0 (System)`, not the title). Contents come from `LibManObject.plugin` `APEnvironment`: `LanguageModelMgr.LibraryContexts` / `FindSignaturesByName(projectHandle, appGuid, callingObjectGuid, name)` for the libraries loaded for the project, `GlobalLibraryBrowser(ManagedLibraryMgr, None, newestVersionsOnly)` for all installed ones (~6 s). See `_lib_utils.py`. Library paths in the language model are lower-case (`standard, 3.5.18.0 (system)`).
23. **Open editors / caret / selection are not readable from a script.** During any script execution `Frame.LengthyOperationIsActive` is true and the frame reports no editor views (`ActiveView` = Messages view, `EditorViewInFront` null, `GetEditorViews()` and `GetEditorViews(handle, guid)` empty; editor tabs are not WinForms children). Probes 7-10 (0.13.0 work); `get_ide_context` was dropped for this reason. Don't retry without a new idea (e.g. reading the state outside a script execution).
24. **Refactoring needs the dialog's apply step.** `RefactoringService.PerformRefactoring(op, ui)` changes a snapshot project and returns True even if nothing reaches the real project: the transfer is the refactoring dialog's job (tree diff view `DisplayTwoProjects` -> `SetAllAccepted(Content)` -> `Finish(True)`). `_refactor_utils.RefactoringUI` wraps the real `RefactoringDialog` unshown and invokes its no-preview branch (`DialogResult = OK`, `ApplicationIdleLoadView`, `OnFormClosed`) by reflection. `clr.AddReference` of `refactoring.dll` is refused by the sandbox; use `clr.GetPythonType(assembly.GetType(...))`. Task calls of a renamed program are not refactored (`refactor_rename.py` updates them). Rename POUs / types / GVLs with `CreateRenameSignatureOperation`; `CreateRenameLanguageModelProvidingObjectOperation` renames only the object, not its uses.

25. **`get_property` / `set_property` resolve only paths backed by an existing, visible member.** A path whose member is not in the element's member list fails with "The property <...> was not found" although its node is in the description tree; a member holding the default value is dropped when the object is stored (new Button / Rectangle / Polygon / Pie: no `m_bUseGradient`). After resetting such a member to the default, `get_property` may still answer while `set_property` fails. Such paths go through `VU_LAZY_MEMBERS` (`vu_lazy_read` from the member list, `vu_lazy_write` via `GetObjectToModify` -> `VisualObject.VisualElemList` -> `MemberList` (`VisualElemMember(Id, path, Value)`) -> `SetObject`). Node attributes also hide paths: `VisibleIf` (e.g. `Radius setting.Value` only with `Radius = VISU_ST_EXPLICIT`) and device checks (`CheckTVSupport=ConfigurableRoundRectRadius`: radius only on devices that support it, not on Control Win; `CheckSupportGradientFill` did not block the gradient member on Control Win). The catalog generator therefore misses such paths; add them by hand.

26. **PLCopenXML export (`export_xml`) facts, SP20 P5.** The second positional argument is the reporter: use keywords (`objects=, path=, recursive=`); without `path` it returns the text. An IL body is dropped silently (empty `<ST>`). The export of a method / action / transition also holds the body of the owner POU; a property accessor exports nothing alone, only through its property with `recursive=True`. Bodies are stable across a project reopen, only the header timestamps change. `import_xml` keeps the wires of a CFC exported by CODESYS (a hand-written file did not get them). Always export with `declarations_as_plaintext=True` for a re-import (otherwise declarations are reformatted and `PERSISTENT RETAIN` is lost) and always pass a conflict mode / reporter (default: a silent copy `GVL_1`); `Replace` keeps the GUID of the object but not of its children and moves it to the import target. FBD, LD and IL share `NWLImplementationObject`; `DefaultViewMode` (`Fbd` / `Ld` / `Il`) tells them apart. Details: probe notes in `dev/SPEC_SOURCE_MIRROR.md`.
27. **Native export is not a stable text format** (SFC step names / attributes and generated visualization members change after a project reopen) and asks a modal overwrite question if the target file exists: always export to a new file name.
28. **A property accessor cannot be added by script.** `create_property` always creates Get and Set; a removed one does not come back (`create_method` does not exist on properties). Folders: `create_folder` returns `None`, look the child up. A folder is not exportable to PLCopenXML, only its contents. An IL body exports as empty ST, so a PLCopenXML replace would erase it: `plcopen_import.py` blocks it.
29. **A clean compile does not prove the visualization works.** With a visualization library removed from the Library Managers (seen with `VisuElemMeter`, SP20 P5), `compile_project` reported 0 errors and 0 warnings although the project had meter elements: the visualization code was apparently skipped without a message. Adding a meter made CODESYS add the library back. After library changes, check `list_project_libraries` and test the visualization at runtime (WebVisu); don't take 0/0 as proof.
30. **Meter and bar display re-round the scale end on every scale write** (end = start + n * main scale, rounded up), also when only the main scale or the start is written: main scale 25 -> 30 on a 0..100 scale silently stores the end as 120. `vu_set_props` writes the main scale first and reports every value that ends up different from the request, or changed without being asked (`vu_scale_effects`, `warning` in the change list).
31. **Input actions are removed through `InputConfiguration.SetInputActions`.** The scripting element has no remove method and `InputEvent.Actions` is a plain array. `GenericVisualElem.SetInputActions(IInputEvent, IEnumerable<IInputAction>)` is an explicit interface member: IronPython reports no such attribute and `GetType().GetMethods()` does not list it. Route (`_visu_utils.vu_remove_actions`): `GetObjectToModify(handle, guid)` -> element of `Object.VisualElemList` by `Identification` -> `el.InputConfiguration.SetInputActions(ev, array)` (array with the element type of `ev.Actions`) -> `SetObject(mo, True, None)`, then the pitfall 20 write-back, then re-read and compare. An event whose last action is removed disappears. GUIDs, z-order and frame references stay. `input_action_factory` creates only `ChangeVisuInputAction`, `InputBoxInputAction` and `STSnippetInputAction`; other removed types (dialogs, frame switches) come back only from the backup.

32. **Writing and forcing go through the prepared values of the IDE session** (`_online_values.py`, probes F1-F6 and W1-W9 in `dev/SPEC_ONLINE_SAFETY.md`). `set_prepared_value(expr, value)` + `write_prepared_values()` writes once; `force_prepared_values()` forces. Both commit **every** prepared value, also those the user prepared in the IDE, so the tools refuse while foreign prepared values exist; `set_prepared_value(expr, '')` clears one. A single release is `set_unforce_value(expr, restore)` + `force_prepared_values()` (`write_prepared_values()` raises "Error in the application." on such an entry). The forced / prepared lists name a variable as it was first referred to in the session: a local forced in a POU editor comes back as `iD`, not `PLC_PRG.iD`, cannot be read by that name, and later script references to it are listed as `iD` too (`ov_match`); the full path releases it. Committed values (force, restore) can arrive a moment after the call returns: read back with a short wait. Forces survive logout, application stop and CODESYS exit; an online change or a full download removes all of them without a question. A script logout with active forces asks nothing (SP20 P5). Never call `force_prepared_values` to "write": that was the 0.19.0 behaviour of `write_variable`.

33. **Gated online tools answer with a preview; `confirm_online_action` runs it** (`src/online/gate.ts`, `src/online/audit.ts`, `src/gate-preview.ts`, `_online_target.py`; spec step 2 and its 0.22.0 follow-up). `write_variable`, `force_variable`, `release_force`, `download_to_device`, `start_stop_application` run their script with `GATE_B64` `{mode:'preview'}` (changes nothing, emits `{gate:{target,state,loggedIn,forced}, preview}`); the gate stores the whole `GatedSpec` with the code and a server-written summary, and `confirm_online_action(code, summary)` runs it with `{mode:'run', expected}` after a character-exact summary match. The script calls `ot_check` right before the action and prints `GATE_REFUSED: ...` on a change. Only `confirm_online_action` carries `requiresUserInteraction` (one prompt per action). A new mutating online tool must go through `runGated` / `executeGated` in `server.ts` (audit `start` before the action, `superseded` after a success); `gate.ts` / `audit.ts` stay free of CODESYS. Trusted targets are `<gateway>[@host:port]/<node>`: the gateway name is free text and the default gateway GUID (`52fb7373-...`) is the same everywhere, so `gatewayAddress` (`config_params` `{0: host, 1: port}`) decides; a name-only entry needs loopback + port 1217. Scan facts (G1, G4): the scan `device_id` Id is decimal, the descriptor id hex (`'4'` = `'0000 0004'`); the node address holds only the host part of the IP, so the node is never chosen from the IP. Without a login the forced / prepared lists are empty, not an error (G5): use `ot_forced` (None when not logged in). In simulation the device identification is another device (type 4097) and the node is `0000`. A killed CODESYS fails the pending call at once (`CODESYS_GONE_PREFIX`, `IpcClient.setDeathProbe`); the audit `start` stays open until a later success supersedes it.

34. **A call over its time limit keeps running in CODESYS** (0.23.0, spec `dev/SPEC_RELIABILITY.md`). The watcher has no limit (it marks a started command with `results/<id>.started`); after the TS timeout `IpcClient` throws `StillRunningError` (or `DialogPendingError` when a modal dialog holds it), keeps the command as `running`, refuses every new call with `BusyError`, and `collectLate()` picks up the result (status shows it once; `onLateResult` closes the audit line of a gated action). A command never started is withdrawn. The command carries the tool name; watcher 0.5.0 writes it with the start time into the marker (JSON) and the result, so the next server after `/mcp` adopts a still running command with its name and reports a result that came between two servers (`cleanStaleFiles`, never delete it unseen). `stopping.signal` in the session dir: the stopping server decides whether CODESYS quits; a server starting meanwhile waits (`waitForStoppingServer`). `scriptengine.projects` is not iterable on SP20 P5: always `projects.all` (keep the fake in `reliability.test.ts` non-iterable). `project.dirty` is reliable (probe L1), but writing the device address marks the project dirty even with the same value: write it only when it changes. `project.close()` with unsaved changes loses them silently, without a dialog (probe L2): always check `dirty` before closing. Replies to a script that succeeded with an unreadable RESULT_JSON go through `unreadableResponse`; never `formatToolResponse(result, '')` (a unit test greps for it).

35. **Never log in with `OnlineChangeOption.Keep`.** The stub says "Do not online update. Do not download", but on SP20 P5 `login(Keep, False)` performs an online change when the project code differs from the PLC (0.23.1, finding F1 in `dev/SPEC_RELIABILITY.md`; seen three times, no prompt with a message key, the build log says "The code of the following POUs will be downloaded"). Log in with `login_without_transfer(target_app)` (`ensure_online_connection.py`): the IDE's own `OnlineManager.APEnvironment.OnlineMgr.GetApplication(guid).Login(False)` (no transfer, also in a fresh CODESYS process, env credentials apply inside `with_executor`), then `compare_plc_code`: `application.generate_code()` and the compile context ids (`GetCompileContext(guid).CodeId` / `DataId`) against `ioa.CodeId` / `DataId` (a `build()` leaves the ids 0; on compile errors `generate_code` does not raise and the context is `None`). No fallback to Keep. A unit test (`keep-login.test.ts`) fails on any `.login(... Keep ...)` in a script.

## Development workflow

```powershell
# Static checks (ASCII, template-reference resolution, orphan scripts)
pwsh dev/check-scripts.ps1

# Build (cleans dist/, runs tsc, copies scripts/)
npm run build

# All tests (403 currently; codesys-detect registry parsing fails off Windows)
npm test

# Type check only
npm run typecheck
```

After Python script edits: just rebuild; the in-process script-manager reads templates from disk every call (no cache; removed 0.6.1).

After TS edits: `/mcp` reconnect required (the host has the compiled JS in memory).

Release: pick the version by semver: any new feature (new tool, parameter or user-facing behavior) bumps the minor version (`0.7.x` -> `0.8.0`); only a fixes-only release bumps the patch. Bump `version` in `package.json` (and `package-lock.json`), move the CHANGELOG `unreleased` section to the version with its date, commit, then tag `vX.Y.Z` and push the commit and the tag to `mine`. The running server reports the version from `package.json`.

- Release commit: `chore(release): X.Y.Z - <short summary>`.
- Annotated tag: `git tag -a vX.Y.Z -m "X.Y.Z: <short summary>"` (the tag subject becomes the release title).
- The GitHub Release is made by `.github/workflows/release.yml` from the CHANGELOG section `## X.Y.Z` when the tag is pushed (a manual run creates the missing releases of all version tags). After the push, check that the release exists.

Smoke-test recipe for live verification: `dev/SMOKE_TEST.md`.

## Working preferences

- **Honest engineering review** over papering over rough edges. The user actively wants to know about regressions, capability gaps, and over-engineering.
- **Production target = CODESYS V3.5 SP20 Patch 5 on Windows.** Do not upgrade-proof speculatively: the visualization tools use an undocumented, reflection-discovered API (pitfall #13) that a new SP can break, so an SP upgrade needs a full smoke test (`dev/SMOKE_TEST.md`). SP21+ additionally needs the watcher rewrite (pitfall #12).
- **Write in English** in code, comments, commits and docs of this repo; the maintainer converses in Hungarian.
- **Audit-then-implement, not implement-then-discover.** When something needs major change, multi-agent paper audit first. The audits in 0.6.0 / 0.6.1 / 0.6.2 caught real bugs; the agents ARE the right tool for design review.
- **Live tests catch what static analysis can't.** The 0.6.2 BLOCKERs (`PROJECT_FILE_PATH` NameError, `list_device_repository` SP21 API mismatch) only surfaced in live `/mcp` calls. Always smoke-test after big changes.
- **Tool descriptions are model-facing, not user-facing.** Keep them tight (~150 chars). Detail belongs in parameter `.describe()` or the README.
- **Don't trust the CODESYS scripting API to be uniform.** Probe attributes before reading; coerce values defensively (use `_to_unicode`, `_json_default`); RESULT_JSON wraps the structured channel so DEBUG noise doesn't break parsing.

## Deferred work (capability backlog)

From the v0.6.2 deep-test audit + the 2026-05-19 SP21+ regression audit. None are "in progress"; flag if you start one.

- **SP21+ watcher rewrite (forward-compat blocker, not a capability gap).** Replace the .NET background thread + `se.system.execute_on_primary_thread()` model with a single-threaded loop on the primary thread yielding via `se.system.delay(50)`. Reference implementation: [phobicdotno/Codesys-MCP-SP21-plus](https://github.com/phobicdotno/Codesys-MCP-SP21-plus) v0.4.2 (specifically `src/scripts/watcher.py`). Scope is contained — `watcher.py` only, TS side unchanged (`launcher.ts` already only polls for `ready.signal` and doesn't care if the script returns; under the new model the script runs forever and that's fine). Two SP21+-specific concerns to handle in the rewrite: (1) the script never returns, (2) CODESYS injects `KeyboardInterrupt` when the user clicks the "Click here to CANCEL this operation" modal — the watcher must swallow it in both the loop body and `system.delay()` so a Cancel click aborts only the current command, not the whole watcher. Only needed before an upgrade to SP21+. Live-test plan: smoke against SP20 P5 (verify no regression), then against the target SP21+ install (verify the fix actually fires and the IDE stays clickable during a 50ms-delay tight loop; the fork only validated SP22 P1).
- **Array-slice `read_variable`** - returns first-line repr only; can't read `aROI[3..7]`.
- **`set_active_application`** - multi-application projects all silently target "first" app.
- **Static element font** - the static font is a named style font object (`FontName`, `FontSize`, `CanonicalName` such as `Font-Heading`) in the member list; `get_property` does not expose it. Only the dynamic `Font variables.Size` (`fontSize`) is writable (0.9.0).
- **Answering modal IDE dialogs** - since 0.9.0 a blocking dialog is *detected* (`src/dialog-probe.ts`: main window disabled + visible owned window of the CODESYS process; the call fails fast with title / text / buttons, `get_codesys_status` shows it), but never answered. `system.prompt_answers` only catches MessageService prompts with a message key; the download error box and the application-rename prompt have none (pitfall 19).
- **`generate_boot_application`** - currently only a fallback inside `download_to_device`, not standalone (already on README roadmap).
- **Value-change subscription** - polling at 10ms floor misses fast events.
- **Debugger primitives** - breakpoints, single-cycle step, force values, call-stack readback. Significant scripting-API surface, non-trivial to wire across the file-IPC channel.
- **Audit line of a gated action that outlives a server restart stays open** (0.23.0 known limitation): the next server reports the late result in `get_codesys_status`, but `onLateResult` (which writes `done` / `failed`) lives in the server that started the action. Closing it would need the audit action id in the command / start marker.
- **`connect_to_device` hint on "No connection to the device"** says it looks like an authentication failure (seen 2026-12-28 with the runtime stopped). Make the hint depend on the error.
- **Unfinished audit actions close only by a later success.** A `start` without an end is superseded when the same tool succeeds on the same target (0.22.0); an action that is never repeated stays listed. A manual acknowledgement (after checking the PLC) is open.

## Pointer files in this repo

- `README.md` - public-facing, tool tables, troubleshooting.
- `ARCHITECTURE.md` - IPC protocol, atomic-write strategy, watcher internals.
- `CHANGELOG.md` - per-version detail; 0.6.0 substrate justification, 0.6.1 simplification cuts, 0.6.2 deep-test bug fixes.
- `dev/SMOKE_TEST.md` - manual sequence after substantive changes.
- `dev/SPEC_VISU_ELEMENTS.md` - spec and probe notes: meter / bar / slider / spin box elements (step 1, 0.18.0) and removing input actions (step 2).
- `dev/SPEC_ONLINE_SAFETY.md` - spec and probe notes: write / force separation (step 1, 0.20.0; probes F1-F6, acceptance W1-W9) and the confirmation gate / audit log (step 2, 0.21.0; probes G1-G5, acceptance S1-S11; follow-up 0.22.0: `confirm_online_action`, S1-S14; spec closed).
- `dev/SPEC_RELIABILITY.md` - spec and probe notes: no lost work, no false results, project switching (step 1, 0.23.0; probes L1-L5, R6, acceptance P1-P11). Step 2 (arrays, boot application, several applications) not started.
- `dev/SPEC_SOURCE_MIRROR.md` - spec and probe notes: source mirror export / diff (step A) and import / PLCopenXML (step B), both in `src/mirror/`.
- `dev/PLAN_SOURCE_MIRROR.md` - work plan with stop points for step A (0.15.0) of the source mirror.
- `dev/check-scripts.ps1` - static checker (ASCII, template refs, orphans).
