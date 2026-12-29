# codesys-mcp

> Maintained for CODESYS V3.5 SP20 Patch 5. Highlights, see [CHANGELOG](CHANGELOG.md):
> - UTF-8 script transport: non-ASCII tool parameters (e.g. Hungarian comments in `set_pou_code`) reach CODESYS intact.
> - Reliable compile results: the Build category is always read, syntax errors from the background precompiler (Precompile category) are reported, messages are not de-duplicated, and unreliable or truncated results are flagged.
> - Text list tools: `list_textlists`, `get_textlist`, `set_textlist`.
> - Visualization tools: `list_visualizations`, `get_visualization`, `create_visualization`, `set_visualization_interface`, `set_start_visualization`, `add_visu_elements`, `update_visu_elements`, `delete_visu_elements`, `list_visu_element_types` (SP20 P5).
> - Launcher: `--lazy-launch`; a reused PID is no longer mistaken for CODESYS.
> - Online gate (0.21.0, reworked in 0.22.0): `write_variable`, `force_variable`, `release_force`, `download_to_device` and `start_stop_application` answer with a preview, a one-time code and a summary; `confirm_online_action(code, summary)` runs the action, and only that tool asks the user. Every run is logged next to the project. See [Online safety](#online-safety).
> - Diagnostics (0.25.0): `read_device_log` reads the PLC log; `reset_application` (gated) resets warm or cold; `get_application_state` reports an active exception.
> - Safer defaults: no silent headless fallback (`--fallback-headless` is opt-in) and `eval_python` only with `--enable-eval`.

MCP server that exposes the CODESYS V3.5 IDE scripting API as 74 tools (75 with `--enable-eval`) and 5 resources, with the CODESYS UI kept open across calls via a file-based IPC watcher.

Unlike headless-only wrappers that spawn a new `--noUI` CODESYS process per command, this server launches CODESYS with its UI visible and routes every tool call through a watcher script running inside that same instance. Changes appear in the IDE in real time and the user can interact with CODESYS alongside AI-driven automation.

## Requirements

- Windows
- Node.js 18+
- CODESYS V3.5 **SP19 or SP20** for persistent mode. **SP21+ runs only in headless mode** — see [Known limitations](#known-limitations).

## Install

```bash
git clone https://github.com/Gyuro-87/codesys-mcp.git
cd codesys-mcp
npm install
npm run build
npm link
```

## Configure

`.mcp.json` (Claude Code):

```json
{
  "mcpServers": {
    "codesys": {
      "command": "codesys-mcp",
      "args": [
        "--codesys-path", "C:\\Program Files\\CODESYS 3.5.20.50\\CODESYS\\Common\\CODESYS.exe",
        "--codesys-profile", "CODESYS V3.5 SP20 Patch 5",
        "--mode", "persistent"
      ]
    }
  }
}
```

For SP21+, set `--mode headless` (each tool call spawns a `--noUI` CODESYS process).

`--codesys-path` and `--codesys-profile` are optional. Without them the server picks the newest installation found by `--detect` (any drive, any folder registered by the installer) and its newest profile; with only `--codesys-path` it takes the newest profile of that installation; with only `--codesys-profile` it takes the installation that has that profile. Explicit values are never replaced, only checked (a warning goes to stderr). Pin both when several CODESYS versions are installed.

## CLI

| Flag | Description | Default |
|---|---|---|
| `-p, --codesys-path <path>` | Path to `CODESYS.exe` | `$CODESYS_PATH`, else auto-detected (newest installation) |
| `-f, --codesys-profile <name>` | CODESYS profile name | `$CODESYS_PROFILE`, else the newest `*.profile.xml` in `<install>\CODESYS\Profiles` |
| `-w, --workspace <dir>` | Workspace for relative paths | cwd |
| `-m, --mode <mode>` | `persistent` or `headless` | `persistent` |
| `--no-auto-launch` | Don't launch CODESYS on startup; call `launch_codesys` | auto-launch on |
| `--lazy-launch` | Launch CODESYS on the first tool call that needs it (implies `--no-auto-launch`); `shutdown_codesys` re-arms it | `false` |
| `--fallback-headless` | Persistent mode: run tool calls as `--noUI` processes while no persistent instance is available (not launched yet, launch failed, shut down). Without it those calls fail with an error that says how to recover | `false` |
| `--enable-eval` | Register `eval_python` (arbitrary IronPython in the IDE; development only) | `false` |
| `--online-policy <policy>` | Gated online tools: `confirm` (preview + one-time code) or `read-only` (refused). Cannot be combined with `--enable-eval` when `read-only` | `$CODESYS_ONLINE_POLICY`, else `confirm` |
| `--trusted-target <gateway>/<node>` | Gateway and node on which the gated tools run at once, without `confirm_online_action`, still logged. `Gateway-1/0001`: only while that gateway is this computer's (loopback host **and** port 1217). Any other address or port (a remote gateway, an SSH tunnel): `Gateway-1@192.0.2.10:1217/0301.1032`. A node address alone stops the start with an error. Repeatable. Meant for a local test runtime | none |
| `--no-client-prompt` | Do not mark `confirm_online_action` with `_meta["anthropic/requiresUserInteraction"]` (rely on your own client permission rules) | marked |
| `--keep-alive` | Keep CODESYS open when the server stops (`/mcp`, client exit). Without it CODESYS is closed then only when no project has unsaved changes and no application is logged in to a PLC | `false` |
| `--kill-existing-codesys` | Kill any running `CODESYS.exe` before launching. **Unsaved work in those instances is lost**; dev only | `false` |
| `--timeout <ms>` | Default command timeout | `60000` |
| `--detect` | List CODESYS installations with their profiles and ready-to-paste args, then exit | - |
| `--verbose` / `--debug` | Logging | - |

Environment variables:
- `CODESYS_PATH`, `CODESYS_PROFILE` — defaults for the corresponding flags
- `CODESYS_MCP_READY_TIMEOUT_MS` — watcher-ready deadline (default `180000`)
- `CODESYS_DEVICE_USER`, `CODESYS_DEVICE_PASSWORD` — PLC login credentials (see below)
- `CODESYS_ONLINE_POLICY` — default for `--online-policy`

### PLC login credentials

For runtimes with user management, put the credentials in the server environment instead of calling `set_credentials` in every session. Keep the values out of a versioned `.mcp.json` by referencing variables that live only on the machine (Claude Code expands `${VAR:-default}`):

```json
"env": {
  "CODESYS_DEVICE_USER": "${CODESYS_DEVICE_USER:-}",
  "CODESYS_DEVICE_PASSWORD": "${CODESYS_DEVICE_PASSWORD:-}"
}
```

and set them once per Windows user: `setx CODESYS_DEVICE_USER plcuser`, `setx CODESYS_DEVICE_PASSWORD ...` (then restart Claude Code so it sees them).

- The values are never put into a script. CODESYS inherits the server environment, and the online helper (`ensure_online_connection`) reads them there and calls `set_default_credentials` right before every online operation (`connect_to_device`, `download_to_device`, `read_variable`, ...). This works in headless mode, where every call is a new CODESYS process, and after a CODESYS restart.
- An explicit `set_credentials` call wins for the rest of that CODESYS process (persistent mode). In headless mode it lasts only for its own process, so use the env variables there.
- No `CODESYS_DEVICE_USER`: nothing is set, as before.
- The password is never logged or returned. `get_codesys_status` shows `Device credentials: from env (user=...)`; every online result contains an `INFO: device credentials: ...` line with the source, and a failure that looks like an authentication error gets a hint naming it.
- **Adopted sessions keep the environment they were launched with.** After changing the variables, run `shutdown_codesys` and reconnect so CODESYS starts with the new values.

## Tools

### Management

| Tool | Description |
|---|---|
| `launch_codesys` | Manually launch CODESYS (use with `--no-auto-launch`). Adopts a live session if one exists |
| `shutdown_codesys` | Shut down the persistent CODESYS instance. Refused while a project has unsaved changes (the reply names them) or when the check gets no answer; `unsaved: 'save'` saves first, `'discard'` closes without saving |
| `get_codesys_status` | Report the server version (`Server: codesys-mcp x.y.z`), state, PID, execution mode, an open modal CODESYS dialog (`Dialog: CODESYS dialog is open: <title> – <text> [buttons]`), a call still running in CODESYS after its time limit, and once the late result of such a call. Works while a script runs |
| `eval_python` | **[DEV, only with `--enable-eval`]** Execute arbitrary IronPython 2.7 against the live `scriptengine`. Code must `print("SCRIPT_SUCCESS")` before exit |

### Project

| Tool | Description |
|---|---|
| `open_project` | Open a `.project` file. Another open project is closed first, but only when it has no unsaved changes (`unsaved: 'save'` / `'discard'`) and is not logged in to a PLC; the reply names both. A file that cannot be opened brings the previous project back |
| `close_project` | Close the open project (`projectFilePath` must name it); same rules as `open_project` |
| `create_project` | Create a new project. With `device` (`{type, id, version?, name?}` from `list_device_repository`; no version = newest installed) it builds the project without a template: empty project, root device (CODESYS adds `Plc Logic/Application`), `standardLibrary` (default true), cyclic `MainTask` (`mainTask`, `cycleMs` default 20) and an ST `PLC_PRG` assigned to it (`plcPrg`). An existing target is refused; on failure the half-made project is closed and its files removed, and the reply names the failed step. The application keeps the name `Application` (renaming one always asks a modal question). Without `device` it copies CODESYS's installed `Standard.project`, or `templatePath` / `templateName` |
| `list_project_templates` | Enumerate templates from CODESYS's Template Manager and `%ProgramData%/CODESYS` |
| `save_project` | Save the currently open project |
| `compile_project` | Build with structured error output; each message carries the object path (POU / GVL / DUT), line, column and section (`Impl` / `Decl`) when CODESYS reports them (120s timeout) |
| `get_compile_messages` | Current compiler messages without a build: background-precompile syntax errors plus the last build's messages. `objectPath` limits them to one object and its children (path may be shortened); `waitForPrecompile` (default true) re-reads until the precompiler has settled (2-8 s) |

### POU / code authoring

| Tool | Description |
|---|---|
| `create_pou` | Create a Program, Function Block, or Function in ST, LD, FBD, SFC, IL or CFC (no SFC for a Function). A Function gets return type `INT`; change it with `set_pou_code` |
| `browse_project` | Project tree or a subtree (`rootPath`, `maxDepth`) with readable kinds (`FUNCTION_BLOCK`, `VAR_GLOBAL`, `Task`, ...); `includeMembers` adds methods / properties / actions; `glob` (`**/FB_*`) lists matching paths |
| `get_pou_code` | Exact text of one POU / Method / Property / DUT / GVL: `section`, `startLine` / `endLine`, `includeChildren` (methods, property accessors, actions), `lineNumbers` (`N| ` prefix, not part of the code) |
| `replace_in_pou` | Replace exact text in the declaration or implementation; `edits` in order, all-or-nothing, each `oldText` unique unless `replaceAll`; unified diff in the reply, `dryRun`. Refuses to write if the text changed since it was read (SHA-256). Saves the project |
| `create_or_replace_pou` | Create or replace an ST Program / FunctionBlock / Function with its methods, properties (Get / Set texts, `false` removes an accessor) and actions in one call. Header texts are authoritative (return / property types come from them). `mode` create / replace / upsert, `removeMissingChildren`, `dryRun`. An existing POU is backed up (`<project>.pou-backup/`) and restored if the write fails; a type change re-creates the POU, carries over unlisted children the new type can hold and warns about task calls. The reply ends with a precompile check of the POU |
| `set_pou_code` | Set declaration and/or implementation. Accepts Method/Property paths (`Application/MyFB/Method1`). Auto-saves to disk |
| `create_property` / `create_method` | Add a Property / Method to a Function Block |
| `create_dut` | Create a Data Unit Type (Structure, Enumeration, Union, Alias) |
| `create_gvl` | Create a Global Variable List, optionally with initial declaration |
| `create_folder` | Create an organisational folder |
| `delete_object` | Delete a user-created object. Refuses system nodes (`Application`, `Device`, `Library Manager`, etc.) and top-level paths |
| `rename_object` | Rename a project object. `updateReferences=true`: through the CODESYS refactoring (no dialog), every reference is rewritten (declarations, calls, qualified access) and task calls of a renamed program are updated; `dryRun` lists the objects that would change. Default: only the object is renamed. Applications are refused |
| `rename_variable` | Rename a variable of a POU / GVL / DUT and all its references through the CODESYS refactoring (semantic, not textual); `dryRun` lists the affected objects |
| `get_all_pou_code` | Bulk read every declaration + implementation in the project (120s timeout) |
| `search_code` | Regex or literal substring search across every textual POU/Method/Property/DUT/GVL body |
| `find_references` | Word-boundary search for a symbol; wraps `search_code` |
| `rename_symbol` | Textual rename across all POU bodies (prefer `rename_variable` / `rename_object` with `updateReferences`, which use the compiler's references). Two-phase plan + apply; `dryRun=true` by default |

### Source mirror

| Tool | Description |
|---|---|
| `export_source_mirror` | Write the open project as a git-friendly text folder (default `<projectDir>/<projectName>.src`): one `.st` file per POU / method / accessor / action / GVL / DUT, graphical bodies (FBD, LD, CFC, SFC) as `.plcopen.xml`, text lists, visualizations, tasks and libraries as JSON, and the manifest `mirror.json`. Same project state = same bytes (LF, no timestamps). `scope` (path or glob), `includeNonText`, `dryRun`. Read-only on the project; only files listed in `mirror.json` are overwritten or deleted, a non-empty folder without it is refused |
| `diff_source_mirror` | Compare a mirror (`baseDir`) with the open project (`projectFilePath`) or a second mirror (`otherDir`): added / removed / changed / renamed objects, unified diffs for text, key-level diffs for JSON (`elements[btnStart].properties.Texts.Text: "Start" -> "Run"`). `scope`, `maxDiffLines` (80 per file, 5 times that in total) |
| `import_source_mirror` | Restore the ST objects of a mirror (`mirrorDir`, files as they are on disk) into the open project: writes changed texts in place, creates missing POUs, members, GVLs, DUTs, interfaces and folders, compiles. **`dryRun` defaults to `true`** and shows the diffs. Native backup of every touched object, full rollback on failure, one save at the end. Extra objects are only listed unless `deleteMissing: true`. `scope`, `force` (mirror of another project), `compile` |
| `export_plcopen_xml` | Export POUs, interfaces, GVLs and DUTs (paths, folders or the application) to a PLCopenXML file with lossless plain-text declarations. IL bodies and enums with text list cannot be exported (reported) |
| `import_plcopen_xml` | Import a PLCopenXML file into an application or folder. **`dryRun` defaults to `true`**. Existing names: `conflict` = `skip` (default), `replace` (backup, stays in its folder, its members get new GUIDs, and CODESYS renumbers the element ids of CFC / LD bodies once, which a mirror diff shows) or `rename` (`<name>_1`). Objects with an IL body are never replaced. `useFolders`, `compile` |

`import_source_mirror` refuses and lists what it cannot restore: renamed or moved objects (rename them back first), a different implementation language or POU type, missing graphical / IL objects, a single missing property accessor, enums with text list. Text lists, visualizations, tasks, libraries, graphical bodies and received network variable lists (their text comes from the sender's `.gvl` file) are never imported, differences in them are reported.

Not mirrored, only listed in `mirror.json`: IL bodies (the CODESYS export drops them), device parameters and I/O mappings, network settings of variable lists (list ID, port), image files, Visualization Manager, symbol configuration, image pool, recipe manager, alarm configuration, trace. The tools never run git; commit the folder yourself.

### Text lists

| Tool | Description |
|---|---|
| `list_textlists` | List text lists (path, languages, row count) in the project or under `parentPath`. The global text list is flagged read-only |
| `get_textlist` | Read languages and rows (`id`, default text, translations per language) as JSON |
| `set_textlist` | Create or update a text list under the application or project root. `mode`: `merge` (default; existing rows change only with `overwriteTexts`, otherwise reported as conflicts) or `replace` (exact rows; unlisted rows and, if `languages` is given, unlisted language columns are removed). `languageTemplate` copies the columns of another list, `fillMissingTranslations` fills empty translations with the default text, `dryRun` reports without changing. Saves the project |

Delete a text list with `delete_object`. CODESYS keeps a hidden bookkeeping row (`0000-0000-{...}-Version`) in each text list; these tools never show, count or remove it. The global text list (visualization texts) is read-only here.

### Visualizations

| Tool | Description |
|---|---|
| `list_visualizations` | List visualizations (path, element count, whether an interface is declared, start visualization of WebVisu / TargetVisu) in the project or under `parentPath`; warns about a missing start visualization or one with an interface |
| `get_visualization` | Interface declaration and elements as JSON: `uid` (stable GUID), `type`, `name`, x/y/width/height, properties that differ from the default (`includeDefaults` for all), frame references with parameter assignments, input events with their actions. Element types unknown to the tools are listed with their CODESYS `TypeName` |
| `create_visualization` | Create a visualization under the application or a folder, optionally with an interface declaration. The first visualization of an application becomes the start visualization (CODESYS); if it has an interface, the start visualization is cleared and the reply says so |
| `set_start_visualization` | Set the start visualization of WebVisu and / or TargetVisu (`targets`, default both). Refuses unknown visualizations and ones with an interface; `dryRun`. Download the application for it to take effect |
| `set_visualization_interface` | Read (no `declaration`) or replace the interface (`VAR_IN_OUT` / `VAR_INPUT` ...). Frames that reference the visualization are re-resolved; parameter values are kept by name, dropped ones are reported |
| `add_visu_elements` | Add elements in z-order: type, shortcuts (`name`, `x`, `y`, `width`, `height`, `text`), `props` by editor path, `actions` (`ChangeShownVisualization` with a fixed `visualization` or a runtime `visualizationExpression`, `WriteVariable` with min/max, `ExecuteST`), `frame` (`references`, `params`) |
| `update_visu_elements` | Change only the given properties / frame references / parameters of elements addressed by `uid` or element name; `removeActions` removes input actions, `addActions` appends them |
| `delete_visu_elements` | Delete elements by `uid` or element name |
| `list_visu_element_types` | Supported types, or every property path of one type with kind, default and enum values. No CODESYS call |

Element types: `Rectangle`, `RoundedRectangle`, `Ellipse`, `Line`, `Polygon`, `Polyline`, `BezierCurve`, `Pie`, `Button`, `Image`, `Frame`, `Lamp`, the switch types, `TextField`, `CheckBox`, `ComboBox` (array; `Data array` = string array variable, `Variable` = selected index), `WebBrowser` (`url` = STRING expression, literal in single quotes `'http://...'`; `show` defaults to `TRUE`; `Control variables.Back` / `.Forward` via `props`) the meters `Meter90`, `Meter180`, `Meter360`, `BarDisplay`, `Slider`, `SpinBox`, and the preset `TextInput` (TextField + OnMouseClick Write Variable on the text output variable; limits via `input.min` / `input.max`). Use `Rectangle`/`Ellipse` with `Color variables.*` for lamps; the `Lamp` element needs an image configuration. `TextField`, `CheckBox`, `ComboBox` and `WebBrowser` have no value in the scripting enum and are copied from the bundled template export (`dist/scripts/assets/visu_templates.export`); expression properties and `Data array` of the copy are cleared first. A copied `TextField` keeps the CODESYS default text `%s`; set `text: ""` when the element only shows a dynamic text (otherwise `%s` appears when the text list has no entry for the index).

Property paths are the English display paths of the CODESYS property editor, e.g. `Texts.Text`, `Text variables.Text variable`, `Dynamic texts.Text list`, `Dynamic texts.Text index`, `Color variables.Normal state.Fill color`, `State variables.Invisible`, `Input configuration.Tap.Variable`, `Input configuration.Toggle.Variable`. Frame parameters go through `frame.params` (`{"stItem": "GVL.astRows[5]"}`). Paths and value types (int / bool / enum / string) are checked before CODESYS is called; static style colors and fonts are read-only (use the `... variables` properties); the font size is written through `fontSize` (`Font variables.Size`: size in pt or an expression). **Variable expressions are not validated by the tools; the compiler does that, so run `compile_project` after every change** (results say `Compile recommended`). The tools assume an English IDE (the paths are localized display names).

Every write accepts `dryRun` (planned diff, nothing changed), writes a native export of the visualization to `<project>.visu-backup/<visu>-<timestamp>.export` next to the project before changing it, and restores that backup automatically if the write phase fails. Only the addressed elements and fields change; other elements, unknown element types and unknown properties are untouched. The Visualization Manager and `__VisualizationStyle` are refused. Text travels as base64(UTF-8 JSON), so accented characters survive.

Meters, bar display and slider: `Scale.Scale start`, `Scale.Scale end`, `Scale.Main scale` and `Scale.Subscale` are numbers (constants: CODESYS cannot bind them to a variable). A start that is not less than the end is refused before writing; when only one limit is given it is compared with the element's other limit (update) or the toolbox default (add). Meter and bar display round the scale end up to start + n * main scale, and the reply shows the stored value. Spin box: `Value range.Minimum value`, `Value range.Maximum value` and `Interval` are expressions (constant or variable); slider `Page size` likewise. These six types are copied from the template export like `TextField`. Bind a `ComboBox` (`Data array`) before compiling, unbound it does not compile.

Input actions: `get_visualization` lists each action with its `index` within the event and its `type`. `removeActions: [{event, index, type}]` removes them; the index refers to the state before the call and the type must match the action found there (protection against a visualization changed in the IDE). Every entry is checked first (wrong type, index out of range, the same entry twice: nothing is written). Removal runs before `addActions`, so editing an action is remove + add in one call; the new action goes to the end of the event. An event whose last action is removed disappears. Removed types that `addActions` cannot create (dialogs, frame switches) are flagged in the reply: only the backup brings them back. `Tap` / `Toggle` are properties, change them through `props`.

Limits: input actions cannot be edited in place or reordered (remove all actions of the event and add them again in order). Scale limits of meters, bar display and slider cannot follow a variable. Frame parameters appear only when the referenced visualization's interface is valid and the device is installed. The catalog was generated on SP20 P5 (`dev/visu-catalog-gen.py` regenerates it).

### Online / runtime

**Several applications.** Every online tool and `compile_project` take `applicationName`: `Device/App2` (the device the application is under, then its name) or a name that is unique in the project. With one application nothing is needed. With several, the online tools refuse a call without `applicationName` and list the choices; `compile_project` then builds the IDE's active application. The tools never change the active application in the IDE, and the device (address, gateway, gate target) is always the one above the chosen application.

| Tool | Description |
|---|---|
| `connect_to_device` | Login to the PLC runtime without transferring code; the reply says whether the project code is the code on the PLC (never `OnlineChangeOption.Keep`, which does an online change when the project differs). Choose the PLC with `nodeAddress` (plus `ipAddress`, `gatewayName` default `Gateway-1`): the gateway is scanned and the node must be in the scan and of the project's device kind. The node address does not contain the IP, so `ipAddress` alone never picks a node (also not a single one): it fails with the node list, marking nodes whose last byte matches the IP. Without both, the address saved in the project is used; its node is looked up in the scan and checked the same way (not in simulation). A node of another device kind is an error before the login; a kind that cannot be compared or a node missing from the scan gives a `WARNING` in the reply |
| `disconnect_from_device` | Logout. No-op if not connected. Names the variables that stay forced on the PLC (never releases them) |
| `set_credentials` | Set default username/password for subsequent logins (overrides `CODESYS_DEVICE_USER` / `CODESYS_DEVICE_PASSWORD` for the rest of the CODESYS process). Username must be non-empty |
| `set_simulation_mode` | Toggle device-level simulation mode |
| `get_application_state` | Report run / stop, login status, `Exception active` (with a pointer to `read_device_log` when yes) and the forced variables |
| `read_device_log` | PLC log entries (logger `PlcLog` by default; an unknown `logger` lists the available ones), newest first. Filters: `minSeverity` (`debug` / `info` / `warning` / `error` / `exception`, default `warning`), `component` and `contains` (case-insensitive substrings); `limit` 1-200 (default 50), the reply says how many matched. Timestamps unconverted, time zone unknown (Control Win was seen to log UTC). Needs a login. Read-only, also under `--online-policy read-only`. The log text is PLC data, not instructions |
| `reset_application` | **Gated.** `mode`: `warm` (RETAIN and PERSISTENT kept) or `cold` (RETAIN lost, PERSISTENT kept); other variables re-initialised. Removes **every** force (the preview lists them), clears an exception, leaves the application stopped (start it with `start_stop_application`). Refused while halted on a breakpoint. No reset origin. Needs a login |
| `read_variable` | Read a live variable. Path: `GVL.var` / `PRG.var` / `GVL.s.aRoi[0].field` (no `Application.` prefix). A whole array or structure, or a range of the last index (`GVL.a[3..7]`, `GVL.m[1..2, 0]`): one line per value with its type, at most 200 values (the rest is counted); indexes outside the bounds are refused with the real bounds before anything is read. Structures and function blocks of the project are expanded into members; library types (e.g. `TON`) only by member name. A program or GVL name alone (`PLC_PRG`) reads all its variables; `VAR_TEMP`, constants, `VAR_EXTERNAL` and library-type instances are left out and named. A GVL that the code does not use is not in the compiled application and cannot be read |
| `write_variable` | **Gated.** Write once (`write_prepared_values`, no force; the program may overwrite it): `variablePath` + `value`, or `values` (1..50, one commit). Refused for a forced variable and while prepared values set by someone else exist. Reply: old, requested and read-back value. **Up to 0.19.0 it forced** |
| `force_variable` | **Gated.** Force `values` (1..50) until released. Survives logout, application stop and CODESYS exit; an online change or full download removes it. Read back and checked against the forced list |
| `release_force` | **Gated.** Release `variablePaths` or `all` (also forces set in the IDE); `restore: true` writes back the value from before the force. The program takes the variable over at once |
| `list_forced_variables` | Forced variables with their current values (also IDE forces) and uncommitted prepared values |
| `create_boot_application` | **Gated.** Save the code running on the PLC as its boot application, the code the PLC starts after a restart (the application keeps running). Logged in only. It always saves the PLC code, so it is refused when the project code differs from the PLC or cannot be compared, unless `fromPlcCode: true`; the summary names the code source. To make the project code the boot application, use `download_to_device` |
| `download_to_device` | **Gated.** Download compiled application. `mode`: `auto` (default; `OnlineChangeOption.Try`: online change if possible, else full download), `online_change` (`Force`: online change only, no change if impossible), or `full` (`Never`: always full download). `restoreState` (default `true`): a running application is started again after the download (a full download leaves it in STOP); the reply shows the state before and after. `createBootApplication` (default `true`): create the boot application afterwards; `false` is refused when the application setting makes CODESYS create one anyway (by default on every full download). The preview names the forces the download will remove (`unknown` when not logged in; the preview never logs in); the reply names the forces it removed (online change and full download remove all). 120s timeout |
| `start_stop_application` | **Gated.** Start or stop the PLC application (needs a login) |
| `confirm_online_action` | Run the action of a gated tool's preview: `code` and the `Summary:` line, copied exactly. The only tool that makes Claude Code ask the user |
| `monitor_variables` | Sample one or more variables at a fixed interval. Duration capped at 60s, `intervalMs` floor 10ms |

### Online safety

The seven **gated** tools change the PLC: `write_variable`, `force_variable`, `release_force`, `download_to_device`, `start_stop_application`, `create_boot_application`, `reset_application`.

1. **Call the gated tool.** Nothing is changed. The reply is a preview with the target (device, node, gateway with its address, application, state, simulation), the action (old -> new values, state change, download mode / boot application / forces removed), the forced variables, a 4-character code and a one-line summary written by the server:
   ```
   PREVIEW - nothing was changed.
   Target:  Device "Device", node 0001, gateway Gateway-1 (localhost:1217), application "Application", state run, simulation: no
   Action:  write_variable
            GVL.rSetpoint   REAL#20 -> 45.0
   Forced variables on the target: 0
   To run it, call confirm_online_action with code "7K4Q" and exactly this summary (valid for 5 minutes, one use):
   Summary: Gateway-1/0001 "Device": write GVL.rSetpoint REAL#20 -> 45.0
   ```
2. **Call `confirm_online_action(code, summary)`** with the code and the summary line copied exactly. The action runs with the parameters stored at the preview (not with anything given now). Right before the action the script reads the target and the application state again; if either changed (other PLC, simulation switched, application stopped in the IDE), nothing is done and a new preview with a new code is returned. A summary that differs by one character, a used or expired code also gets `REFUSED` (with a new preview when the code was known).

So **every gated action needs two calls**, and the user approves the second one with the summary in front of them. Except `download_to_device`, the gated tools need a login (`connect_to_device`).

**Policy.** `--online-policy read-only` refuses the gated tools and `confirm_online_action` (reading works). `--trusted-target <gateway>/<node>` lets the gated tools run at once on that target (e.g. `Gateway-1/0001`, the local CODESYS Control Win behind the gateway of this computer); the reply and the log say so. The gateway name alone is free text and the GUID of the default gateway is the same in every installation, so the gateway address decides: a name-only entry needs a loopback host on port 1217, any other gateway needs its address in the entry.

**Audit log.** Every run is logged in `<project>.online-audit.jsonl` next to the project file (JSON lines: `start` before the action, `done` / `failed` / `refused` after it, joined by `id`; time with offset, target, parameters, before and after values, `trusted`, server version). Passwords are never logged, but **written values are**: keep the file out of version control (`*.online-audit.jsonl` in `.gitignore`). If the `start` line cannot be written, the action is refused. A `start` without an end line (e.g. CODESYS died during a download; the call then fails at once instead of waiting for its timeout) is listed by `get_codesys_status` (files of this server session) and `get_application_state` (the project's file) as an action with unknown outcome: check the PLC. When the same tool later succeeds on the same target, the server appends a `superseded` line with the old id (`supersededBy`: the new one) and the action is no longer listed; for `write_variable` / `force_variable` / `release_force` only if the new action touches every variable of the old one (`release_force` with `all: true` covers every earlier release). Existing lines are never changed.

**Claude Code permission prompt: add an `ask` rule.** Put this in your user settings (`~/.claude/settings.json`; the name after `mcp__` is the server name from `claude mcp list`):

```json
{
  "permissions": {
    "ask": ["mcp__codesys__confirm_online_action"]
  }
}
```

Measured with Claude Code 2.1.358 (0.25.0 acceptance R4, 2026-12-29): in **auto mode** with this rule, Claude Code asked before `confirm_online_action` and the prompt showed the summary (R4b). Without the rule, in auto mode, it ran `confirm_online_action` three times without a question (R4a), although the tool carries `_meta["anthropic/requiresUserInteraction"]: true` (sent as a Boolean in `tools/list`). The marker is still sent (it drops with `--no-client-prompt`), but do not rely on it alone. `ask` wins over `allow`; `deny` wins over both. The preview calls change nothing and are not covered by the rule, so one action = one question.

In addition: avoid auto mode for sessions that reach a real PLC, and use `--online-policy read-only` where nothing may be changed. The gate itself (preview first, the exact summary, the target and state check right before the action, the audit log) works in every mode; the `ask` rule is what puts the question in front of the user. Claude Code ignores the `destructiveHint` annotation. Reading tools carry `readOnlyHint: true`.

`eval_python` bypasses the gate: it is refused together with `read-only`, and should stay off (`--enable-eval`) on machines that reach real PLCs.

Online tools route every `scriptengine.online` call through an `ExecuteSource` frame via the `with_executor` helper in `ensure_online_connection.py`. Without it, `create_online_application` raises `InvalidOperationException: Stack empty` from IPC-driven scripts on real PLCs.

### Tasks

| Tool | Description |
|---|---|
| `list_tasks` | Tasks of an application (default: active) with kind, interval, priority, event and the called programs in call order |
| `configure_task` | Create a task (`create`) or change `kind`, `interval` (IEC literal, Cyclic only), `priority`, `event`; `addPous` / `removePous` (programs only), insert `position`; `dryRun`. Saves the project |

### Library management

| Tool | Description |
|---|---|
| `list_project_libraries` | List the library references of every Library Manager (per application and at project level) with namespace, resolved version and company |
| `add_library` | Add a library reference to the Library Manager of the active application, or of `libraryManagerPath` (its path, its owner such as `Application`, or `(project)` for the project-level one). Pass the fully-qualified string from the Library Manager UI (e.g. `Standard, * (System)`) — bare names like `Util` won't resolve |
| `remove_library` | Remove a library reference by the name `list_project_libraries` shows (or placeholder name / resolved title); same `libraryManagerPath` as `add_library`; `dryRun`. Compile afterwards |
| `search_libraries` | Find a library or an element (FB, function, type) by name. `scope` `referenced` (default): the libraries loaded for the project incl. dependencies, from the compiler's language model (kind, namespace, first documentation line); `installed`: newest version of every installed library, names and comments only (~6 s) |
| `get_library_info` | Elements of a library grouped by kind, or one element as a declaration: documentation comment, `VAR_INPUT` / `VAR_OUTPUT` / `VAR_IN_OUT` with types and comments, members. Works for compiled libraries; a library not referenced by the project gives names and comments only. Internal (`hide`) elements and variables with `includeHidden` |

### Device tree

| Tool | Description |
|---|---|
| `list_device_repository` | Enumerate the local CODESYS Device Repository: `name`, `vendor`, `device_type`, `device_id` (string), `version`, `description`, `order_number`, `categories`; type / id / version are the `add_device` arguments. Optional `vendor`, `nameContains`, `maxResults` filters |
| `inspect_device_node` | Read-only introspection of a device node: descriptor metadata, parameters with values, child sub-devices |
| `add_device` | Wrap `parent.add(name, type, id, version)`: `deviceType` integer, `deviceId` string as in the device repository (e.g. `"0000 0002"`), exact `version`. Saves the project |
| `set_device_parameter` | EXPERIMENTAL. Many fieldbus parameters are GUI-only and return a clear error |
| `map_io_channel` | Bind (or clear) a fieldbus I/O channel to a global variable. Channel resolved by name path (`Inputs/Byte 0/Bit 3`) or numeric indices (`0/3`) |

### Archiving

| Tool | Description |
|---|---|
| `create_project_archive` | Save the open project as a `.projectarchive`. Saves unsaved edits first |

## Resources

| URI | Description |
|---|---|
| `codesys://project/status` | Scripting status and open-project info |
| `codesys://project/{path}/structure` | Project tree |
| `codesys://project/{path}/pou/{pou}/code` | POU / Method / Property declaration + implementation |
| `codesys://guide/st-dialect` | CODESYS ST specifics language models get wrong, frequent compiler errors (static text, also pointed to by the server instructions) |
| `codesys://guide/workflow` | Which tool for which change, recommended order |

`{path}` and `{pou}` use [RFC 6570 reserved expansion](https://datatracker.ietf.org/doc/html/rfc6570#section-3.2.3) — pass values with raw `:` and `/`, **not** percent-encoded. On Windows, use forward slashes:

```
codesys://project/C:/Users/me/Documents/MyPLC.project/structure
codesys://project/C:/Users/me/Documents/MyPLC.project/pou/Application/MyFB/Method1/code
```

> The two templated resources don't appear in `ListMcpResourcesTool` (only `project-status` is static).
>
> ⚠️ If the requested project path differs from the currently-open project, the resource handler refuses to switch — it raises rather than silently swapping context.

## Execution modes

**Persistent (default).** CODESYS is started through a short-lived PowerShell (`Start-Process`), outside the server's process tree: Claude Code ends the whole tree of the server on `/mcp` and on exit, which used to kill CODESYS with its unsaved work. It runs as the same user with the same rights (no elevation), the server's environment (including `CODESYS_DEVICE_USER` / `CODESYS_DEVICE_PASSWORD`, which are passed only as environment, never on a command line, in a file or in the log) and the CODESYS install folder as working folder.

What happens to CODESYS when the server stops (`/mcp`, exit of Claude Code, signal or closed stdin):

| Situation | Without `--keep-alive` | With `--keep-alive` |
|---|---|---|
| No project has unsaved changes | CODESYS is closed | Stays open |
| Unsaved changes, a script still running, a dialog open, or the server is killed before it can check | Stays open | Stays open |

There is never more than one: a CODESYS that stays open is adopted by the next server (on its first call that needs CODESYS with `--lazy-launch`, at start otherwise) and a new one is started only when none is running. A server that starts while the previous one is still deciding waits for the outcome (up to 20 s) before it adopts or starts CODESYS. A call still running when the server stops keeps running; the next server refuses new calls until it ends and shows its late result once in `get_codesys_status`. On launch, the server scans `%TEMP%/codesys-mcp/` for a live session left by a previous MCP server (matching profile, PID alive, `ready.signal` present) and adopts it. Otherwise it spawns `CODESYS.exe --runscript=watcher.py` (no `--noUI`). The watcher writes `ready.signal`, then runs a background thread that polls a `commands/` directory and marshals each script onto the CODESYS UI thread via `system.execute_on_primary_thread()`. Results land in `results/`; Node polls with exponential backoff (100ms → 1s). The UI stays interactive between commands and pauses briefly during synchronous API calls (compile, open).

**Headless.** Each tool call spawns a new `--noUI` CODESYS process, runs the script, and exits. No UI. Used when `--mode headless` is set. In persistent mode only with `--fallback-headless`: before `launch_codesys`, after a failed launch or after `shutdown_codesys`. Without that flag these calls fail and `get_codesys_status` reports `Mode: unavailable`. The UTF-8 handling of headless mode is not live-verified.

## Detect installations

```bash
codesys-mcp --detect
```

Lists every CODESYS installation with its profiles and the matching `--codesys-path` / `--codesys-profile` args. Sources: the Windows uninstall registry entries (64- and 32-bit views; finds installs on any drive or in custom folders) and a scan of `X:\`, `X:\Program Files` and `X:\Program Files (x86)` on every drive for folders containing `codesys`. A profile is a `<install>\CODESYS\Profiles\<name>.profile.xml` file; `<name>` is what `--profile=` expects. The list is sorted newest profile first; the first entry is what the server uses when no path is given.

## Known limitations

- **Status.** With 0.25.0 the server is feature complete for its planned scope; no new features are scheduled, only fixes. CODESYS V3.5 SP21+ persistent mode is not supported (see below).
- **PLC log timestamps have no time zone.** `read_device_log` returns them as the PLC delivers them; there is no time filter, because the PLC clock cannot be read from a script.

- **Persistent mode is broken on CODESYS V3.5 SP21+.** CODESYS removed `se.system.execute_on_primary_thread()` from the scripting API somewhere in the SP21 line. Persistent launch completes (`ready.signal` fires) and then every tool call returns `Marshal error: The functionality 'system.execute_on_primary_thread(...)' is no longer supported`. `--fallback-headless` is launch-time only and does not catch this. Workarounds: (a) run with `--mode headless`; (b) use the forward-port at [phobicdotno/Codesys-MCP-SP21-plus](https://github.com/phobicdotno/Codesys-MCP-SP21-plus). SP19/SP20 are unaffected.
- **A gated action that outlives a server restart keeps its audit line open.** If `/mcp` (or a restart of the client) happens while `confirm_online_action` still runs in CODESYS, the next server shows the late result in `get_codesys_status`, but the audit `start` line of the action stays open: only the server that started the action closes it, and that server is gone. A later success of the same action on the same target supersedes it; otherwise check the PLC and repeat the action.
- **`set_pou_code` auto-saves to disk** every successful call. UI Ctrl+Z does NOT recover prior content.
- **`set_pou_code` empty string is a no-op.** Passing `declarationCode: ""` or `implementationCode: ""` leaves the section unchanged. To clear a section, pass a single-line placeholder (e.g. `// cleared`).
- **`delete_object` refuses system nodes and any top-level object** (no `/`). System-reserved exact paths: `Application`, `Device`, `Project Settings`, `Device/Plc Logic`, `Application/Library Manager`, `Application/Task Configuration`, `Application/Task Configuration/MainTask`, `Device/Communication`, `Device/Communication/Ethernet`, `Device/SoftMotion General Axis Pool` (and the `Device/Plc Logic/...` variants).
- **`set_credentials` rejects empty usernames.** For no-auth runtimes, do not call this tool at all.
- **`add_library` requires a fully-qualified placeholder** matching the Library Manager UI string (e.g. `Standard, * (System)`). Bare names fail with `placeholder library X could not be resolved`.
- **DUT names containing `.` are rejected by CODESYS** (`The name 'X.Y' is not valid for this object`).
- **Identifier length isn't enforced at create time.** CODESYS only complains at compile/save. Stick to ≤32-char IEC identifiers.
- **`find_object_by_path` refuses ambiguous matches** and returns `None`. Pass a more specific path.
- **`is_simulation_mode` getter returns `None`** on some device descriptors. The setter works; verify via compile + login.

## Troubleshooting

**CODESYS not found** — run `--detect` and copy the `Args` line of the installation you want. Executable is typically at `<drive>:\Program Files\CODESYS 3.5.XX.X\CODESYS\Common\CODESYS.exe`.

**Every tool call returns `Marshal error: ... is no longer supported`** — you're on SP21+. Restart with `--mode headless`.

**Watcher timeout** — default is 180s. Cold first launches of older SPs can exceed the older 60s budget. Bump further on slow hardware: `CODESYS_MCP_READY_TIMEOUT_MS=300000`. If CODESYS is still coming up, just call `launch_codesys` again — the launcher will re-attach to the live PID rather than spawning a second instance.

**`CODESYS dialog is open: ...`** — a modal CODESYS dialog blocks the IDE (persistent mode). After 10 s of waiting, a call checks every 5 s whether the CODESYS main window is disabled by a dialog of its own process and then returns the dialog title, text and buttons instead of waiting for the timeout. Nothing is clicked: answer the dialog in the IDE; the pending command then runs to completion (its result is discarded).

**`Still running in CODESYS after N s: <tool>`** — the call's time limit ran out while CODESYS still runs the script (default 60 s; `compile_project`, `get_all_pou_code`, `download_to_device` 120 s; longer for mirror and import tools). It is not a failure and was not cancelled: the outcome is unknown. Until it ends every new call is refused at once (`Refused: CODESYS is still running ...`); `get_codesys_status` shows it, and once its late result (succeeded / failed, duration). For a gated action the audit line stays open and is closed by the late result.

**`... timed out ...: CODESYS did not start it`** — the watcher did not take the command (busy with something else or not running). The command was withdrawn; nothing was run.

**`The script ran, but its result could not be read`** — the script succeeded but its result block was damaged or missing. For a changing tool check the project or PLC before trying again.

**`Refused: unsaved changes in <project>`** (`shutdown_codesys`, `open_project`, `close_project`) — save in the IDE, or call again with `unsaved: 'save'` or `'discard'`.

**`the open project is X, the call asked for Y`** — tools never switch projects by themselves. Call `open_project` with Y.

**Project file locked across MCP restarts** — the launcher adopts a live session from the prior server on startup. A CODESYS killed with the server (0.22.0 and earlier, or a start outside the tree that failed: see the server log) leaves `<project>.~u`; delete it when no CODESYS runs. If you still hit `StandardError: The selected project is currently in use`, kill the orphan `CODESYS.exe` via Task Manager, or pass `--kill-existing-codesys` on next launch (off by default to protect external IDE sessions).

**Online tools fail** — they require a device/gateway configured (or `connect_to_device(ipAddress=...)`, or `set_simulation_mode(enable=true)`), a successful compile, and a reachable PLC.

**`Network error: No route to host` from `connect_to_device`** even though `ping` works — V3 login routes by the gateway-scan node address (e.g. `0301.10F7`), not by the IP-encoded form (`0192.0000.0002.0247`) that `set_gateway_and_address` stores from a raw IP. `connect_to_device` re-scans and re-sets the address before login; if it still fails, the gateway-to-runtime port (TCP 11740 by default) is probably blocked.

**`Refused: the application has prepared values this call did not set`** — values are prepared in the IDE (monitoring view, *Prepared value* column) but not written. `write_variable` / `force_variable` / `release_force` would commit them too, so they refuse. Write or clear them in the IDE (`list_forced_variables` shows them).

**`PREVIEW - nothing was changed.`** — the reply of a gated tool. Call `confirm_online_action` with the code and the summary line (see [Online safety](#online-safety)).

**`REFUSED: the summary differs from the preview`** — the summary must be the `Summary:` line of the preview without the prefix, character for character. A new preview with a new code follows.

**`REFUSED: target changed since the preview` / `application state changed since the preview`** — between the preview and the confirmation another PLC, simulation or state was set. Check the new preview and confirm it with its code.

**`The node address does not contain the IP, so ipAddress alone cannot pick the PLC`** — repeat `connect_to_device` with `nodeAddress` set to one of the listed nodes.

**`... is a '<type>', not the device of the project`** — the node belongs to another kind of PLC than the project device (e.g. a Raspberry Pi project against the local Control Win). Nothing was logged in; pick the right node or fix the device in the project.

**`CODESYS stopped while the command was running`** — CODESYS ended during the call. The outcome is unknown and stays open in the audit log: check the PLC, then repeat the action (its success supersedes the open entry).

**Variables still forced after an upgrade from 0.19.0 or earlier** — the old `write_variable` forced. `list_forced_variables` lists them; `release_force(all=true)` releases them.

## Development

```bash
npm install
npm run build      # tsc + copy src/scripts/ -> dist/scripts/
npm test
npm run typecheck
pwsh dev/check-scripts.ps1   # ASCII + template-reference static checks
```

Project layout:

```
src/
  bin.ts              CLI entry point
  server.ts           MCP tool / resource registration
  launcher.ts         CODESYS process management + session adoption
  ipc.ts              File-based IPC transport
  headless.ts         Headless fallback executor
  script-manager.ts   Python template loading + interpolation
  executor-proxy.ts   Race-free executor swap during background auto-launch
  result-parser.ts    RESULT_JSON marker extraction
  scripts/            IronPython 2.7 watcher + helpers + tool scripts
tests/
  unit/               IPC, script manager, launcher
  integration/        Script pipeline + manual CODESYS tests
```

## License

MIT, see [LICENSE](LICENSE)
