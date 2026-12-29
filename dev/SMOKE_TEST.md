# Smoke test sequence

Manual sequence to run after a substantive change to the server, watcher,
or any tool script. Static checks (ASCII, template references) live in
`dev/check-scripts.ps1`; this file covers the runtime side that requires
a live CODESYS instance.

## Pre-flight

```powershell
pwsh dev/check-scripts.ps1   # static checks
npm run build                # tsc + script copy
```

Then either reconnect the MCP server (`/mcp` in Claude Code) or restart
the host so the new build is loaded. With cache ON (the default), script
template edits also need the reconnect.

## Smoke sequence

A test project with at least one Application + Device must already exist.
The dev project for this repo is `TipTopCompletenessV2.project`.

| # | Tool call | Expected |
|---|-----------|----------|
| 1 | `get_codesys_status` | `state: ready`, non-null `pid` |
| 2 | `open_project(projectFilePath="<dev-project>")` | `Project opened` |
| 3 | `get_all_pou_code(projectFilePath="<dev-project>")` | Full POU list. Regression test for the IronPython 2.7 cp1252 encoder bug; non-ASCII chars (e.g. `§`) preserved |
| 4 | Read resource `codesys://project/<encoded-path>/pou/<X>/code` | Single POU returns; non-ASCII chars preserved |
| 5 | `list_project_libraries(projectFilePath="<dev-project>")` | Library list, version info |
| 6 | `compile_project(projectFilePath="<dev-project>")` | 0 errors |
| 7 | `get_compile_messages(projectFilePath="<dev-project>")` | Empty error list |
| 8 | `set_simulation_mode(projectFilePath="<dev-project>", enable=true)` | `Simulation mode enabled on device. Current state: True` |
| 9 | `set_credentials(username="", password="")` | `Default credentials set (user='').` |
| 10 | `set_simulation_mode(projectFilePath="<dev-project>", enable=false)` | `Simulation mode disabled on device. Current state: False` |

If the dev project also has a real PLC reachable, also exercise:

| # | Tool call | Expected |
|---|-----------|----------|
| 11 | `connect_to_device(projectFilePath="<dev-project>", ipAddress="<plc-ip>")` | `Connected to device for application: <name>` |
| 12 | `get_application_state(projectFilePath="<dev-project>")` | `Application: <name>`, `State: <state>` |
| 13 | `disconnect_from_device(projectFilePath="<dev-project>")` | OK |

## Visualization tools

Throwaway project with an installed device (e.g. CODESYS Control Win V3
x64; frame parameters need it) and a `PLC_PRG` with `iCount : INT;
aiVals : ARRAY[0..9] OF INT; xBtn : BOOL;`.

| # | Tool call | Expected |
|---|-----------|----------|
| V1 | `create_visualization(path="Application/VIS_Row", interface="VAR_IN_OUT\n\tiVal : INT;\nEND_VAR")` | Created with interface |
| V2 | `create_visualization(path="Application/VIS_Main")` | Created (no interface) |
| V3 | `add_visu_elements(path="Application/VIS_Row", elements=[{type:"TextField", name:"txt", text:"%d \u0150", props:{"Text variables.Text variable":"iVal"}}])` | Added; backup path reported |
| V4 | `add_visu_elements(path="Application/VIS_Main", elements=[{type:"Frame", name:"fr", frame:{references:["VIS_Row"], params:{iVal:"PLC_PRG.aiVals[5]"}}}, {type:"CheckBox", props:{"Variable":"PLC_PRG.xBtn"}}, {type:"TextInput", props:{"Text variables.Text variable":"PLC_PRG.iCount"}, input:{min:0,max:100}}, {type:"Button", text:"Go", props:{"Input configuration.Tap.Variable":"PLC_PRG.xBtn"}, actions:[{type:"ChangeShownVisualization", visualization:"VIS_Row"}]}])` | 4 added |
| V5 | `compile_project` | 0 errors |
| V6 | `get_visualization(path="Application/VIS_Main")` | Frame param `iVal = PLC_PRG.aiVals[5]`, input events listed; `\u0150` intact in VIS_Row |
| V7 | `update_visu_elements(..., dryRun=true, updates=[{element:"fr", x:100}])` | DRY RUN, `Position.X: 0 -> 100`, nothing changed |
| V8 | `set_visualization_interface(path="Application/VIS_Row", declaration="VAR_IN_OUT\n\tiVal : INT;\nEND_VAR\nVAR_INPUT\n\txFlag : BOOL;\nEND_VAR")` | Frame `fr` refreshed, no dropped params; `get_visualization` shows `xFlag` and keeps `iVal` |
| V9 | `delete_visu_elements(path="Application/VIS_Main", elements=["fr"])`, then `compile_project` | Removed; 0 errors |
| V10 | `add_visu_elements` with type `Nope`, property `Position.Z`, frame reference `VIS_Nope`; `get_visualization(path="Application/Visualization Manager")` | Clear errors, nothing changed |

WebVisu check (needs the local `CODESYS Control Win V3 - x64` service,
started as administrator; simulation mode serves no WebVisu): set
simulation off, `connect_to_device(ipAddress="127.0.0.1")`,
`start_stop_application(action="start")`, open
`http://localhost:8080/webvisu.htm`. Headless alternative: Edge with
`--headless=new --remote-debugging-port=9222` plus a small CDP script
(`Input.dispatchMouseEvent`, `Page.captureScreenshot`; Node 20 needs
`--experimental-websocket`). `disconnect_from_device` afterwards; check
`Logged In: False`.

## Write and force (0.20.0)

Throwaway project on the local `CODESYS Control Win V3 - x64` (127.0.0.1, simulation off) with a `PLC_PRG` holding
`iCount : DINT;` (implementation `iCount := iCount + 1;`), `iHeld : INT := 11;`, `aArr : ARRAY[0..2] OF INT := [1, 2, 3];`,
`iA, iB, iC, iD : INT;` and a visualization with a slider on `PLC_PRG.iSlider : INT` as the WebVisu start visualization.
`connect_to_device(ipAddress="127.0.0.1", nodeAddress="0001")`, full download, start.
About 25 minutes; W4, W5 and W9 need someone at the IDE / browser. Since 0.21.0 every write, force, release,
download and start / stop is gated: confirm each preview with `confirm_online_action`, or run with
`--trusted-target Gateway-1/0001`.

| # | Tool call | Expected |
|---|-----------|----------|
| W1 | `write_variable(variablePath="PLC_PRG.iCount", value="1000000")`, `read_variable`, `list_forced_variables` | Counts on from 1000000 (reply: "differs" note), nothing forced |
| W2 | `force_variable(values=[{variablePath:"PLC_PRG.iCount", value:"500"}])`, read, `release_force(variablePaths=["plc_prg.icount"])`, read | Stands at 500, then counts on from 500 |
| W3 | `write_variable(values=[iA 11, PLC_PRG.iNoSuchVar 22, iB 33])`; then `[iA 11, iB "abc", iC 1]` | "Cannot read", resp. "Preparing ... failed"; nothing changed, nothing left prepared |
| W4 | In the IDE monitoring view prepare `iC := 77` (no F7 / Ctrl+F7); `write_variable(PLC_PRG.iA, 5)` | Refused naming `PLC_PRG.iC = INT#77`; `list_forced_variables` shows it still prepared. Clear it in the IDE |
| W5 | In the IDE force `iD` (prepare 5, F7); `force_variable(PLC_PRG.aArr[1])`; `write_variable(PLC_PRG.iD)`; `release_force(["PLC_PRG.aArr[1]"])`; `release_force(all=true, restore=true)`; `release_force(["PLC_PRG.iD"])` | Both listed (`iD` without scope); write refused "(listed as 'iD')"; after the release `iD` stays; all+restore refused for the unscoped entry; the full path releases it |
| W6 | `force_variable(PLC_PRG.iHeld, 8)`, then `write_variable(values=[iA 1, plc_prg.iheld 9])` | Refused, points to `release_force`; `iA` unchanged |
| W7 | `release_force(["PLC_PRG.iHeld"], restore=true)`; force `aArr[1]` 42 and release without restore | 8 -> 11 (restored); 42 stays 42 |
| W8 | Force `aArr[1]`, `disconnect_from_device`, `connect_to_device`, `list_forced_variables` | No dialog, the reply names `PLC_PRG.aArr[1]`; still forced after the login |
| W9 | `write_variable(PLC_PRG.iSlider, 40)`; drag the slider in a real browser (`http://localhost:8080/webvisu.htm`); `read_variable` | Thumb at 40 %, the variable follows the drag, nothing forced |

End: `release_force(all=true)`, `list_forced_variables` shows 0. `get_application_state` shows the forced count;
`download_to_device` names the forces it removed.

## Online gate and audit log (0.21.0, 0.22.0)

Same project and runtime as above, logged in with `nodeAddress="0001"`, application running, nothing forced, and
a throwaway project with a Control for Raspberry Pi SL device (offline only) for S13. The audit file is
`<project>.online-audit.jsonl` next to the project. About 50 minutes; S5 needs someone at the IDE, S12 someone
watching the permission prompts, S6 / S7 a changed server registration and an MCP reconnect each, S9 / S14 kill
CODESYS (warn first; kill by the PID of `get_codesys_status`, never by name; the runtime keeps running). Never
connect to another PLC on the network. "Confirm" below means `confirm_online_action(code, summary)` with the
preview's code and `Summary:` line.

| # | Check | Expected |
|---|-------|----------|
| S1 | Each gated tool: `write_variable(iHeld 22)`, `force_variable(iA 7)`, `release_force(all)`, `start_stop_application(stop)`, `download_to_device(auto)` | Preview with target (gateway with address, node 0001, state run, simulation: no), old -> new values, forces, code and `Summary:`; `release_force` with nothing forced answers without a code. PLC unchanged, no new audit line |
| S2 | Confirm each (write, force, release with restore, stop, download, start) | Runs; `start` + `done` per action, `trusted: false` |
| S3 | A used code; a summary with one character changed; another action's summary; a code after 5 minutes (issue another code meanwhile) | `REFUSED` (used / summary differs / summary differs / expired); a known code gets a new preview built from the stored parameters, PLC unchanged |
| S4 | `disconnect`, `set_simulation_mode(true)` (reply `Current state: True`), `download_to_device` preview (no login: state, forces `unknown`), `set_simulation_mode(false)`, confirm | `REFUSED: target changed since the preview` (simulation reports type 4097); audit `refused` |
| S5 | Preview `write_variable` while running; stop the application in the IDE; confirm | `REFUSED: application state changed since the preview: run -> stop` |
| S6 | Server with `--online-policy read-only` (without `--enable-eval`; together they stop the start with FATAL) | Every gated tool and `confirm_online_action` refused; reading works; `eval_python` not registered |
| S7 | Server with `--trusted-target Gateway-1/0001`; `write_variable` once | Runs at once, `Trusted target (Gateway-1/0001)` line; audit `trusted: true`, target with `gatewayAddress` `localhost:1217`. `--trusted-target 0001` stops the start with an explanation |
| S8 | Audit file read-only (`attrib +r`); confirm a code | `Refused: the audit log ... cannot be written`, PLC unchanged. `attrib -r` afterwards |
| S9 | With S7's server: a watcher waits for a `download_to_device` `start` line, waits 2 s, kills CODESYS by PID; then `get_codesys_status` | Status lists the action with unknown outcome; no `done` / `failed` for it; after the relaunch a clean download writes `superseded` for it and the status no longer lists it |
| S10 | Search the audit file for the device password (plain and base64) | Not found |
| S11 | `connect_to_device(ipAddress="127.0.0.1")` without `nodeAddress`; with a `nodeAddress` not in the scan | Error with the node list, not connected; error naming the missing node |
| S12 | Untrusted server: one `write_variable` and its confirmation; trusted server: one `write_variable` | Exactly one permission prompt, showing the summary; none on the trusted target |
| S13 | Raspberry Pi project: `connect_to_device(nodeAddress="0001")`; device address set to `0001` and `connect_to_device()` | Both: `... is a 'CODESYS Control Win V3 x64', not the device of the project`, `Logged In: False` |
| S14 | Same run as S9: time from the kill to the error of the download call | A few seconds (exit event or health check), not the 120 s timeout |

End: restore the server registration (trusted targets `none`), `list_forced_variables` shows 0.

## Meter, bar, slider, spin box (0.18.0)

Needs the templates and catalog entries of `dev/SPEC_VISU_ELEMENTS.md` 1.2. WebVisu as above.

| # | Check | Expected |
|---|---|---|
| N1 | `add_visu_elements` with all six types, each bound to a variable | Added, backup path in the reply |
| N2 | `compile_project` | 0 errors, no duplicate element names |
| N3 | Two elements of each type, only one of them with changed limits | The other keeps the toolbox defaults |
| N4 | WebVisu: write the variable of the meters and the bar | Needle and bar follow; the three meters look different |
| N5 | WebVisu: move the slider, click the spin box | `read_variable` returns the new value within the limits |
| N6 | Limits bound to variables | The scale follows the variable |
| N7 | `update_visu_elements` with `dryRun`, then for real | Only the given fields change |
| N8 | Unknown property path | Error with suggestions, nothing changed |
| N9 | Add a `TextField`, `CheckBox`, `ComboBox`, `WebBrowser` | Same result as in 0.17.0 (regression for 1.3) |

## Removing input actions (0.19.0)

Test project only, local Control Win (127.0.0.1) for the WebVisu checks; ask before the download. Setup: a
visualization with `btnR1` (one `ExecuteST`: `iA := iA + 1`), `btnR2` (three `ExecuteST`: `iB := iB + 1`, `iC := 99`,
`iD := iB * 10`, the last one shows the order), `btnR3` (`ChangeShownVisualization` to `VIS_S1`), a rectangle, and two
target visualizations with a label. Click in WebVisu (headless Edge over CDP works for buttons), read the counters with
`read_variable`.

| # | Step | Expected |
|---|---|---|
| R1 | `removeActions` the only action of `btnR1` | Click does nothing in WebVisu (`iA` 0), compile clean, no empty event in `get_visualization` |
| R2 | Remove the middle action of `btnR2` | After three clicks `iB` 3, `iC` 0, `iD` 30 (order kept) |
| R3 | `btnR3`: remove index 0 and `addActions` ChangeShownVisualization `VIS_S2` in one call | Only `VIS_S2` opens; `uid` unchanged |
| R4 | Wrong `type` and index out of range in one call; the same entry twice | All problems listed at once (duplicate refused by the TS check), nothing changed |
| R5 | `dryRun` with removals and an add | Lists `action.<event>[i]: "<type>: <text>" (would be removed)`, project not modified |
| R6 | Temporarily `raise` after `vu_remove_actions` in `dist/scripts/update_visu_elements.py` | "all changes of this call were rolled back from the backup", actions and GUIDs as before; restore the file (`npm run build`) |
| R7 | Close and reopen the project | Actions as after the write |

## IDE-parity step 1 (0.10.0)

Test project only. Start from a project with `PLC_PRG` in `MainTask` and an FB
`FB_Test` with a method `M1` (create with `create_pou` / `create_method`).

| # | Tool call | Expected |
|---|-----------|----------|
| P1 | `get_pou_code(pouPath="Application/FB_Test", includeChildren=true)` | Declaration and implementation with `N| ` prefixes, `M1` as its own block |
| P2 | `get_pou_code(..., section="declaration", startLine=2, endLine=3, lineNumbers=false)` | Only lines 2-3, `lines 2-3 of n` |
| P3 | `replace_in_pou(pouPath="Application/FB_Test", section="declaration", edits=[{oldText:"END_VAR", newText:"\tiCnt : INT; // sz\u00e1ml\u00e1l\u00f3\nEND_VAR"}], dryRun=true)` | If `END_VAR` occurs more than once: error with line numbers; otherwise diff, nothing written |
| P4 | Same with unique context and `dryRun=false`, then `get_pou_code` | Written, accents intact, CRLF kept (no blank-line doubling in the IDE), project saved |
| P5 | `replace_in_pou` with an `oldText` that is not there but differs only in spaces | Error with the whitespace hint, nothing written |
| P6 | (no manual step) | The stale-hash refusal cannot be provoked by hand (read and write run inside one call). P4 succeeding proves the read and write hashes agree on SP20 P5 |
| P7 | `compile_project` | 0 errors |
| P8 | `list_tasks()` | `MainTask` with its kind, interval, priority and `PLC_PRG` |
| P9 | `create_pou(name="PRG_B", type="Program", ...)`, `configure_task(taskName="MainTask", addPous=["PRG_B"], dryRun=true)` | Planned list `PLC_PRG, PRG_B`, nothing changed |
| P10 | Same without `dryRun`; then `addPous=["FB_Test"]` | Added; FB refused (`not a PROGRAM`) |
| P11 | `configure_task(taskName="MainTask", addPous=["PRG_C"], position=0)` (after creating `PRG_C`) | `PRG_C` first, or a clear "position is not supported" error listing `task.pous` members |
| P12 | `configure_task(taskName="MainTask", removePous=["PRG_B"])`, then `list_tasks()` | Removed (`Removed via: object manager (TaskObject.POUs.RemoveAt)`), `list_tasks` no longer shows `PRG_B` in `MainTask`; never "updated" with an unchanged list |
| P12b | `configure_task(taskName="MainTask", priority=5)`, then `event` on an Event task: `configure_task(taskName="EvTask", create=true, kind="Event", event="PLC_PRG.xTrig")` (declare `xTrig : BOOL` in `PLC_PRG` first) | Priority 5 on the existing task; event task created with its event (or an error listing task members) |
| P13 | `configure_task(taskName="FastTask", create=true, kind="Cyclic", interval="t#5ms", priority=2, addPous=["PRG_B"])`, `list_tasks()` | New task with priority 2 (or an error listing task members) |
| P14 | `add_library("Util, * (System)")` or another installed library, `remove_library("Util", dryRun=true)`, then without `dryRun` | Found; removed (or an error listing Library Manager members); `list_project_libraries` no longer shows it |
| P15 | `compile_project` | 0 errors |

Record every "members:" error in the CHANGELOG entry and fix the call before
the release.

## IDE-parity step 2 (0.11.0)

Test project only (the `Smoke.project` of step 1: `PLC_PRG`, `FB_Test` with `M1`, `PRG_B`, `PRG_C`, tasks
`MainTask` / `FastTask` / `EvTask`).

| # | Tool call | Expected |
|---|-----------|----------|
| S1 | `get_codesys_status()` | First line `Server: codesys-mcp 0.10.0` (the version is bumped at the release) |
| S2 | `browse_project()`; `browse_project(includeMembers=true, glob="**/FB_*")`; `browse_project(glob="**/M1", includeMembers=true)` | Tree with kinds (`PROGRAM`, `FUNCTION_BLOCK`, `Task`, `Library Manager`; note any `Object` that should have a name); `FB_Test` found; `.../FB_Test/M1 (METHOD)` |
| S3 | `create_or_replace_pou(parentPath="Application", name="FB_Motor", type="FunctionBlock", declaration="FUNCTION_BLOCK FB_Motor\nVAR_INPUT\n\txOn : BOOL;\nEND_VAR\nVAR\n\trSpeed : REAL;\nEND_VAR", implementation="", children=[{kind:"Method", name:"Start", declaration:"METHOD Start : BOOL", implementation:"Start := xOn;"}, {kind:"Property", name:"Speed", declaration:"PROPERTY Speed : REAL", get:{implementation:"Speed := rSpeed;"}, set:{implementation:"rSpeed := Speed;"}}, {kind:"Action", name:"Reset", implementation:"rSpeed := 0.0;"}], dryRun=true)` | Plan: created Start, Speed, Reset; nothing changed |
| S4 | Same without `dryRun`; then `get_pou_code(pouPath="Application/FB_Motor", includeChildren=true)` | Created; check line `0 error(s)`; Start, Speed with Get and Set, Reset with the given texts (or an error naming `create_action` / members: record it) |
| S5 | Same POU again with `children=[{kind:"Method", name:"Start", declaration:"METHOD Start : BOOL", implementation:"Start := xOn AND rSpeed > 0.0;"}, {kind:"Property", name:"Speed", declaration:"PROPERTY Speed : REAL", set:false}]` | Replaced Start and Speed, kept Reset, backup path shown; `get_pou_code` shows no `Speed/Set` |
| S6 | Same POU with `children=[{kind:"Property", name:"Speed", declaration:"PROPERTY Speed : REAL", set:{implementation:"rSpeed := Speed;"}}]` | Error `has no Set accessor` with `rolled back from the backup; nothing saved`; `get_pou_code` unchanged; the `.pou-backup` folder next to the project holds the export files |
| S7 | `create_or_replace_pou(parentPath="Application", name="PRG_C", type="FunctionBlock", declaration="FUNCTION_BLOCK PRG_C\nVAR\n\tn : INT;\nEND_VAR", implementation="n := n + 1;", dryRun=true)`, then without `dryRun` | Warnings: type change PROGRAM -> FUNCTION_BLOCK and `Task 'MainTask' calls 'PRG_C'`; `compile_project` reports the task call (C80); `configure_task(taskName="MainTask", removePous=["PRG_C"])` then `compile_project` 0 errors. (Without `implementation` the old body is kept on a type change; it may reference variables the new declaration no longer has.) |
| S8 | `create_or_replace_pou(... name="F_Scale", type="Function", declaration="FUNCTION F_Scale : REAL\nVAR_INPUT\n\tx : REAL;\nEND_VAR", implementation="F_Scale := x * 2.0;", mode="create")`; again with `mode="create"` | Created, check 0 errors; second call: `already exists (mode create)` |
| S9 | `replace_in_pou(pouPath="Application/FB_Motor/Start", section="implementation", edits=[{oldText:"Start := ", newText:"Start = "}])`, then `get_compile_messages(objectPath="Application/FB_Motor")`; undo with `replace_in_pou` | One error for `.../FB_Motor/Start` without a build; after the undo `0 error(s)` |
| S10 | Resources list; read `codesys://guide/st-dialect` | Both guide resources listed and readable |
| S11 | `compile_project` | 0 errors. C373 for `EvTask` may be missing: the incremental build does not repeat warnings of unchanged objects, and `compile_project` deliberately never cleans (a clean breaks the next online change) |

Record every "members:" error in the CHANGELOG entry and fix the call before
the release.

## IDE-parity step 3: library documentation (0.12.0)

Test project only (`Smoke.project`; its Library Manager references `Standard`).

| # | Tool call | Expected |
|---|-----------|----------|
| L1 | `search_libraries(query="TON")` | `FUNCTION_BLOCK TON (standard, 3.5.18.0 (system)) [STANDARD.TON] - Implements a timer with a turn-on delay` first; other hits (`LTON`, ...) after it |
| L2 | `search_libraries(query="standard", kind="library")` | `standard, ...` marked `referenced`; other matches (if any) marked `dependency` |
| L3 | `get_library_info(libraryName="Standard", element="TON")` | Declaration-like output: documentation with `Example:` / `Value ranges:`, `VAR_INPUT IN : BOOL; PT : TIME;`, `VAR_OUTPUT Q : BOOL; ET : TIME;` with comments; no `M` / `STARTTIME` |
| L4 | Same with `includeHidden=true` | Additional block `VAR  (internal)` with `M` and `STARTTIME`; `Attributes: hide_all_locals` (shown in L3 too) |
| L5 | `get_library_info(libraryName="Standard")` | Elements grouped by kind with first documentation lines, incl. TON, TOF, TP, R_TRIG, F_TRIG, CTU, CTD, CTUD, RTC, SR, RS. `LEN_Internal` / `Memcopy_Internal` are listed too: they carry no hiding attribute, and the CODESYS library browser shows them as well (in its `Internal` folder) |
| L6 | `get_library_info(libraryName="Standard", element="Nope")` | Clear error naming the library |
| L7 | `search_libraries(query="BLINK", scope="installed")` | Takes a few seconds; `BLINK` in `Util, ...` with its comment line (names only) |
| L8 | `get_library_info(libraryName="Util", element="BLINK")` (Util not referenced) | Comment of BLINK and the note "Not loaded for this project: names and comments only" |
| L9 | `add_library("Util, * (System)")`, then L8 again, then `remove_library("Util")` | With the reference: full declaration of BLINK (inputs / outputs) from the language model |

## IDE-parity step 3: rename with references (0.13.0)

Test project only (`Smoke.project`: `FB_Motor` with `rSpeed` used in `Start`, `Reset`, `Speed/Get`; `PRG_B` called by `FastTask`).
First add an instance in `PLC_PRG` (skip if it is already there): declaration `fbMotor : FB_Motor;` (`replace_in_pou`), implementation `fbMotor(xOn := TRUE);` (`replace_in_pou` with `oldText: ""` and `section: "implementation"` when the body is empty).

| # | Tool call | Expected |
|---|-----------|----------|
| R1 | `rename_variable(objectPath="Application/FB_Motor", variable="rSpeed", newName="rSpeedX", dryRun=true)` | 4 objects listed (FB_Motor, Start, Reset, Get); nothing changed |
| R2 | Same without `dryRun`; `get_pou_code("Application/FB_Motor", includeChildren=true)` | `rSpeedX` everywhere, no `rSpeed`; project saved; `get_compile_messages(objectPath="Application/FB_Motor")` 0 errors |
| R3 | `rename_variable(objectPath="Application/FB_Motor", variable="xOn", newName="xEnable")` | `FB_Motor` declaration, `Start` and the call `fbMotor(xEnable := TRUE)` in `PLC_PRG` changed |
| R4 | `rename_variable(objectPath="Application/FB_Motor", variable="nope", newName="x")` | Clear error, nothing changed |
| R5 | `rename_object(objectPath="Application/FB_Motor", newName="FB_Drive", updateReferences=true, dryRun=true)`, then without `dryRun` | Dry run lists `FB_Motor` and `PLC_PRG`; after it the declaration in `PLC_PRG` reads `fbMotor : FB_Drive;`; compile 0 errors |
| R6 | `rename_object(objectPath="Application/PRG_B", newName="PRG_BX", updateReferences=true)`; `list_tasks()` | `Task calls updated by the tool: FastTask` (or `... already updated by the refactoring`); `FastTask` calls `PRG_BX` |
| R7 | `rename_object(objectPath="Application/PRG_BX", newName="PRG_B")` (no `updateReferences`), `list_tasks()`, then `configure_task(taskName="FastTask", removePous=["PRG_BX"], addPous=["PRG_B"])` | Only the object renamed, the reply says references were not changed; `FastTask` still calls `PRG_BX` until `configure_task` fixes it |
| R8 | `rename_object(objectPath="Device/Plc Logic/Application", newName="App2", updateReferences=true)` | Refused (applications are never renamed) |
| R9 | Rename back with `updateReferences=true` / `rename_variable` (`FB_Drive` -> `FB_Motor`, `xEnable` -> `xOn`, `rSpeedX` -> `rSpeed`), `compile_project` | 0 errors |

## Source mirror (0.15.0)

Test project only, with one object of every kind (ST / CFC / FBD / LD / SFC / IL POUs, FB with method, property and action,
GVL with accented characters in a comment, DUTs, text list, visualization, folder `Utils` with one function).
`M` = the mirror folder `<project>.src`.

| # | Tool call | Expected |
|---|-----------|----------|
| M1 | `export_source_mirror(dryRun=true)`, then without `dryRun` | Dry run writes nothing; then one file per object, section markers in `.st`, JSON files, `mirror.json`; IL bodies and the Visualization Manager under "Not mirrored" |
| M2 | Export again; export to a second folder | 0 added / changed / removed; both folders byte-identical |
| M3 | `git init` + commit in `M`; `replace_in_pou` (one line), `rename_variable`, `update_visu_elements` (one text), `set_textlist` (one row); `diff_source_mirror(baseDir=M, projectFilePath)` | Exactly these changes: the variable in every object that uses it, `elements[btnStart].properties.Texts.Text: "Start" -> "Run"`, `rows[2]: added ...`; the new visualization text also appears in `GlobalTextList` (CODESYS adds it) |
| M4 | Export again, `git diff` in `M` | The same changes plus the hashes in `mirror.json` |
| M5 | `rename_object(FB_Pump -> FB_Motor, updateReferences=true)`, diff, export, diff | `renamed ... (was ...)` plus `PLC_PRG` changed, unchanged members not listed; after the export "No differences" |
| M6 | Own files in `M` and in `M/.../Utils`, then export; export into a non-empty folder without `mirror.json` | Own files untouched; the foreign folder is refused |
| M7 | `git clone` of `M` with `core.autocrlf=true` (CRLF files), export into the clone | All files unchanged |
| M8 | Change one object inside and one outside `Utils`; `export_source_mirror(scope="Application/Utils")`, then a full diff | Only files below `Utils` written / removed; the diff still shows the change outside |
| M9 | `export_source_mirror(scope="**/F_*", includeNonText=false, outputDir=<new>)`, diff against it; full export with `includeNonText=false` into `M` | Diff limited to the exported scope; JSON / XML files in `M` stay |
| M10 | `diff_source_mirror(baseDir, otherDir, maxDiffLines=3)`; neither / both of `projectFilePath` and `otherDir`; a project that is not open | Works without CODESYS, truncation is reported; clear errors |
| M11 | `compile_project`, export, restart CODESYS, reopen, export to a new folder | Byte-identical before and after the restart |

## Source mirror import and PLCopenXML (0.16.0)

Copy of the test project of the section above, with a fresh mirror `M` (`export_source_mirror`). `A` = `Application`.

| # | Tool call | Expected |
|---|-----------|----------|
| I1 | `import_source_mirror()` right after the export | Dry run by default, "Nothing to import." |
| I2 | Change a body (`replace_in_pou`), a GVL and a method; `import_source_mirror()`, then `dryRun=false` | Dry run shows exactly the three diffs (project -> mirror) and writes nothing; then written, backups listed, compile 0 errors; `diff_source_mirror` "No differences"; GUIDs unchanged |
| I3 | Delete an FB with members, an interface, a DUT, the persistent GVL and the folder `Utils`; import with `dryRun=false` | All rebuilt with the same texts in the same places (graphical members refused and listed); compile |
| I4 | Create a POU and a method that are not in the mirror; import without and with `deleteMissing=true` | Listed as kept; then deleted, backup exists |
| I5 | `rename_object` of an FB, change a text list and a visualization, then import | Rename refused with the new path; text list / visualization under "never imported" |
| I6 | Copy `M`, change a body, add a new FB and (by hand, also in `mirror.json`) a method below the GVL, remove a DUT; import it with `deleteMissing=true, dryRun=false` | The error names the GVL method, "everything rolled back", `diff_source_mirror` and all GUIDs as before |
| I7 | Import a mirror of another project | Refused, works with `force=true` |
| I8 | `scope="Application/Utils"` with changes inside and outside | Only the inside one is written |
| X1 | `export_plcopen_xml(objects=["Application/Utils", "Application/FB_Pump"], outputFile)`; again; a method; an IL POU | Written; second call refused without `overwrite`; method refused; IL warning |
| X2 | `import_plcopen_xml` of that file: default, then `dryRun=false` with `skip` | Dry run lists the conflicts; `skip` changes nothing |
| X3 | Change the FB, then `conflict="replace"`, `dryRun=false`, target `Application` | Old text back, GUID of the FB kept, the function is still in `Utils`, backups listed, compile 0 errors |
| X4 | `conflict="rename"` | Copies `<name>_1` |
| X5 | Replace over an object with an IL body and over an enum with text list | Skipped with the reason |
| X6 | Import into an empty application folder with `useFolders=true` | Folder structure recreated |
| X7 | A broken XML file and a non-PLCopenXML file | Clear error, nothing changed |
| X8 | Temporarily `raise` after `import_xml` in `dist/scripts/plcopen_import.py`; `replace` and `rename` | "everything rolled back", all GUIDs as before; restore the file (`npm run build`) |

## Reliability (0.23.0)

Throwaway copies of a test project; the local Control Win runtime only for the login checks. Details and results:
`dev/SPEC_RELIABILITY.md` 2.8.

| # | Step | Expected |
|---|---|---|
| P1 | Edit by hand in the IDE (not saved), `shutdown_codesys` | Refused, the project is named, the edit is still there |
| P2 | Unsaved edit, `shutdown_codesys(unsaved: 'save')`; again with `'discard'` | Saved / not saved, CODESYS closed, no `<project>.~u` left |
| P3 | Unsaved hand edit, `/mcp` | CODESYS keeps running (same PID), the new server adopts it, the edit is still there |
| P4 | `eval_python` `sleep(150)` with `timeoutMs` 200000 | Success after 150 s |
| P5 | The same with 60000; another tool at 80 s; status at 160 s | "Still running ..." / "Refused: CODESYS is still running ..." at once / "Late result: ... succeeded after 150 s" once |
| P3b | `eval_python` `sleep(300)` with `timeoutMs` 5000, then `/mcp` at once; a tool call; status after the end | One CODESYS; "Refused: CODESYS is still running eval_python ..."; "Late result: eval_python ... succeeded after 300 s" once |
| P3c | Clean project, `/mcp`, then a tool call | The old CODESYS quits (no `<project>.~u`); exactly one new CODESYS |
| P8 | `open_project` with the other project saved / unsaved / logged in | Switches and names both / refused (`unsaved`) / refused (disconnect first) |
| P9 | `compile_project` with the path of a project that is not open | `the open project is X, the call asked for Y` at once |
| P10 | `open_project` with a missing file, then with a corrupt file | Refused before closing / error, the previous project is open again |

## Diagnostics (0.25.0)

Fresh test project copy (one device, one application, `PLC_PRG` fault generator with `xFault`, a `VAR RETAIN`
and a persistent list), local Control Win only. Details and results: `dev/SPEC_DIAGNOSTICS.md` 7.1.

| # | Step | Expected |
|---|---|---|
| D1 | `read_device_log` with defaults | Newest first, warning and higher only |
| D2 | Write `xFault := TRUE`, then `get_application_state` | `Exception active: yes` with a pointer to `read_device_log` |
| D3 | `read_device_log` `minSeverity: exception` | `DivisionByZero` first |
| D4 | `limit: 5`, `minSeverity: debug` | 5 entries, truncated, matched > 5 |
| D5 | Unknown `logger` | Error with the logger list |
| D6 | Runtime stopped, `read_device_log` | "Not logged in ... connection was lost (PLC runtime stopped?)", no password hint |
| R1-R3 | Warm reset after D2, start; known RETAIN / PERSISTENT values; cold reset | Exception cleared, runs again; warm keeps both; cold loses RETAIN only |
| R6 | Halted on a breakpoint, `reset_application` | Refused, nothing changed |
| R8 | Project with several applications, no `applicationName` | Error with the list |

## Notes

- `connect_to_device` is known to fail with `Stack empty` after enabling
  simulation through the scripting API — see README's troubleshooting
  section. Workaround: click `Online -> Login` once in the IDE per session.
- After step 6 fails for any reason, do not proceed past step 7.
