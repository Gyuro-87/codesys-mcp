# Changelog

## 0.25.2 — 2026-12-29

Fix: a regular CODESYS shutdown is no longer reported as a crash.

### Fixed
- After a regular `shutdown_codesys` (and after a save that outlived its time limit and then quit CODESYS by itself), `get_codesys_status` showed `Last Error: CODESYS process died unexpectedly`: the 2 s health check saw CODESYS quit before the shutdown had moved to `stopping` (finding F3). A quit the server asked for now ends in `stopped` without an error, and a completed shutdown clears an older error. A CODESYS that ends without being asked to is still reported as died unexpectedly.

## 0.25.1 — 2026-12-29

`read_variable` reads a whole program or GVL; read errors without the traceback.

### Fixed
- `read_variable` reads a whole program or global variable list by its name (`PLC_PRG`, `GVL`): every variable, expanded like a structure, at most 200 values with the rest counted. Variables that cannot be read as a whole are left out and named in the header: `VAR_TEMP`, constants, `VAR_EXTERNAL`, instances of library types (read their members by name, e.g. `PLC_PRG.fbTimer.ET`); the compiler's hidden header of a persistent list is skipped.
- `read_variable` with a program name returned the whole script output with a traceback ("The monitoring expression uses an invalid area or area offset"). A name that is not a program or global variable list of the compiled application (unknown, or a GVL not used by the code) now gets one line, and any failed single read gives only the CODESYS reason (e.g. "Reading 'PLC_PRG.x' failed: Invalid expression").

## 0.25.0 — 2026-12-29

Diagnostics: read the PLC log after a runtime fault, and reset the application.

### Added
- `read_device_log` (read-only, allowed under `--online-policy read-only`): PLC log entries, newest first, filtered by `minSeverity` (default `warning`), `component` and `contains` (case-insensitive), `limit` 1-200 (default 50), `logger` (default `PlcLog`; an unknown name lists the loggers of the PLC). Each entry: timestamp as the PLC delivers it, severity, component name, error id, text with the runtime markup removed. The reply says how many entries matched and whether it was truncated. There is no scripting API for the log; it is read through the IDE's logger service (`ILoggerServiceHandler`, the service of the Log tab, probe P2) with a hard limit of 10 s. The time zone of the timestamps is not reported by CODESYS: they are returned unconverted with a note (CODESYS Control Win was seen to log UTC). There is no time filter: the PLC clock cannot be read from a script (probe P7).
- `reset_application` (gated): warm reset (RETAIN and PERSISTENT kept) or cold reset (RETAIN lost, PERSISTENT kept). The preview shows the effect on the variables, that the application stops and is not started again, and the forces that will be removed: both resets remove every force (probe P6). Refused while the application is halted on a breakpoint. Reset origin is not offered. The reply gives the state before and after and whether an exception is still active; a state that cannot be read back is reported as an unknown outcome.
- `get_application_state` reports `Exception active: yes / no` and, for an active exception, points to `read_device_log` and `reset_application`.
- Workflow guide: "After a runtime fault": read the log first, fix the cause, reset only after that.

### Notes
- Acceptance D7 (accented text in the log) and R5 (`reset_application` under `--online-policy read-only`) are covered by unit tests only: the test project has no `CmpLog` library, and the read-only refusal is the one shared by all gated tools.
- **Permission prompt: use an `ask` rule.** Acceptance R4, Claude Code 2.1.358: in auto mode, `confirm_online_action` ran without a question although it carries `anthropic/requiresUserInteraction` (Boolean in `tools/list`, R4a); with `"permissions": { "ask": ["mcp__codesys__confirm_online_action"] }` in `~/.claude/settings.json` auto mode asked (R4b). The README now recommends the `ask` rule first; it said before that the marker alone prompts "also in auto mode". See [Online safety](README.md#online-safety).

## 0.24.0 — 2026-12-29

Reliability step 2: `read_variable` reads whole arrays, ranges and structures; `applicationName` for projects with several applications; `create_boot_application`; connection errors say what does not answer.

### Added
- `create_boot_application` (gated): saves the code running on the PLC as its boot application, the code the PLC starts after a restart; the application keeps running. CODESYS always saves the PLC code, also when the project differs (probe V4), so the tool compares the project code with the PLC code (in the preview and again right before the action) and refuses a difference or a comparison that is not possible unless `fromPlcCode: true`. The summary names the code source and says that this starts after a PLC restart.
- `applicationName` on every online tool and `compile_project`, for projects with several applications: `Device/App2` (device, then application) or a name that is unique in the project. The tools no longer set the IDE's active application (it used to switch in the user's IDE), and the device of a call (address, gateway scan, the target shown by the confirmation gate) is the one above the chosen application instead of the first device of the project.
- `read_variable` reads a whole array or structure and a range of the last index (`GVL.aValues[3..7]`, `GVL.aGrid[1..2, 0]`): one line per value with its type, at most 200 values with the rest counted. Bounds come from the compiler model (constant and negative bounds resolved) and are checked before the read: an index outside them or a reversed range is refused with the real bounds, nothing is read. All values are read with one `read_values` call (200 values in about 0.5 s instead of about 40 s one by one). Structures and function blocks of the project are expanded into members; a library type (e.g. `TON`) is refused with a pointer to reading its members by name. A plain value is read as before, now with its declared type instead of "unknown".

### Changed
- With several applications, an online tool called without `applicationName` is refused with the list of applications. Before, it used the IDE's active application and the first device of the project, so with two devices the gate preview could name the wrong device. `compile_project` without a name still builds the active application. `set_simulation_mode` still acts on the first device.

### Fixed
- `download_to_device createBootApplication: false` reported "not created" while CODESYS created the boot application itself (application setting "Implicit boot application on download", on by default; finding F2). Now the call is refused when that setting (or the one for online changes) applies to the mode, with a pointer to the setting; the setting is read without marking the project changed.
- A failed login no longer always blames the credentials. "No connection to the device" (runtime not running, or the node is not the PLC) and "Network call failed" (gateway not running) get their own hint without the password advice; the authentication hint stays for real authentication errors. A modal dialog that holds an online call is explained: "Device User Logon" means the credentials were not accepted (Cancel ends the call), "No connection to the device" that the runtime does not answer.
- Lazy launch (`--lazy-launch`): when CODESYS ends while the server uses it (closed by hand, quit by the previous server's stop script after `/mcp`, crashed), the next call starts it again. Before, every call failed with "launcher state is 'error'" until `launch_codesys`.

## 0.23.1 — 2026-12-29

Fixes: `connect_to_device` could change the code on the PLC; `/mcp` while logged in to a PLC blocked CODESYS on a dialog.

> **Safety fix.** The scripting `login(OnlineChangeOption.Keep)` is documented as "do not online update, do not download", but on SP20 P5 it performs an **online change when the project code differs from the PLC** (seen three times on CODESYS Control Win: the PLC code id changed to the project's, the cycle counter went on, the new values were active). `connect_to_device` used it, so connecting with an edited project wrote the edit to the PLC without preview, confirmation or audit line. `download_to_device` used it to read the state before its own login, so a `mode: full` download could start with an online change.

### Fixed
- `connect_to_device` logs in with the IDE's own application login, which never transfers code, and compares the project code with the code on the PLC (code generation, then code and data id). The reply says "the project code is the code on the PLC" or "the project differs from the code on the PLC; nothing was transferred". If that login is not available in the CODESYS version, the call fails without logging in; there is no fallback to `Keep`.
- `download_to_device` reads the state before the download with the same login.
- A unit test fails when any script logs in with `OnlineChangeOption.Keep`.
- `/mcp` or a client exit while an application is logged in to a PLC left CODESYS blocked on the modal question "This operation will close all connections and logout from all applications": the server stop closed the (saved) project, which needs a logout. CODESYS now stays open then and the next server adopts it. `shutdown_codesys` refuses while logged in ("call disconnect_from_device first"), also with `unsaved: 'save'` / `'discard'`; with `'save'` it still saves.

## 0.23.0 — 2026-12-28

Reliability: no lost work, no false results, project switching (dev/SPEC_RELIABILITY.md step 1). Live-verified on SP20 P5 with CODESYS Control Win V3 x64 (probes L1-L5, acceptance P1-P11).

> **Behaviour change: CODESYS survives `/mcp` and the exit of Claude Code.** Claude Code ends the whole process tree of the server (closed stdin, then a hard kill on Windows), which killed CODESYS and lost unsaved edits (probe L3). CODESYS is now started through a short-lived PowerShell, outside that tree. When the server stops (signal or closed stdin) it closes CODESYS only when no project has unsaved changes; otherwise, and always with `--keep-alive` (which did nothing before), CODESYS stays open and the next server adopts it.

> **Behaviour change: tools never switch projects by themselves.** With another project open every tool except `open_project` fails at once: "the open project is X, the call asked for Y". `open_project` closes the open project only when it has no unsaved changes and is not logged in to a PLC.

### Added
- `shutdown_codesys` checks for unsaved changes: refused with the project names, or `unsaved: 'save'` / `'discard'`. A check that gets no answer (a script still runs, a dialog) counts as unsaved.
- `close_project` tool; `open_project` gets `unsaved` and names the closed project. A file that cannot be opened brings the previous project back; a missing file is refused before anything is closed.
- A call whose time limit runs out while CODESYS still runs it answers "Still running in CODESYS ..., outcome unknown, not cancelled" instead of a failure. New calls are refused at once while it runs (also while a modal dialog holds a command). The late result is read and deleted, `get_codesys_status` shows the running call and, once, the late result (tool, succeeded / failed, duration); a gated action gets its audit `done` / `failed` line from it. This holds across a server restart (`/mcp`): the next server adopts the command still running (tool and start time come from the watcher's start marker), refuses new calls until it ends, and reports a result that came while no server ran instead of deleting it. Commands that never started are removed when a session is adopted.
- A server that starts while the previous one still decides whether to close CODESYS (`/mcp` starts the next server 0.6 s after closing the old one's stdin) waits for the outcome (`stopping.signal`, up to 20 s): it adopts the CODESYS that stays open, or starts one when the old one has quit. Never two.

### Known limitations
- A gated action still running when the server restarts (`/mcp`): its late result shows up in `get_codesys_status`, but its audit line stays open (superseded by a later success of the same action).

### Changed
- `shutdown_codesys(unsaved: 'save')` gives saving its own 120 s limit. If saving outlives it, the reply says saving still runs and CODESYS closes itself when it ends (no `discard` offer).
- `shutdown_codesys` names what it saved / discarded also when the script has quit CODESYS before its result was written (answer file `shutdown-answer.json`).
- `open_project` / `close_project`: a PLC login state that cannot be read counts as logged in; the error says so.
- Changing tools (`create_or_replace_pou`, `rename_variable`, `rename_object`, `remove_library`, `configure_task`, `set_textlist`, the visualization writers, `import_plcopen_xml`, `replace_in_pou`) answer an unreadable result with "the change may have been made; check it" (not in a dry run); `replace_in_pou` reported success there.
- The watcher waits for a script without a limit of its own and marks a started command (`results/<id>.started`). The old 120 s limit never fired on SP20 P5: `execute_on_primary_thread` returns only when the script has ended (probe L4).
- The watcher retries opening a just-renamed command or script file for about a second. One try failed about 2 in 100 runs under CPU load (sharing violation; the cause of the rare `ipc.test.ts` failure, R6); with the retry it did not occur in 400 runs under the same load.
- A script that succeeded with an unreadable result is an error with the reason ("The script ran, but its result could not be read: ..."; changing tools add "check it"), never an empty reply. Fixed in eleven parse sites plus `create_project` and `create_project_archive`, which reported success; a unit test keeps the old pattern out.
- `connect_to_device` writes the device address only when gateway or node differ: a rewrite of the same address marked the project as unsaved (probe L1).
- The shutdown script closed projects through `se.projects`, which is not iterable (only `.all`): `save` / `discard` and a server stop on a clean project ended CODESYS through the terminate / kill path instead of closing the projects.
- The commands carry the calling tool (read before the first await); watcher 0.5.0 writes it with the start time into the start marker and the result.
- The health check runs every 2 s (no exit event for a CODESYS outside the tree).
- `--kill-existing-codesys` warns in its description that unsaved work is lost.

## 0.22.0 — 2026-12-24

Follow-up of the online gate. Live-verified on SP20 P5 with CODESYS Control Win V3 x64 (acceptance S1-S14).

> **Behaviour change: the `confirm` parameter is gone.** The five gated tools (`write_variable`, `force_variable`, `release_force`, `download_to_device`, `start_stop_application`) answer with a preview, a code and a one-line summary written by the server; the new tool `confirm_online_action(code, summary)` runs the action with the parameters stored at the preview. The summary (gateway, node, device, action, every value old -> new) must be repeated character for character. Only `confirm_online_action` carries `_meta["anthropic/requiresUserInteraction"]`, so Claude Code asks once per action, with the summary in the prompt (0.21.0 asked for the preview call too). A call with `confirm` is rejected by the schema.

> **Behaviour change: `--trusted-target` takes `<gateway>/<node>`.** A node address alone (`--trusted-target 0001`) stops the start with an explanation: node `0001` is the local runtime of whichever gateway is used. `Gateway-1/0001` is trusted only while that gateway points at this computer (loopback host and port 1217); any other gateway address or port (a remote gateway, an SSH tunnel) needs the full form `Gateway-1@192.0.2.10:1217/0301.1032`. The gateway name is free text and the GUID of the default gateway is the same in every installation, so the address decides (probe on SP20 P5: `config_params` `{0: 'localhost', 1: 1217}`).

### Added

- `confirm_online_action(code, summary)`. Refused under the `read-only` policy. `--no-client-prompt` now applies to this tool only.
- The target record (preview, audit log) contains the gateway address (`gatewayAddress`, `host:port`).
- Audit `superseded` line: when the same tool later succeeds on the same target, every unfinished `start` it makes obsolete is closed with a new line (`supersededBy`); status and `get_application_state` no longer list it. For write / force / release only if the new action touches every variable of the old one (`release_force` with `all: true` covers every earlier release); download and start / stop always. Existing lines are never changed.

### Changed

- `connect_to_device` without `ipAddress` / `nodeAddress` checks the device kind of the node saved in the project too (not in simulation): another device kind is an error before the login; a kind that cannot be compared or a node missing from the gateway scan gives a `WARNING` in the reply. With `nodeAddress`, an uncomparable kind gives the same warning.
- A call waiting for CODESYS fails at once when the CODESYS process ends (exit event, else the 5 s health check), instead of waiting for its timeout (120 s for a download). A gated action interrupted that way stays open in the audit log (outcome unknown).
- A refused confirmation gets a new preview from the stored parameters, not from anything given with the confirmation. An expired code is reported as expired (not as unknown) for another 5 minutes.
- The `download_to_device` summary says whether the application stops (`yes` / `only if an online change is not possible` / `no`) and whether it is restarted afterwards (`yes` / `if it was running` / `no (state ...)` / `no (restoreState=false)`).
- `superseded` also compares `gatewayAddress` when both lines have it (an action through a tunnel port is not closed by a success through `localhost:1217`); lines without the field keep the old comparison.
- Line breaks and other control characters in a variable path or value are refused before anything runs; in a value read from the PLC they become spaces in the summary.
- Real network data in the docs and tests replaced by neutral examples (192.0.2.x, `0301.1032`, `0301.10F7`).

## 0.21.0 — 2026-12-24

Step 2 of `dev/SPEC_ONLINE_SAFETY.md`: confirmation gate and audit log. Live-verified on SP20 P5 with CODESYS Control Win V3 x64 (probes G1-G5, acceptance S1-S11).

> **Behaviour change: the gated tools now need two calls.** `write_variable`, `force_variable`, `release_force`, `download_to_device` and `start_stop_application` answer a call without `confirm` with a preview (target, action, forces) and a one-time code, and change nothing. The same call repeated with `confirm: "<code>"` runs it. Scripts and prompts that called these tools once must add the second call; for a local test runtime `--trusted-target <node>` keeps one call. Claude Code asks before every call of these tools (`_meta["anthropic/requiresUserInteraction"]`; `--no-client-prompt` turns that off).

> **Behaviour change: `connect_to_device` with `ipAddress` alone no longer connects.** The node address does not contain the IP (G4), so a single scan node was accepted even if it was another PLC (P7, seen live: with the local runtime down, the only node was a Raspberry Pi on the network). Now `ipAddress` without `nodeAddress` always fails with the node list; pass `nodeAddress`.

### Added

- Confirmation gate (`src/online/gate.ts`): a 4-character code, one use, 5 minutes, bound to the tool and its parameters (canonical JSON, project path resolved). A wrong, used, expired or foreign code is refused with a new preview.
- The script checks the target (project, device, device type, node, gateway, application and its GUID, simulation) and the application state again right before the action (`_online_target.py`); a change since the preview refuses the action with a new preview.
- Audit log `<project>.online-audit.jsonl` next to the project file (`src/online/audit.ts`): a `start` line before every gated action (if it cannot be written, the action is refused), then `done`, `failed` or `refused`; target, parameters, before / after values, `trusted`, server version, time with offset. Never the password; written values are logged, so it is in `.gitignore`.
- `get_codesys_status` shows the online policy, trusted targets, the client prompt setting and actions with unknown outcome (a `start` without an end, e.g. CODESYS died during a download); `get_application_state` shows those of its project.
- CLI: `--online-policy confirm|read-only` (env `CODESYS_ONLINE_POLICY`; `read-only` refuses the gated tools and cannot be combined with `--enable-eval`), `--trusted-target <node>` (repeatable; one call, still logged), `--no-client-prompt`.
- `download_to_device.createBootApplication` (default `true`). The preview shows mode, whether the application stops, boot application and the forces the download will remove; without a login those are `unknown` (the preview never logs in). The reply shows the boot application result.
- Tool annotations: gated tools `destructiveHint: true`, reading online tools `readOnlyHint: true`.

### Changed

- `connect_to_device`: the chosen node must be in the gateway scan and of the project's device kind (scan id decimal vs. descriptor id hex, G1); otherwise it fails and the device address is not changed. With `nodeAddress` alone the gateway is scanned too. The node list marks nodes whose last address byte matches the IP (a hint only).
- `start_stop_application` needs a login and reports the state afterwards.
- `release_force` with nothing forced answers without a code.

### Fixed

- `set_simulation_mode` read the state back with the non-existent `is_simulation_mode` and always reported `None`; it uses `get_simulation_mode()` now (G2).

## 0.20.0 — 2026-12-24

Step 1 of `dev/SPEC_ONLINE_SAFETY.md`: write and force. Live-verified on SP20 P5 with CODESYS Control Win V3 x64 (probes F1-F6, acceptance W1-W9 incl. IDE prepared values / forces and WebVisu).

> **Behaviour change: `write_variable` now writes, it no longer forces.** Up to 0.19.0 it committed with `force_prepared_values`, so every written variable stayed forced (a WebVisu slider bound to it no longer moved, a counter stood still) and any value prepared by hand in the IDE was committed with it. Now it writes once with `write_prepared_values`: the program may overwrite the value at once. For a held value use the new `force_variable`. Variables forced by earlier versions stay forced on the PLC until released: check with `list_forced_variables`, release with `release_force`.

### Added

- `force_variable(values)`: forces 1..50 variables; forcing a forced variable again changes its value. The value is read back (up to 2 s) and checked against the forced list; a difference is an error.
- `release_force(variablePaths | all, restore)`: releases forced variables, also those forced in the IDE. `restore: true` writes back the value from before the first force. A release is `set_unforce_value` + `force_prepared_values`.
- `list_forced_variables`: forced variables of the application with their current values (also IDE forces), plus uncommitted prepared values.
- `write_variable.values`: 1..50 variables written in one commit, instead of `variablePath` + `value`.
- `connect_to_device.nodeAddress`: picks a node of the gateway scan (with `ipAddress`) or sets the node address directly (alone).
- `get_application_state` shows the number and names of forced variables (when logged in).
- `disconnect_from_device` and `shutdown_codesys` name the variables that stay forced on the PLC; they never release them (forces survive logout, application stop and CODESYS exit).
- `download_to_device` names the forces the download removed (an online change and a full download remove every force) and those still forced.

### Changed

- Write, force and release refuse while the application has prepared values they did not set (committing would write them too) and list them; they belong to the user.
- `write_variable` refuses a forced variable and points to `release_force`.
- All or nothing before the commit: every path is read first (a bad path changes nothing), every value is prepared, and on any failure the values prepared by the call are cleared. CODESYS rejects an invalid literal already while preparing.
- The reply shows the old, requested and read-back value per variable. For a write a difference is a note (the program may have written it since); for a force it is an error.
- `connect_to_device` no longer takes the first node when the gateway scan finds several and none matches the device clearly: it fails with the node list (name, address). Seen live: the local runtime plus a Raspberry Pi on the network.
- Paths and values travel as base64 JSON, not pasted into the script text. Empty values and the markers `<Unforce>` / `<Unforce and restore>` are refused (they would clear or release instead of write).
- A variable forced in a POU editor is listed by CODESYS without its scope (`iD` for `PLC_PRG.iD`); such an entry matches every path ending in `.iD`, so a write to it is refused and `release_force` with the full path releases it.

### Removed

- `src/scripts/write_variable.py` (replaced by `online_values.py`, shared by the four tools).

## 0.19.0 — 2026-12-24

Step 2 of `dev/SPEC_VISU_ELEMENTS.md`: removing input actions. Live-verified on SP20 P5 with CODESYS Control Win V3 x64 (probes A2-A5, smoke R1-R7 incl. WebVisu).

### Added

- `update_visu_elements.removeActions: [{event, index, type}]`: removes input actions (indexes of the state before the call, type must match). All entries are checked before anything is written, also in `dryRun`, which lists the actions with their text. Removal runs before `addActions` (edit = remove + add). After the removal the actions are read back and compared with the plan; a difference restores the backup. A removed type that `addActions` cannot create is flagged in the reply.
- `get_visualization` lists the `index` of each input action within its event.
- A removed action is shown as `action.<event>[i]: "<type>: <text>" (removed)`, in a dry run `(would be removed)`.

### Changed

- `ipc.test.ts`: the roundtrip test prints the whole result on failure (a one-off failure in a full run showed only `false`).
- An action change is committed by one shared write-back (`vu_commit_actions`); it now raises if the element has neither `Position.X` nor `Center.X` instead of leaving the change uncommitted.

## 0.18.0 — 2026-12-24

Step 1 of `dev/SPEC_VISU_ELEMENTS.md`: meters, bar display, slider, spin box. Live-verified on SP20 P5 with CODESYS Control Win V3 x64 (probes E1-E4, smoke N1-N9 incl. WebVisu).

### Added

- Named templates (`TPL_<Type>`): template elements found by element name, for variants that share a CODESYS type name.
- `dev/visu-probe-elements.py`: probes for the new element types and for removing input actions.
- Property kind `number` for .NET `Single` values (scale limits of meter, bar display and slider). They were read as `complex` and could not be written; the value is now written as `System.Single` (a Python number is converted through text with the IDE culture, and `100.0` became 0 on a decimal-comma system).
- A `number` write reports the stored value: meter and bar display round the scale end up to start + n * main scale (`150.5` -> `175` with main scale 25).
- A scale start that is not less than the scale end is refused before writing (CODESYS answers it with a modal dialog that blocks the call); when both change, they are written in an order that never passes through such a state.
- Element types `Meter90`, `Meter180`, `Meter360`, `BarDisplay`, `Slider`, `SpinBox` (catalog entries and templates).
- Slider path `Page size` (hidden member, missed by the tree walk like the spin box paths).
- Spin box paths `Value range.Minimum value`, `Value range.Maximum value` and `Interval` (expressions under group nodes without display text, missed by the tree walk).

### Changed

- A number is accepted for an expression property and written as a literal.
- `update_visu_elements` checks a property against every element type that has it, not only the first one.
- `add_visu_elements` / `update_visu_elements` warn when CODESYS stores a scale value other than the requested one, or changes one that was not requested (meter and bar display re-round the end: main scale 25 -> 30 on 0..100 stores the end as 120). The line shows the stored value and `WARNING: ...`; the reply ends with a summary line.
- `Scale.Main scale` is written before the scale limits: meter and bar display re-round the end on every write, and a later main scale changed an end already written. The reply shows the value before the first write as the old value.
- A single scale limit is checked against the element's other limit (update) or the catalog default (add).
- `get_visualization` lists the label sizes that CODESYS recomputes after a scale change (`Label.Text height of labels`, `Label.Maximum text width of labels`) only with `includeDefaults`.
- The meter templates no longer carry the German default text "Zeigerinstrument" (an orphan member without a property path).
- `dev/visu-catalog-gen.py` adds or refreshes only the named templates by default, keeps the other catalog entries and refreshes the template export. `FULL = True` walks all types as before.

## 0.17.0 — 2026-12-14

### Changed

- The project, the npm package and the CLI command are now all called `codesys-mcp`; the repository is `Gyuro-87/codesys-mcp`. If the MCP client configuration starts the server by its previous command name, run `npm link` again and change the command to `codesys-mcp`.
- The session directory is now `%TEMP%/codesys-mcp/`. A CODESYS instance started by an earlier version is not adopted: close it before the update.

## 0.16.1 — 2026-12-14

Source mirror fixes after a first run on a real project (363 objects, 194 files, 13-30 s). Live-verified on SP20 P5 on a copy of it.

### Fixed

- Received network variable lists were reported as "Not mirrored" although their declaration is in the mirror. They now have the kind `nvlReceiver`. `import_source_mirror` still never writes them (the text comes from the sender's `.gvl` file), but now says so.
- `export_source_mirror`: image files are counted instead of listed one by one; they used to push the other skipped objects out of the reply.
- `export_source_mirror` names what mirrored objects lose without notice: device parameters, I/O mappings and the network settings of variable lists.

Mirrors written by 0.15.0 / 0.16.0 stay valid: an object whose kind was `unsupported` there is not reported as changed.

## 0.16.0 — 2026-12-14

Step B of `dev/SPEC_SOURCE_MIRROR.md`: the way back from the source mirror, and PLCopenXML exchange. Live-verified on SP20 P5 (`dev/SMOKE_TEST.md` I1-I8, X1-X8), including forced failures: every object, member and GUID came back.

### Added

- `import_source_mirror`: restores the ST objects of a mirror in the open project. Dry run by default; writes in place (GUIDs kept), creates what is missing, deletes extra objects only with `deleteMissing`; native backups, full rollback, compile at the end. What cannot be restored is refused and listed.
- `export_plcopen_xml` / `import_plcopen_xml`: PLCopenXML files with lossless declarations; import with dry run by default and `conflict` = `skip` / `replace` / `rename`. A replaced object stays in its folder; objects with an IL body are never replaced (the format loses it).

### Changed

- Native POU backups (`_backup_utils.py`) never reuse an existing file name, which would open a modal question.

## 0.15.1 — 2026-12-14

### Fixed

- `create_pou` ignored `language` and always created an ST POU. The language is now passed to CODESYS; live-verified on SP20 P5 for every type / language pair. SFC for a Function is refused by CODESYS and gets a clear error.
- `create_pou` with `type: "Function"` always failed (`Parameter name: return_type`). The function is now created with return type `INT`, to be changed with `set_pou_code`.

## 0.15.0 — 2026-12-14

Source mirror (step A of `dev/SPEC_SOURCE_MIRROR.md`): version control and change review without the CODESYS Git / SVN add-ons. Live-verified on SP20 P5 (`dev/SMOKE_TEST.md` M1-M11): byte-identical export after a compile and a CODESYS restart; a 194-object project exports in 16 s.

### Added

- `export_source_mirror`: writes the open project as a deterministic text folder, one file per object plus the manifest `mirror.json` (formats and limits: README). Read-only on the project. Prunes only files listed in the previous manifest; refuses a non-empty folder without one, a foreign file in the way and a manifest pointing outside the folder. `scope` (path or glob) leaves the rest of an existing mirror alone; `includeNonText`, `dryRun`.
- `diff_source_mirror`: compares a mirror with the open project or with a second mirror. Renamed and moved objects are found by GUID; unchanged members of a renamed object are not listed. Line diffs (Myers, several hunks) for text, key-level diffs for JSON.
- `codesys://guide/workflow`: mirror at the start of a session, diff at the end.

### Changed

- The library reference reader of `list_project_libraries` moved to `_libman_utils.py` (shared with the mirror collector); no change in the output.

## 0.14.0 — 2026-12-01

Web Browser element, change shown visualization by expression, visualization fixes (interface read mode, point based elements, `Use gradient color`, `Radius setting`) and a watcher fix (0.3.2: unreadable command files no longer block the queue). All live-verified on SP20 P5; the gradient / radius writes also on a CODESYS Control for Raspberry Pi device.

### Fixed

- `set_visualization_interface` in read mode (no `declaration`) failed with `name 'ensure_project_open' is not defined`: the server passes the read-only helper set there (`require_project_open`), the script always called `ensure_project_open`. Read mode now calls `require_project_open`, write mode `ensure_project_open`; a unit test renders the script with the helper set the server really passes (the old test used the read-write set for all scripts).
- `get_visualization` failed with "Position.X not found" on visualizations with point based elements (Line, Polygon, Polyline, BezierCurve have no `Position.*`; seen on two visualizations of a user project). Missing position properties read as `null` and are left out of the element JSON. The same cause broke adding an input action to such an element (the commit write-back of pitfall 20 wrote `Position.X`); it now falls back to `Center.X`.
- `Use gradient color` could not be set ("unknown property"; seen on Button / RoundedRectangle elements of a user project): it was missing from the catalog, and new elements have no `m_bUseGradient` member, so `get_property` / `set_property` cannot resolve the path (a member holding the default is dropped when stored; after a reset to `false` `get_property` still answers but `set_property` fails). The path is now in the catalog of Rectangle, RoundedRectangle, Ellipse, Polygon, Polyline, BezierCurve, Button and Pie, and is read from / written to the element's member list through the object manager (`VU_LAZY_MEMBERS`, `vu_lazy_read` / `vu_lazy_write`). The gradient colours themselves (`Gradient setting.*`) stay style defaults.
- `Radius setting.Radius` (VISU_ST_STYLE / RELATIVE / EXPLICIT) and `Radius setting.Value` were missing from the RoundedRectangle catalog. Both are device dependent (`ConfigurableRoundRectRadius`; available on CODESYS Control for Raspberry Pi, not on CODESYS Control Win), and `Value` is only visible with `Radius = VISU_ST_EXPLICIT`; set both in one call: `Radius` goes first when it becomes VISU_ST_EXPLICIT, `Value` goes first when the call switches away from it (`vu_prop_order`). Where they are not available, the tools now say why instead of "unknown property".
- Watcher (0.3.2): a command file that cannot be read (e.g. its script is missing) was never deleted, so the worker picked it again every poll and every later command waited behind it. It is now removed after the error result is written.
- Live-verified on SP20 P5 (2026-12-01): interface read; Line with a ChangeShownVisualization action added, read back, compile 0 errors 0 warnings; two user-project visualizations with point based elements (68 elements / 1 Line, 45 elements / 4 Lines) read without error. Runtime behaviour of an action on a Line was not tested in WebVisu. `Use gradient color` on a new Button and Rectangle set, reset and set again, read back by `get_visualization`, compile 0 errors 0 warnings; a RoundedRectangle radius on Control Win is refused with the device note and rolled back. On a CODESYS Control for Raspberry Pi device (a user-project visualization, archive first): radius VISU_ST_EXPLICIT / 12 / 25 and gradient on a RoundedRectangle and a Button written, read back through CODESYS `get_property`, then restored to the original state (STYLE, value 5, no gradient) in one call; compile 0 errors (only the project's existing warnings). Watcher 0.3.2: an unreadable command got one error result, was deleted, and the next command ran.

### Added: Web Browser element (`WebBrowser`)

- `add_visu_elements` adds the toolbox "Web Browser" (`VisuFbWebBrowser`, no `VisualElementType` value) from the bundled template export like the text field; shortcuts `url` (`Control variables.URL`) and `show` (`Control variables.Show`, `true`/`false` -> `TRUE`/`FALSE`). An added WebBrowser gets `Show = TRUE` unless given (empty Show = compiler warning "Missing element configuration"). `Control variables.Back` / `.Forward` are settable through `props`.
- The URL is a STRING expression: a `"..."` literal is refused (it compiles, but WebVisu gets a broken relative URL, seen on SP20 P5), a bare `http://...` is refused (compile error C9); use `'http://...'` or a variable.
- `get_visualization` reads the four control variables. Their group nodes in the description tree have no display text, so the tree walk could not name them (all collapsed to `Control variables.Variable`, which `get_property` rejects); `VU_TYPE_EXTRA_PATHS` lists them per type name.
- The template element was copied from a hand-made one into `VIS_Templates` (a probe project) and the catalog entry appended. The catalog was **not** regenerated as a whole: on a project with an uninstalled device the generator returns fewer paths for other types (no `Center.*`, TextField 45 -> 5), see `CLAUDE.md` pitfall 17.
- Live-verified on SP20 P5 / Control Win V3 x64 (2026-12-01, copy of McpDemo): bad URLs (`"..."`, bare) refused with nothing changed; two WebBrowsers added (default `Show = TRUE`, `show: false`, `Back` via props), updated (URL, Show, Back cleared, Forward, Rotation, Invisible), read back with `get_visualization`; compile 0 errors, 0 warnings.

### Added: change shown visualization by expression

- `add_visu_elements` / `update_visu_elements`: a `ChangeShownVisualization` action takes `visualizationExpression` (a STRING expression, e.g. a frame parameter `sBackVisu`) instead of `visualization`; exactly one of the two. It creates the action with `ChangeShownVisualizationType.AssignmentExpression` (native export: `AssignExpr`, `Type = AssignExpression`); the target is not checked at write time.
- Live-verified on SP20 P5 / Control Win V3 x64 (2026-11-30): a frame `VIS_Header` with `VAR_INPUT sBackVisu : STRING(40)` and a "Back" button using the expression, three pages passing different targets; compile 0 errors; in WebVisu the button switches to the page given by the parameter, and two browser tabs switch independently of each other.

## 0.13.0 — 2026-11-22

Steps 3.1 and 3.3 of `dev/SPEC_IDE_PARITY.md`; with it the spec is complete (3.1 closed as NO-GO). The rename tools are live-verified on SP20 P5 against CODESYS Control Win V3 x64 3.5.20.50: every step of the "IDE-parity step 3: rename with references" section of `dev/SMOKE_TEST.md` passed (two smoke runs). Smoke run 2: object rename with a type reference in another POU (dry run lists both, declaration rewritten, compile 0 errors), program rename with task call, both directions back, compile 0 errors. The reply now tells task calls updated by the tool from those the refactoring had already updated (it did so in one direction of the same rename only).

### Added: rename with reference update (spec 3.3)

- **`rename_object` `updateReferences`** (default `false`, decided in review) and `dryRun`: the rename runs through the CODESYS refactoring service, the same engine as the IDE's Refactoring -> Rename, so every reference is rewritten by the compiler's cross references (declarations, calls, qualified access), not by text search. Task calls of a renamed program are not covered by the refactoring and are updated with the task primitives afterwards. `dryRun` lists the objects that would change. Applications are refused (pitfall 19).
- Smoke run 1 fix: POUs, types and GVLs are renamed with `CreateRenameSignatureOperation`, which rewrites every use (R5: with `CreateRenameLanguageModelProvidingObjectOperation` the declaration `fbMotor : FB_Motor` in another POU stayed and the build failed; that operation renames only the object and is kept for objects without a declaration). Variable renames (R1-R3, incl. a named parameter in a call in another POU), errors (R4, R8) and task calls (R6, R7) passed.
- **`replace_in_pou`**: an empty `oldText` fills an empty section (smoke run 1: an empty implementation could not be written with `replace_in_pou`).
- **`rename_variable`**: renames a variable of a POU, GVL or DUT and all its references the same way (`dryRun` too). `rename_symbol` stays as the textual fallback.

How it works (probes 11-16, SP20 P5): `Refactoring.plugin` `APEnvironment.RefactoringService`; `Factories.CreateRenameLanguageModelProvidingObjectOperation(handle, guid, reason, newName)` / `CreateRenameVariableOperation(ownerGuid, variable, reason, newName)`; `operation.FindCrossReferences(ref)` for the dry run; `PerformRefactoring(operation, ui)`. The service changes a snapshot copy of the project and leaves the transfer to the UI: the refactoring dialog applies it through a tree diff view (`DisplayTwoProjects`, `SetAllAccepted(Content)`, `Finish(True)`). The tool's UI object wraps the real `RefactoringDialog` without showing it and runs the dialog's own no-preview branch (read from its IL); objects the refactoring cannot update cancel the whole operation. `clr.AddReference` of `refactoring.dll` is refused by the script sandbox, so the types come from the loaded assembly via `clr.GetPythonType`. Probe 16: variable rename (4 objects) ~300 ms, object rename ~110 ms, both reversible.

### Not built: `get_ide_context` (spec 3.1, NO-GO)

Probes 7-10 on SP20 P5: the frame is reachable, but during a script execution CODESYS is in a lengthy operation and reports no editor views (`ActiveView` = Messages view, `EditorViewInFront` null, `GetEditorViews()` empty, `GetEditorViews(handle, guid)` empty for every object while an editor with a selection was open; editor tabs are not in the WinForms control tree). MCP scripts run inside a script execution as well, so the open editor, caret and selection cannot be read. Recorded in `dev/SPEC_IDE_PARITY.md` and CLAUDE.md pitfall 23.

## 0.12.0 — 2026-11-22

Step 3.2 of `dev/SPEC_IDE_PARITY.md`: library documentation, released on its own (3.1 IDE selection and 3.3 reference-updating rename follow). Live-verified on SP20 P5 against CODESYS Control Win V3 x64 3.5.20.50: every step of the "IDE-parity step 3: library documentation" section of `dev/SMOKE_TEST.md` passed (two smoke runs).

### Added

- **`search_libraries`**: finds libraries and elements by name. Default scope `referenced`: the libraries loaded for the open project (direct references and their dependencies), read from the compiler's language model, so compiled libraries (98% of the installed ones) are covered; hits show kind, library, namespace and the first documentation line, referenced libraries are told apart from dependencies. Scope `installed`: the newest version of every installed library through the CODESYS library browser (names and comments, ~6 s for ~1000 libraries).
- **`get_library_info`**: the elements of one library grouped by kind, or one element rendered like a declaration: documentation comment (reStructuredText directives turned into plain headings), inputs / outputs / in-outs with types, initial values and comments, members. Internal elements and variables (`{attribute 'hide'}`) only with `includeHidden`. A library that is installed but not referenced falls back to the library browser (names and comments only) and says so.

### Fixed (smoke run 1)

- **Public elements were treated as hidden** (TON, TOF, TP, CTU, CTD, CTUD, R_TRIG, F_TRIG, RTC missing from `search_libraries` and the library overview): every attribute starting with `hide` counted, including `hide_all_locals`, which only hides the locals of a POU. Now an element is hidden only with `{attribute 'hide'}` or `{attribute 'conditionalshow'}` (the latter assumed for library internals such as `LEN_Internal`; to be confirmed in smoke run 2).
- **`includeHidden` did not show internal variables**: `M` / `STARTTIME` of TON are locals, not inputs or outputs; locals are now read and shown as a `VAR  (internal)` block with `includeHidden`. The element's attributes (`hide_all_locals`, `qualified_only`, ...) are listed.
- **Comments**: rst line blocks (`| a`, `| b`) are joined with ` / ` without the bar, ``` ``x`` ``` becomes `` `x` ``.

Smoke run 1: L2, L3, L6-L9 passed (TON declaration with documentation and commented variables; browser fallback for a non-referenced library and the full declaration after `add_library`); L1, L4, L5 failed on the hidden handling above. Smoke run 2: L1 (TON first without `includeHidden`), L3 (attributes, cleaned comments), L4 (`VAR  (internal)` with `M`, `StartTime`), L5 (all timers, counters, edge detectors) passed. `LEN_Internal` / `Memcopy_Internal` stay listed: they have no hiding attribute, and the CODESYS library browser lists them too (in its `Internal` folder); the expectation was changed. A function's return value is now shown in the header (`FUNCTION LEN_Internal : UINT`) instead of as an output. Known: the same library from two vendors (`3S` / `CODESYS`) appears twice in `scope="installed"`; some vendor comments contain markdown (`**Function**`).

### How it works (found by reflection, SP20 P5; probes 3-6)

The scripting API exposes the library list (`scriptengine.librarymanager`: `get_all_libraries`, `find_library(display_name)`, `get_file_path`; `ManagedLib.title / displayname / version / company / default_namespace / dependencies`) but no library contents. The contents come from two internal services reached through `LibManObject.plugin` `APEnvironment` (the same kind of entry point as the object manager used by `configure_task` and `set_start_visualization`):
- `LanguageModelMgr.LibraryContexts` (pre-compile contexts: `LibraryPath`, `Namespace`, `AllSignatures`) and `FindSignaturesByName(projectHandle, applicationGuid, callingObjectGuid, name)`; a signature carries `POUType`, `Comment`, `Attributes`, `Inputs` / `Outputs` / `InOuts` (variables with `Type`, `Comment`, `Initial`, `Attributes`) and `SubSignatures`.
- `GlobalLibraryBrowser(ManagedLibraryMgr, None, newestVersionsOnly)`: `Libraries` -> `Nodes` (name, type GUID, comment; folders nested).
Opening a library as a secondary project is no alternative: 2022 of the 2065 installed libraries are compiled (`.compiled-library*`), only 43 are `.library` sources.

## 0.11.0 — 2026-11-22

Step 2 of `dev/SPEC_IDE_PARITY.md`. Live-verified on SP20 P5 against CODESYS Control Win V3 x64 3.5.20.50: every step of the "IDE-parity step 2" section of `dev/SMOKE_TEST.md` passed (two smoke runs; findings and fixes below).

### Added

- **`create_or_replace_pou`**: an ST Program / FunctionBlock / Function with its methods, properties and actions in one call (until now `create_pou` + one `create_method` / `create_property` + `set_pou_code` per object). The declaration headers are authoritative: the return type of functions and methods and the type of properties come from them, and the header must match `type` and the names (checked on the TS side, `src/pou-compose.ts`, before CODESYS is called). Property accessors: texts for `get` / `set`, `false` removes one (read-only property). `mode` create / replace / upsert; children not listed are kept unless `removeMissingChildren`; an omitted implementation keeps the existing one. An existing POU is exported recursively to `<project>.pou-backup/` first; if any write step fails, the backup is imported back (or a half-created POU removed) and nothing is saved. A **type change** (decided in review: allowed with warnings) deletes and re-creates the POU, carries over the unlisted children the new type can hold (a FUNCTION holds none) and warns about task calls of a former PROGRAM. `dryRun` shows the plan and the warnings. After a write the reply contains the precompile messages of the POU (no build).
- **`browse_project`**: the project tree as a tool (until now only the resource), with readable kinds from the declaration keyword (`FUNCTION_BLOCK`, `VAR_GLOBAL`, ...) or the object type (`Folder`, `Task`, `Library Manager`, ...), `rootPath`, `maxDepth`, `includeMembers`, and `glob` (`*` within a level, `**` any depth, case-insensitive).
- **Guide resources** `codesys://guide/st-dialect` (CODESYS ST specifics and frequent compiler errors, written for this server) and `codesys://guide/workflow` (which tool for which change); the server `instructions` point to them, because many clients do not list resources on their own.
- **`get_codesys_status` shows the server version** (`Server: codesys-mcp x.y.z`), so a test session can tell which build runs.

### Changed

- **`get_compile_messages`** reads the current messages without a build: background-precompile syntax errors plus the last build's messages. New `objectPath` (messages of one object and its children; a shortened path matches by path segments) and `waitForPrecompile` (default true: re-read until two reads agree, the settle loop of `compile_project`, now shared as `readMessagesSettled`). The old description claimed the result was only the cached last build.

### Fixed (found in smoke run 1 on SP20 P5)

- **`create_or_replace_pou` could not create a FUNCTION** (`Specified argument was out of the range of valid values. Parameter name: return_type`): `create_pou` needs the return type for functions; it is now taken from the declaration header. The rollback removed the half-created POU correctly.
- **Object kinds**: property accessors show `ACCESSOR`, actions `ACTION` (`get_pou_code`, was `ExtendedObject[IScriptObject]`); in `browse_project` accessors show `Accessor` (was `Declaration`) and the entries under a task `Program call` (was `Object`). Some IDE nodes without a scripting kind (`Plc Logic`, `Project Settings`, `__VisualizationStyle`) still show `Object`.
- **`browse_project` with `glob` and `includeMembers`** listed only the matched POU; the members of every matched object are now listed below it.

Smoke run 1: S1, S3-S6, S9, S10 passed (create with method / property / action, read-only property, rollback from the backup on a failing write, scoped precompile messages, guide resources); S2 and S7 partly (findings above; the S7 expectation was wrong: on a type change the kept old body referenced a variable the new declaration no longer had, so the step now passes an implementation); S8 failed (FUNCTION, fixed above). C373 of a task without calls was missing from later builds: the incremental build does not repeat warnings of unchanged objects, and `compile_project` deliberately never cleans (see its comment: a clean breaks the next online change); not changed.

### Not done from the spec

- The type-change warning does not count `find_references` hits (a full-project search per call); it names the task calls and recommends `compile_project`.
- `_backup_utils.py` duplicates the small backup / restore part of `_visu_utils.py` instead of replacing it, so the live-verified visualization code stays untouched.

### Verified API surface (SP20 P5, smoke run 1)

`pou.create_action(name)`, removing a property accessor (`Get` / `Set` child `.remove()`), `export_native` / `import_native` on a POU (backup and rollback), `is_device` / `is_application` / `is_libman` / `is_folder` kinds in `browse_project`. Smoke run 2: `create_pou(..., return_type=...)` creates a FUNCTION (S8 both calls), members under glob matches, `Accessor` / `Program call` / `ACCESSOR` / `ACTION` kinds, compile 0 errors.

## 0.10.0 — 2026-11-22

Step 1 of `dev/SPEC_IDE_PARITY.md` (tools adopted from a comparison with the official CODESYS Development System MCP Server). Live-verified on SP20 P5 against CODESYS Control Win V3 x64 3.5.20.50: every step of the "IDE-parity step 1" section of `dev/SMOKE_TEST.md` passed (five smoke runs; findings and fixes below).

### Added

- **`replace_in_pou`**: targeted replacement of exact text in the declaration or implementation of a POU / Method / Property accessor / Action / DUT / GVL, instead of rewriting the object with `set_pou_code`. `edits` are applied in order and all-or-nothing; each `oldText` must match exactly once (in `section`, or across both sections when it is omitted) unless `replaceAll`. Not found: the error points to whitespace-insensitive matches; ambiguous: the error lists the line numbers. Line endings are normalised for matching and the section's own newline style is kept. The reply carries a compact unified diff (also for `dryRun`). The edit is computed on the TS side (`src/pou-edit.ts`); the write script (`write_pou_text.py`) checks a SHA-256 of each section against the text that was read and writes nothing if it changed in between (IDE edit, another call). Text travels as base64(UTF-8 JSON).
- **`get_pou_code`** as a tool (until now only the resource `codesys://project/{path}/pou/{pou}/code`, which trims the text): exact text of one object, `section`, `startLine` / `endLine` per section, `includeChildren` (methods, property accessors, actions), `lineNumbers` (default on, `N| ` prefix). The resource is unchanged.
- **`list_tasks`**: tasks of an application with kind, interval, priority, event and the called programs in call order.
- **`configure_task`**: create a task (and the Task Configuration if missing), change kind / interval / priority / event, add or remove program calls, optional insert `position`, `dryRun`. Called POUs must be `PROGRAM`s (checked from the declaration header); an FB or function is refused. Interval, kind and list consistency are checked before CODESYS is called.
- **`remove_library`**: removes a library reference by the name `list_project_libraries` shows (or placeholder name / resolved title) from the active application's Library Manager or `libraryManagerPath`; `dryRun`.

### Fixed (found in the first smoke run on SP20 P5)

- **`_to_unicode` crashed on non-string values** (`'KindOfTask' object has no attribute 'decode'`, `'int' object ...`): every value without `decode` (.NET enums, ints) is now converted with `unicode()`. This broke `list_tasks` and every `configure_task` call before the first change (nothing was modified).
- **`remove_library` did not find `Util`** when the reference was added as `Util, * (System)` (the form `add_library` creates): the part before the first comma of the reference name now matches too.
- **`replace_in_pou` reported one line too many** when `newText` ended with a newline (`lines 6-9` instead of `6-8`).
- **`list_tasks` / `configure_task` showed the default interval of non-cyclic tasks**: only Cyclic tasks show it now.
- **`get_pou_code` showed `ExtendedObject[IScriptObject]` as the object type**: the kind now comes from the first declaration keyword (`FUNCTION_BLOCK`, `METHOD`, `PROGRAM`, ...); objects without one (property accessors, actions) keep the proxy type name.

- **`configure_task` `removePous` did nothing and reported success** (smoke runs 2-4): the scripting list `task.pous` (`ScriptPouObjectList`: `add`, `insert`, `replace`, `remove(Int32 index)`, `remove(String pou_name)`; iterating yields the names) cannot remove on SP20 P5: `remove(pou_name)` returns without error and removes nothing, `remove(index)` raises "Cannot remove the specified item because it was not found in the specified Collection". Removal now goes through the CODESYS object manager (`GetObjectToModify` -> `TaskObject.POUs`, a `PouObjectList` with `RemoveAt(int)` -> `SetObject`, found by reflection; same entry point as `set_start_visualization`) and checks that exactly that call is gone.
- **`configure_task` saved even when the task did not end up as planned.** Before saving, the program calls are now compared with the plan; on a difference nothing is saved and the error shows expected vs. actual.

Smoke run 2: P8-P11, P13 and the rechecks of P1, P4 (`lines 7-8`), P14 (`remove_library("Util")`) passed; `task.pous.insert` and writing `priority` on a new task work. Smoke run 3: `priority` on an existing task and an Event task with `event` work; all four removal attempts failed, which led to the reflection probe above. Smoke run 4: `remove(index)` raised inside CODESYS; a reflection probe found the internal `TaskObject.POUs` list. Smoke run 5: removal through the object manager works (`PRG_B` removed from `MainTask`, kept in `FastTask`, compile 0 errors).

Smoke run 1 (SP20 P5, Control Win V3 x64 3.5.20.50): P1-P7, P14 (with the full reference name) and P15 passed; P8-P13 failed on the `_to_unicode` bug above and must be rerun.

### Changed

- The Library Manager resolution of `add_library` moved to the helper `_libman_utils.py` (`lm_resolve`), shared with `remove_library`. Behaviour unchanged.

### Verified API surface (SP20 P5)

`task.pous` enumeration and `insert(index, pou_name, comment)`, writing `task.priority` (as string, new and existing tasks) and `task.event`, removal of program calls through the object manager, `libman.remove_library(name)`. A removed program call, a changed priority and the new tasks persist after closing and reopening the project.

## 0.9.0 — 2026-11-16

### Added

- **Font size of visualization elements (`fontSize`).** `add_visu_elements` / `update_visu_elements` accept `fontSize` (or `props['Font variables.Size']`): a size in pt or an expression such as `GVL.iSize`; `null` clears it. The property is a `FontSizeObject` (`Expression`, `Unit='pt'`); the tools set its `Expression` and write the object back (a plain string would replace the object). `get_visualization` shows the expression instead of a read-only `{complex}` value; other style objects stay read-only. Verified live on SP20 P5 (28 pt / 12 pt on rectangles, read back, compile 0 errors). Meter / bar display elements and the static element font are not supported (see the backlog in `CLAUDE.md`: the meter / bar IEC type names are unknown and need the template route).
- **`add_library` chooses the Library Manager (`libraryManagerPath`).** It wrote into whichever `find("Library Manager")` returned first, although a project has one per application plus one at the project root. The default is now the Library Manager of the active application; `libraryManagerPath` takes the Library Manager path, its owner (`Application`) or `(project)`. A wrong target lists the available Library Managers; the reply names the one used. The speculative method probes (`insert_library`, `add_reference`) are gone, only the stub API `add_library(name)` is called. Verified live on SP20 P5: default → application, `(project)` → project level, `Application` → application, a visualization path refused, an uninstalled library reported, compile 0 errors. Removed from the 0.8.0 Known limitations.

- **Modal CODESYS dialogs are reported instead of timing out.** A script waiting on a modal dialog never returns, so a call used to end with a bare "timed out after 120000ms". Now the IPC poll loop checks, after 10 s and then every 5 s, whether the CODESYS main window is disabled and a visible window of the same process is open, and fails fast with `CODESYS dialog is open: <title> – <text> [<buttons>]` plus a note that the command is still pending and finishes once the dialog is answered in the IDE. Nothing is clicked. `get_codesys_status` shows a `Dialog:` line. The Win32 calls (`EnumWindows`, `IsWindowEnabled`, `GetWindow(GW_OWNER)`, child texts) run in a C# helper that PowerShell compiles once per session (`DialogProbe-1.dll` in the session directory). Verified live on SP20 P5 with a MessageBox owned by the main window and the real application-rename prompt (both reported within ~15 s with title, text and buttons; `Dialog: none` after they were closed); the download error box seen in 0.8.0 has the same structure (#32770, owned, Static text, Yes/No).
- **`set_start_visualization`** sets the start visualization of WebVisu and / or TargetVisu (`targets`, default both; `dryRun`). There is no scripting API for it: `ViewSettings.StartVisu` is written through the CODESYS object manager (`GetObjectToModify` / `SetObject`, found by reflection on SP20 P5; a native replace import worked for WebVisu but was skipped for TargetVisu). Unknown visualizations and ones with an interface are refused (CODESYS would report "the configured start visualization ... is not instantiated"). **`create_visualization`** now handles the start visualization CODESYS assigns by itself: the first visualization of an application becomes the start visualization even with an interface (a compile error); in that case it is cleared (an empty start visualization only gives warning C373) and the reply says so, otherwise the reply reports it. **`list_visualizations`** marks the start visualization and warns about a missing one, an unknown one or one with an interface. Verified live on SP20 P5: interface visualization created first → cleared, refused as start; plain one set for both clients, persists after close / reopen, compile 0 errors; a plain first visualization is reported as set by CODESYS.
- **`create_project` builds a project without a template (`device`).** `device: {type, id, version?, name?}` (the values of `list_device_repository`; no version = newest installed) creates an empty project (`projects.create`), adds the root device with `project.add(name, type, id, version)` (CODESYS adds `Plc Logic / Application / Library Manager`), then by default the `Standard, * (System)` library placeholder (`standardLibrary`; the device-created application has none, unlike the Standard template), a Task Configuration with a cyclic `MainTask` (`mainTask`, `cycleMs` default 20, written as `t#20ms`) and an ST `PLC_PRG` assigned to it (`plcPrg`). The reply lists device, version, task and libraries. An existing target file is refused, an open project with unsaved changes is not closed, and on failure the half-made project is closed, the `.project` and the side files written during the call (`*.opt`, `*_project.precompilecache`) are removed and the reply names the failed step (`create_project failed at step 'add device': ...`). The application keeps the name `Application`: renaming an application always raises a modal "no online change on this application will be possible any more" confirmation on SP20 P5 (`ScriptObject.rename` and `ObjectManager.RenameObject` alike; `system.prompt_answers` cannot catch it, the prompt has no message key). Verified live on SP20 P5: defaults (Control Win V3 x64, newest 3.5.20.50, MainTask t#20ms, PLC_PRG, Standard) and custom name / version / 10 ms / no Standard both compile with 0 errors; a wrong version fails at 'add device' and leaves no files; an unknown id fails at 'resolve device version'.

### Fixed

- **Input actions on the last element of a visualization did nothing at runtime.** `add_input_action` of the visualization scripting API stores the action (it is in the project and in `get_visualization`), but does not refresh the generated input code of the visualization; that happens only with the next modification of the visualization. An action added last therefore stayed dead in WebVisu: typically the navigation button at the end of a screen ("Details >" did not change the visualization; the 0.8.0 test saw the same). It was not specific to `OnMouseClick` or to `ChangeShownVisualization`: `ExecuteST` on click and a change on `OnMouseDown` failed the same way on the last element, and the same actions worked on every element followed by another one; the native export of a working and a dead button is identical. `vu_add_action` now writes a property back with its own value (`Position.X`) after every `add_input_action`, which commits the action. Projects made with 0.7.0 - 0.8.0: any later `add_visu_elements` / `update_visu_elements` change on the same visualization revives the action. Verified live on SP20 P5 against CODESYS Control Win V3 x64 with WebVisu in a browser (see below).

### Verified end to end

A demo project was built with MCP tools only, without a template: `create_project` with `device` -> enumeration, structure, text list, GVL, function block, `PLC_PRG` (two continuously changing signals) -> three visualizations (a row with an interface used in two frames, a main screen with a power switch and a navigation button, a details screen with `fontSize` 36 and a back button) -> `set_start_visualization` -> compile 0 errors -> simulation: download, RUN, `monitor_variables` -> download to a local CODESYS Control Win V3 x64 (with user management; the "Device User Logon" dialog was reported by the dialog detection) -> WebVisu in a browser: start screen, frames, text list texts, colors, font size, power switch (read back with `read_variable`) and navigation in both directions.

The login with `CODESYS_DEVICE_USER` / `CODESYS_DEVICE_PASSWORD` (0.7.1, until now only verified with dummy values) was verified against this runtime with user management: with both variables in the server environment `connect_to_device` and `download_to_device` log in without the "Device User Logon" dialog. The variables must reach the server process: an MCP client that starts the server with a reduced environment (the default of the SDK stdio transport) has to pass them explicitly.

### Known limitations

- **Tools do not switch away from another open project.** `ensure_project_open` calls `projects.open()` while a different project is primary, which fails on SP20 P5 with "A primary project is already open" (after three attempts). `create_project` closes the open project itself; every other tool needs the other project closed first (in the IDE, or by restarting CODESYS).

## 0.8.0 — 2026-11-16

### Changed (breaking)

- **`add_device`: `deviceId` is a required string and `version` is required.** `deviceId` was an optional number; device ids are strings such as `"0000 0002"` (`DeviceID.id` in the device repository), and `add(name, type, id, version)` needs both id and version. Callers passing a number get a schema error. A numeric id never worked (see Fixed).

### Added

- **`download_to_device` restores the application state (`restoreState`, default `true`).** A full download leaves the application in STOP. The tool now reads the state before the download (when not logged in, with an extra `OnlineChangeOption.Keep` login, which downloads nothing) and, if the application was running and is not running afterwards, starts it again with `with_executor(online_app.start)`. The reply reports `Application state: <before> -> <after>` and whether it restarted; `restoreState=false` keeps the old behaviour and reports the final state. Verified live on SP20 P5 (McpDemo, simulation): run → full → run (restarted); `restoreState=false` run → stop; stop → full → stop (no start); run → online change → run (no restart needed); logged out with a running application → Keep login reads `run` → `auto` → run.

### Fixed

- **`download_to_device` used the `OnlineChangeOption` values the wrong way round.** Per the SP20 P5 stub (`ScriptOnline.pyi`), `Never` = no online change, a full download is forced; `Try` = online change if possible, else full download; `Force` = online change only, terminate with no change if not possible. The script used `Force` for `mode='full'` and `Never` for `mode='online_change'`, so `full` did an online change and `online_change` did a full download. Now `full` → `Never`, `online_change` → `Force`, `auto` → `Try` (if the `Try` login itself raises, one retry with `Never`). The reply names the option used. A refused forced online change reports "Online change not possible ... Nothing was changed on the PLC" instead of a bare "Login failed...", and no longer gets the misleading credential hint. Verified live on SP20 P5 (McpDemo, simulation): `full` leaves the application in STOP; `online_change` and `auto` keep it running and the changed constant is read back from the PLC; after `compile_project` (which cleans the application) `online_change` is refused with the application still running, and `auto` falls back to a full download.
- **`list_project_libraries` returned no libraries.** It found a Library Manager but enumerated its child objects, and library references are not children: they are in the `references` property of the Library Manager object. It also took only the first Library Manager, while a project has one per application (`Device/Plc Logic/Application/Library Manager` in a CODESYS Control Win V3 x64 project) plus one at the project root. The script now lists the `references` of every object with `is_libman`, grouped by owner, with namespace, placeholder name, effective resolution (title, version, company) and the redirected / optional flags. Formatting moved to `src/libraries.ts` (unit-tested). Verified live on SP20 P5 (McpDemo: 18 references in the application, 13 at project level).
- **`add_device` never worked on SP20 P5 and took the device id as a number.** Device objects have no `add_device()` method (the script refused every parent with "does not expose add_device"); the API is `add(name, type: int, id: str, version: str)` (SP20 P5 stub `ScriptDeviceObject.pyi`), and the id is a string such as `"0000 0002"` (`DeviceID.id` in the device repository). `int()` could not even parse such ids. `deviceId` is now a required string and `version` is required (`add` needs both); the script calls `add`, refuses a duplicate child name before touching the project, and verifies the new child. The number-typed `deviceId` is a breaking schema change, but no numeric id could ever work. No other caller in the repository passed `deviceId`. Verified live on SP20 P5 (McpDemo, logged out): Ethernet (type 110, `"0000 0002"`, 4.2.0.0) added and deleted, numeric id rejected by the schema, unknown id reported by CODESYS ("No device description was found ... Device ID='0000 9999'"), duplicate name refused.
- **Compile messages had no location.** `_message_store` read `object_name` / `line_number` / `source`, which `ScriptMessage` does not have, and `position`, an opaque number, so no message showed where it came from. It now reads `ScriptMessage.object` (full path such as `Device/Plc Logic/Application/PLC_PRG`) and parses `position_text`: `"Line 9, Column 1 (Impl)"` in a POU body, only `"Line 8"` in a GVL / DUT declaration. The column is the `position_text` column plus `position_offset` (verified: `1.0 / 0` at column 31 is reported as column 1, offset 30). Messages carry `object`, `line`, `column`, `section` and the raw `position`; the reply shows `[Device/Plc Logic/Application/PLC_PRG:9:31 (Impl)]`. Because the Build and Precompile categories report the same semantic error twice, messages with an identical full position (severity, code, text, object, line, column, section) are now counted once; messages without a position are still never merged. Verified live on SP20 P5 (McpDemo): errors in a program and a function block body, unknown types in a GVL and a DUT declaration, a C195 warning, a C8 syntax error from the precompiler; 5 reported errors became the 3 real ones.
- **`compile_project` made the next online change impossible.** It called `clean()` and `clean_all()` on the application before every build. That deletes the compile information of the last download, so after a `compile_project` a forced online change was refused and `Try` silently did a full download (verified SP20 P5). The calls came in with 8d0ff47 against builds that reported 0 errors while the IDE showed errors; the real cause of that was the unread Build category, fixed in 0.7.0. Clearing the message store before the build already gives fresh messages, so the clean calls are gone (no parameter). Verified live on SP20 P5 (McpDemo, simulation): `compile_project` → change a constant → `compile_project` → `download_to_device mode=online_change` → application still running, new value (4000, was 5000) read back; compile results stay exact (warning still reported on an unchanged second build, semantic error → fix → 0 errors, C8 syntax error → fix → 0 errors). Internal compiler errors without a message number no longer show the code `CNone`.
- **`list_device_repository` returned no devices on SP20 P5.** It probed many attribute names (`name`, `display_name`, `Id`, ...) on each entry and on a descriptor lookup that does not exist, so every name and vendor was null, every filter matched nothing, and the reply was an empty list with a diagnostic. Each entry is a `ScriptDeviceDescription` (SP20 P5 stub): `device_id` holds `type` (int), `id` (string, e.g. `"0000 0004"`) and `version`, `device_info` holds `name`, `vendor`, `description`, `categories`, `order_number`. The script now reads exactly these (the speculative probes are gone), so `device_type` / `device_id` / `version` are the `add_device` arguments; `device_id` is a string in the result type. Verified live on SP20 P5: `vendor="CODESYS", nameContains="Control Win V3 x64"` returns type 4096, `"0000 0004"`, 3.5.16.10 … 3.5.20.50, and `device_repository.get_device()` resolves that identification to "CODESYS Control Win V3 x64" (a project in simulation mode reports "Simulation Device x64", 4097 / `"0000 000a"`, instead); an Ethernet adapter taken from the result (110, `"0000 0002"`, 4.2.0.0) was added with `add_device` and read back with the same identification.

### Known limitations

- **A modal IDE dialog blocks persistent mode.** Seen intermittently on SP20 P5 in simulation, independent of `compile_project`: a full download raised "Error while downloading item 'Device.Application': Object reference not set to an instance of an object. Do you want to continue with the remaining items?". Until someone answers, the watcher is blocked and tool calls time out; after "No" the download fails with "Login failed...". A CODESYS restart cleared it.

## 0.7.1 — 2026-11-16

### Added

- **PLC login credentials from the environment** (`CODESYS_DEVICE_USER`, `CODESYS_DEVICE_PASSWORD`). The online helper `ensure_online_connection` now calls `apply_device_credentials()`, which reads both variables from the CODESYS process environment (inherited from the server) and calls `scriptengine.online.set_default_credentials` before every online operation, so the password never lands in a script file and headless mode (a new process per call) can log in. An explicit `set_credentials` call wins for the rest of that CODESYS process (marked by the user name in AppDomain data). `get_codesys_status` shows the configuration without the password; failed online results that look like an authentication error get a hint naming the credential source. Adopted persistent sessions keep the environment they were launched with. Verified headless on SP20 P5 with dummy values (env inheritance, `set_default_credentials`, explicit override); a login against a runtime with user management is not yet verified.
- **CODESYS installation and profile auto-detection** (`src/codesys-detect.ts`). `--codesys-path` and `--codesys-profile` are now optional: a missing path is resolved to the installation that owns the requested profile, else the newest one; a missing profile to the newest `*.profile.xml` of the chosen installation. Explicit values are never replaced, only checked, with stderr warnings (missing exe, profile not in the installation). Startup fails with a clear message only when neither can be determined. The old hardcoded defaults (`C:\Program Files\CODESYS 3.5.21.0\...`, `CODESYS V3.5 SP21`) are gone; `$CODESYS_PATH` / `$CODESYS_PROFILE` still apply.
- **`--detect` finds installations on any drive.** It read only `C:\Program Files` and `C:\Program Files (x86)`, so installs on other drives were reported as "Found 0". It now reads the uninstall registry (64- and 32-bit views) and scans `X:\`, `X:\Program Files`, `X:\Program Files (x86)` on every drive, lists the profiles of each installation and prints ready-to-paste MCP args. Output goes to stdout. Verified on a machine with SP20 P5 and SP16 P1 on drive D:, and a headless `--noUI --profile=` run with the auto-selected profile.

### Fixed

- **`create_visualization` can create a visualization in a folder.** A folder object has no `create_visualobject`, so a parent path such as `Application/Visus` was refused ("cannot hold visualizations"). The visualization is now created in the owning application and moved into the folder with `move(folder, -1)` (unsorted parents need index -1). A folder outside an application and any other parent (e.g. a POU) still fail with the same clear error. Every step after the creation (create, move, interface write) runs in one guarded block: on failure the half-made object is looked up again by name (the reference can be stale after the move or the replace import) and removed, and the project is saved only after a fully successful creation. Verified live on SP20 P5.
- **A broken interface declaration was created and saved.** CODESYS accepts an invalid interface on native import and reports it only at compile time, so e.g. `VAR_IN_OUT x : ; END_VAR` produced a saved visualization with a broken interface. New `src/visu-interface.ts` (`validateInterfaceDeclaration`) runs in `create_visualization` and `set_visualization_interface` before the script, and rejects obvious mistakes with "Invalid interface (nothing changed)": missing or incomplete type (`ARRAY[..] OF`, `POINTER TO`, `REFERENCE TO` without a type), missing `;`, empty initial value, unpaired or nested VAR / END_VAR blocks, and block kinds other than `VAR`, `VAR_INPUT`, `VAR_OUTPUT`, `VAR_IN_OUT` (optional `CONSTANT`, `RETAIN`, `PERSISTENT`). Comments, nested comments, `{attribute ...}` pragmas and string literals are ignored; an empty interface is valid. The check is deliberately lenient: the CODESYS compiler does the full check. Verified live on SP20 P5.
- **Ambiguous parent path reported as "Parent not found".** When the parent path of `create_visualization` matched several objects, the reply was "Parent not found". It is now `Ambiguous parent '<path>': <full path 1>, <full path 2>`, from a new `find_object_candidates` helper in `find_object_by_path.py`. `find_object_by_path_robust` is unchanged (still returns `None` on ambiguity) because every CRUD script relies on it.
- **`list_visualizations` missed single-line interfaces.** `hasInterface` looked for a line with `:` that does not start with `VAR`, so `VAR_IN_OUT x : INT; END_VAR` on one line was reported as no interface, and a `:` inside a comment or pragma counted as a declaration. Comments and pragmas are now stripped and the VAR / END_VAR keywords removed before the check.

## 0.7.0 — 2026-11-12

First release of `codesys-mcp` (target: CODESYS V3.5 SP20 Patch 5). Fixes unreadable compile results and corrupted non-ASCII tool parameters (found while running a smoke test against an SP20 P5 project with Hungarian comments), adds text list and visualization tools, and makes the launcher safer.

### Changed (behaviour)

- **`--fallback-headless` is now opt-in (default `false`) and actually honoured.** Previously it defaulted to `true` and both branches kept the headless executor, so in persistent mode tool calls silently ran as `--noUI` processes before `launch_codesys`, after a failed launch and after `shutdown_codesys`. Without the flag those calls now fail with an error that names the cause and the recovery (`launch_codesys`), and `get_codesys_status` reports `Mode: unavailable`. Pass `--fallback-headless` for the old behaviour. `--mode headless` is unchanged.
- **`eval_python` is registered only with `--enable-eval`.** It runs arbitrary IronPython inside the IDE; it should not be part of the default tool surface of a working session.
- **Launcher verifies the CODESYS image name, not just PID liveness.** `process.kill(pid, 0)` accepted a reused PID owned by an unrelated program; the stale session was adopted, every call timed out, and `shutdown_codesys` could have killed the foreign process. Adoption, `isRunning`, the health monitor and the force-kill path compare the `tasklist` image name with the configured exe.

### Added

- **`--lazy-launch`.** Persistent mode starts CODESYS on the first tool call that needs it instead of at MCP start (implies `--no-auto-launch`). Status / launch / shutdown tools do not trigger it; `shutdown_codesys` re-arms it, `launch_codesys` disarms it.

### Added

- **Text list tools: `list_textlists`, `get_textlist`, `set_textlist`.** Wrap the `ScriptTextListObject` API (SP11+; stub `ScriptLib/Stubs/scriptengine/ScriptTextListObject.pyi`). Rows travel to IronPython as base64(utf-8 JSON) so quotes, newlines and accented texts need no escaping. `set_textlist` supports `merge` / `replace`, `overwriteTexts`, `languages`, `languageTemplate`, `fillMissingTranslations` and `dryRun`, and reports added / updated / removed rows and conflicts. Each text list holds a hidden row `0000-0000-{CE5E8B3F-88CF-49EA-8416-86A9AB62654B}-Version` (SP20 P5); it is filtered out and protected, otherwise `replace` would delete it. `row.languagetext(i)` was verified to follow the list's `getlanguage(i)` order. The global text list is refused for writes. Verified live on CODESYS V3.5 SP20 Patch 5 (persistent mode): create, translations, conflict, overwrite, replace with row and language removal, `delete_object`.

- **Visualization tools: `list_visualizations`, `get_visualization`, `create_visualization`, `set_visualization_interface`, `add_visu_elements`, `update_visu_elements`, `delete_visu_elements`, `list_visu_element_types`.** Built on the undocumented scripting API of `ScriptDriverVisualization.plugin` 4.7.0.0 (no stub file on SP20 P5; surface found by reflection): `create_visualobject`, `visual_element_list.add_element(VisualElementType)` / `add_element_copy` / `remove`, `get_property` / `set_property` with English editor display paths, `input_action_factory` + `add_input_action`, `create_frame_reference` + `set_frame_references`. The interface declaration is not exposed and is changed through `export_native` / `import_native` (the `TextBlobForSerialisation` field, replace handler; object GUID and elements are kept). Findings: element `id` is reused after deletes, so the tools use `ReadOnlyElement.Identification` as `uid`; `create_frame_reference` accepts names that do not exist, so references are checked first; frame parameters appear only when the interface existed and compiled when the reference was set, and an interface change is picked up by setting the references to an empty list and back (values kept); `add_element_copy` copies the element name (duplicate-name compile error), so copies are renamed; text field, check box and combo box (array) have no `VisualElementType` value and come from a bundled template export (expression properties and `Data array` of the copy are cleared); a non-recursive native export + replace import of an object with children drops the children (seen on the Visualization Manager), so exports are always recursive and VM / style are refused. Every write has `dryRun`, a native backup next to the project and an automatic rollback from it. Catalog of types and property paths in `src/visu-catalog.json` (generator `dev/visu-catalog-gen.py`). Verified live on SP20 P5 with a CODESYS Control Win V3 x64 test project through MCP calls (row frame with `stItem := GVL.astRows[n]`, text list names, `%t[...]`, Invisible, Tap, check box, combo box, change shown visualization, move / rebind / delete, losslessness of a hand-made combo box) and in the WebVisu of the local Control Win runtime; see `dev/SMOKE_TEST.md`.
- **`disconnect_from_device` reported success but stayed logged in.** `create_online_application` ran without an executor frame, raised `Stack empty`, and that was taken for 'not connected'. Now uses `with_executor` and verifies the logout.

### Fixed

- **`compile_project` / `get_compile_messages` never read the Build category.** `system.get_message_categories()` defaults to `bActive=True` and only lists categories that already received a message in this session. Enumerated before the first build it returned only "Script Messages", so the hardcoded Build / Precompile / Additional-code-checks GUIDs (used only when the list was empty) were skipped. The "global" `get_message_objects()` call also reads only the Script Messages category (SP20 stub: `category=None` defaults to ScriptMessage). Every build therefore looked clean, and `get_compile_messages` replied "message API may not be available". Fix: new `_message_store` helper always unions the active categories with the known compile GUIDs, and `compile_project` re-enumerates after the build. Both scripts emit a `COMPILE_META` block with `build_category_read`. Syntax errors (e.g. `C8: Unexpected End-of-file found: 'ELSIF', 'ELSE' or 'END_IF' expected`) are not reported by `build()` at all; the background precompiler posts them to the Precompile category asynchronously, after `build()` returns. The precompiler only runs while the IDE is idle, i.e. after the script has returned; `system.delay()` inside the script was tried and does not let it run. `compile_project` therefore re-reads the store from the server side via separate `get_compile_messages` IPC calls (1 s apart, max 8) until two consecutive reads agree, and flags `settled=false` otherwise. The Precompile category is no longer cleared before the build: it is live state owned by the precompiler, and clearing it erased the current syntax errors until the object was edited again (the build itself then reported "The application is up to date ... 0 errors"). Note that CODESYS does not compile POUs that nothing references. Messages are no longer de-duplicated (identical texts from different objects were collapsed, e.g. 101 warnings reported as 84), and a CODESYS "More than 100 warnings" cut-off is flagged in the reply. The server reports "N error(s), M warning(s)" and marks the result as NOT reliable (isError) when the Build category could not be read, instead of returning a misleading clean result.
- **Non-ASCII parameters were turned into mojibake in persistent mode.** Node writes the script as utf-8, but the watcher read it with text-mode `open()`, which maps every byte to a char under IronPython 2.7. Every string literal (POU code in `set_pou_code`, archive comment, etc.) reached CODESYS garbled, e.g. "előtti" became "elÅ\x91tti". The watcher (0.3.1) now reads bytes and decodes utf-8, normalises captured stdout chunks to real text, and writes results with `ensure_ascii=False`. Because the file is no longer read in text mode, CRLF is normalised to LF on both sides (`ipc.ts` before writing, watcher after decoding); without that, `exec()` fails with `SyntaxError: unexpected token '\r'`. **Requires a CODESYS restart:** an adopted session keeps running the old watcher.
- **Headless mode truncated chars above U+00FF.** The temp script was written as `latin1` (ő → `Q`, ű → `q`). It is now written as utf-8 with a `coding: utf-8` header. Not live-verified.

## 0.6.3 — 2026-05-20

Bug-fix release. Unblocks every online tool against a real PLC. Three independent bugs in the V3-scripting-driven online path were combining to make `connect_to_device`, `download_to_device`, `start_stop_application`, `get_application_state`, `read_variable`, `write_variable`, and `monitor_variables` fail when invoked through MCP (IPC-driven scripting) against actual hardware. Verified end-to-end on V3 SP16 P5 against an ifm AE3100 IIoT Controller.

### Fixed

- **`scriptengine.online.create_online_application` raised `Stack empty` from IPC scripts.** The CODESYS scripting wrapper maintains a private `_executionStack` populated by the script executor's `Executing` event. The IDE menu fires that event when the user clicks Login; IPC-driven scripts (i.e. every MCP tool call) bypass it, so the stack stays empty and `create_online_application` raises `InvalidOperationException: Stack empty.` Fix: `ensure_online_connection.py` now reflects into the private `_executor: IScriptExecutor` field on `scriptengine.online` and calls its public `ExecuteSource(source)` method. ExecuteSource fires `Executing` / `Executed` properly, so the inner source sees a populated stack and `create_online_application` succeeds. Wrapper exposed as `with_executor(fn, *args)` for every online tool to wrap each `scriptengine.online` / `OnlineApplication` call. Degrades to a direct call (with an actionable error pointing at the manual `Online → Login` workaround) on SPs where the private `_executor` field is renamed.

- **`oa.login` was being called with a non-existent enum value and the wrong arity.** `script_engine.OnlineChangeOption.TryOnlineChange` does not exist on V3 SP14+ — the actual enum values are `Force`, `Keep`, `Never`, `Try`. The legacy code's `AttributeError` then fell through to a no-arg `online_app.login()`, which raises `login() takes exactly 2 arguments (0 given)` because the V3 signature is `login(OnlineChangeOption, bDeleteForeignApps)`. Both fixed across `connect_to_device.py` and `download_to_device.py`: `online_app.login(scriptengine.OnlineChangeOption.Try, False)` for the default online-change path, `.Force` for explicit full downloads, `.Never` when `mode='online_change'`.

- **`set_gateway_and_address(gw, ip)` with a raw IP stores the IP-encoded form but V3 login routes by node form.** The IP `'192.0.2.247'` is stored as `'0192.0000.0002.0247'` (block-driver encoded decimal). V3 login then raises `Network error: No route to host` because the Network/Block-Driver layer routes by the node address assigned by the gateway scan (e.g. `'0301.10F7'`) — not by the IP-encoded form. Fix: new `resolve_device_address` helper in `ensure_online_connection.py`. `connect_to_device.py` calls it immediately after `set_gateway_and_address(gw, IP)` — it runs `gateway.perform_network_scan()`, finds the device (matches by `device_name` against the project device's identification when there's more than one scan result), and re-sets the device address to `node.address`. Generic V3 logic, not vendor-specific.

- **`write_variable` was calling `online_app.write_value(path, value)`, which doesn't exist on V3 SP14+ `IScriptOnlineApplication`.** The actual V3 write API is two-step: `set_prepared_value(path, value_str)` stages a value and `force_prepared_values()` commits it. Rewritten to use the staged + force pattern. The variable is FORCED at the new value until explicitly unforced (call from `eval_python` or restart the runtime) — documented in the tool description so callers know what to expect. A `write_value` / `write` fallback path is preserved for theoretical older SPs that expose the direct API.

### Internal

- `ensure_online_connection.py` rewritten as a three-function shared helper (`ensure_online_connection`, `with_executor`, `resolve_device_address`). Every online tool registered with `['ensure_project_open', 'ensure_online_connection']` helpers now picks up all three workarounds via the existing concat-helpers mechanism — no `server.ts` registration change required.
- `download_to_device.py` rewritten. The previous code called `online_app.download()`, which doesn't exist on V3 SP14+ — download happens inline with login under the `OnlineChangeOption` argument. The script now performs `login(.Force, False)` for full / `login(.Try, False)` for auto / `login(.Never, False)` for online-change-only, and optionally invokes `create_boot_application` afterwards so the change survives power-cycle.
- `start_stop_application.py`, `read_variable.py`, `write_variable.py`, `get_application_state.py`, `monitor_variables.py` all updated to route their `OnlineApplication` method calls through `with_executor`.
- `monitor_variables` now pays a small per-sample `ExecuteSource` overhead. At the 10ms-floor sample interval the wall-clock cadence may slip a few ms; for typical >100ms intervals it's invisible.

### Known not-fixed in this release

- **Simulation-mode `Stack empty` is hit-or-miss.** The `ExecuteSource` workaround is verified to fix real-PLC login. Simulation mode engaged via `system.commands.Item('Simulation').execute('true')` can still leave the project in a state where `create_online_application` fails even inside the ExecuteSource frame — the simulator path appears to have a second, similar dependency. Workaround unchanged: click `Online → Login` once in the IDE per session, or test against a real PLC / CODESYS Control Win softPLC.
- The reflection target (`scriptengine.online._executor`) is a private field; verified working on SP16 P5. Future SPs may rename or restructure it; `with_executor` is designed to degrade gracefully (falls back to direct call with an actionable error), but the substrate is V3-fragile by design.

## 0.6.2 — 2026-05-09

Bug-fix release after a multi-agent + live-test deep audit of v0.6.1.

### Fixed

- **`inspect_device_node`, `create_project_archive`, and the `pou-code` resource were broken.** All three scripts referenced `PROJECT_FILE_PATH` but only worked because their helper chain previously included `ensure_project_open.py` (which declares the placeholder). When they switched to `require_project_open` for read-only safety, the placeholder declaration disappeared with no replacement, producing `NameError: name 'PROJECT_FILE_PATH' is not defined` on every call. Caught by live test, not by the static `dev/check-scripts.ps1` checker. Fixed by mirroring `ensure_project_open`'s convention - `require_project_open.py` now also declares the placeholder at module scope.
- **`list_device_repository` returned 2045 entries with all descriptor fields null.** SP21's `ScriptDeviceRepository` is not iterable directly; the listing comes from `repo.get_all_devices()` (now probed first), which returns lightweight `DeviceID` handles - not full descriptors. Each entry now also enriches via `repo.get_device_description(deviceID)` to pull `name`, `vendor`, `category`, `description`. (Note: enrichment may still return null for some entries on SP21 - the descriptor object's exact attribute names continue to vary; the structural call is reliable.)
- **`dist/mutation-tracker.*` orphan build artefacts** (.js, .d.ts, .js.map, .d.ts.map) were left behind by 0.6.1's `tsc + cpSync` build because there was no `dist` clean step. Would have been published to npm. Build script now runs `npm run clean` first; new `clean` script wipes `dist/` before `tsc` regenerates it.
- **Test asserted cache behaviour against a removed cache.** `tests/unit/script-manager.test.ts` had a `'cache hit - second load returns same content'` test that passed by accident after the cache was deleted in 0.6.1 (Vitest's `toBe` on identical short strings can pass via Node's string interning). Renamed to `'two reads of the same template return identical content'` and switched to `toEqual` so the assertion describes the actual contract.
- **`ARCHITECTURE.md:168` claimed "reads `.py` files from disk with caching".** Stale after 0.6.1's cache removal. Fixed.

### Known issues NOT fixed in this release (documented for awareness)

- **Project-lock contention** when CODESYS isn't running persistently. Each tool call spawns a `--noUI` headless instance; concurrent tool calls and prior orphans contend for the project file lock and produce `StandardError: The selected project is currently in use` (MEMORY.md pitfall #5). Workarounds: keep persistent mode running, or pass `--kill-existing-codesys` to wipe orphans on launch.
- **`formatToolResponse(result, '')` silent-success on `parseResultJson` failure** in ~7 tools (`search_code`, `read_variable`, `monitor_variables`, `list_device_repository`, `inspect_device_node`, `add_device`, `set_device_parameter`). When the script ran (`SCRIPT_SUCCESS` in stdout) but the RESULT_JSON marker block was malformed, the caller sees an empty success response instead of an error. The diagnostic in `parsed.error` is dropped. Tracked.
- **`list_device_repository` field enrichment is partial.** Structural call works; some descriptors on SP21 don't expose name/vendor under the probed attribute names. Need a sample inspection of a real `DeviceDescription` object on the live runtime to map field names. Tracked.
- **Capability gaps** flagged by the audit (no priority order): `force_variable` / `release_force` (bench commissioning), `write_variables_batch` (recipe atomic write), array-slice `read_variable`, `set_active_application` (multi-app projects), `generate_boot_application` (already on roadmap), `configure_task` (already on roadmap), value-change-event subscription, debugger primitives.

## 0.6.1 — 2026-05-08

Simplification pass after a multi-agent over-engineering audit. ~270 lines removed. No public-API changes — all 39 tests pass.

### Cuts

- **Removed `MutationTracker`** (src/mutation-tracker.ts deleted, ~90 lines across server.ts). The per-project compile/mutation timestamping was lossy bandaid masquerading as substrate: it tracked only TS-side tool calls, missed IDE edits and watcher restarts, and the value it produced was a single warning string ("WARN: Project was modified Xs ago") that a static note in `get_compile_messages`'s description delivers identically. Tools that previously routed through `formatMutatorResponse` now go through `formatToolResponse` directly.
- **Removed the script-template cache** (src/script-manager.ts, ~30 lines). The Map of file contents solved an imaginary perf problem (~1ms savings per call vs. 100ms+ CODESYS calls); its only user-visible artifact was the `CODESYS_MCP_NO_CACHE` env var that existed because the cache broke template iteration during dev. `loadTemplate()` now reads from disk every call.
- **Deleted dead `PouTypeEnum` and `ImplementationLanguageEnum`** at server.ts:20-26 — declared but never referenced (`create_pou` redeclares inline).
- **Deduplicated `_json_default`** in `compile_project.py` and `get_compile_messages.py` — `_text_utils.py` already provides it via the helper-prepend chain.
- **Stripped narrative `DEBUG:` prints** from `find_object_by_path.py` (the most-called helper in the codebase, was emitting 5-10 lines per CRUD tool invocation) and `ensure_project_open.py` (~18 flow-trace prints + commented-out dead code blocks). All `WARN:` and `ERROR:` diagnostic prints retained.
- **Trimmed verbose tool descriptions** for `add_device`, `set_device_parameter`, `find_references`, `rename_symbol`, `monitor_variables`, `list_device_repository`, `inspect_device_node`, `map_io_channel`, `search_code`. Each was 300-700 chars and loaded into every model turn; trimmed to ~150 chars (~3-4K tokens off the tool-list payload). Detail moved to parameter `.describe()` strings.

### Not done (deliberately deferred)

- **Tool-registration `simpleTool()` helper** that would collapse ~12 mutator registrations into a 6-line declaration. ~600-line cut estimated, but introduces a generalised abstraction and the bespoke shape of `compile_project` / `read_variable` / `monitor_variables` / `search_code` / `rename_symbol` would need to remain custom anyway. Held for a future pass once the helper's shape is clearer.
- **Stripping per-script `try/except SCRIPT_ERROR; sys.exit(1)`** boilerplate. The watcher catches uncaught exceptions, but `SCRIPT_SUCCESS` is load-bearing (server.ts checks `result.output.includes('SCRIPT_SUCCESS')`); reworking is invasive enough to merit its own release.
- **Multi-version API probes** in `add_device`, `set_device_parameter`, `list_device_repository`, `create_project_archive`. Auditor flagged some as speculative; not pruned without grounding in actual user reports of CODESYS version divergence.
- **`ExecutorProxy.swapVersion`** monotonic-counter logic. Small win (~25 lines) and the race it guards is hard to test for; left in place.

## 0.6.0 — 2026-05-08

Substrate + capability release. Closes the five remaining still-open bugs from 0.5.x and ships ten new tools (search_code, find_references, rename_symbol, monitor_variables, create_project_archive, inspect_device_node, add_device, set_device_parameter, list_device_repository, map_io_channel).

### Substrate primitives (foundational, used by multiple tools)

- **`ExecutorProxy` (src/executor-proxy.ts)** — stable proxy reference replacing the `let executor` rebind. `executeScript` awaits a readiness promise then delegates; `swap()` and `swapNow()` mutate the inner without breaking captured closures. Closes B3 (background-launcher 30s race) and gives long-lived tools (monitor_variables) a clean substrate.
- **`require_project_open` helper (src/scripts/require_project_open.py)** — read-only sibling of `ensure_project_open`. Raises if the requested project isn't currently primary; never opens or switches. Used by resource handlers (B1 fix) and read-only tools (create_project_archive, inspect_device_node).
- **`### RESULT_JSON ###` marker protocol (src/scripts/_text_utils.py emit_result + src/result-parser.ts)** — standardised structured-result channel for scripts. Pairs with `parseResultJson<T>()` on the Node side. Closes B4 (read_variable multi-line truncation) and underpins every new structured-output tool.
- **`MutationTracker` (src/mutation-tracker.ts)** — per-project compile/mutation timestamps in TS memory. Mutators call `markMutated`; `compile_project` calls `markCompiled`; `get_compile_messages` prepends a "stale, run compile_project" warning when mutations followed the last compile. Closes B2.
- **`atomic_write` via .NET `File.Replace` (src/scripts/watcher.py)** — atomic NTFS rename replacing the os.remove+os.rename pair, with a retry-loop fallback for AV-locked files. Closes B5.

### New tools (capability adds)

- **`search_code`** — regex (or literal substring) search across every POU/Method/Property/DUT/GVL declaration and implementation body. Returns `{path, section, line, col, text}` hit list via RESULT_JSON. Reports skipped graphical bodies so callers know coverage.
- **`find_references`** — TS-only wrapper around `search_code` with a word-boundary regex (`\bsymbol\b`). Single source of truth for traversal — does not duplicate the script.
- **`rename_symbol`** — best-effort textual rename across all POU bodies. Two-phase write: phase 1 plans every change, phase 2 applies all-or-rollback. dryRun=true by default. Refuses IEC keywords as the new name. Project save() runs only when every section rewrites cleanly; partial failures DON'T save (caller reopens to discard in-memory state).
- **`monitor_variables`** — sample one or more PLC variables at a fixed interval over a bounded duration. Returns the timeseries via RESULT_JSON. Duration capped at 60s, interval floor 10ms. Anti-drift sample loop (`next_t = start_t + n*interval`).
- **`create_project_archive`** — wraps `primary.save_archive(path, comment, content)` with multi-version probing. Saves the project before archiving so unsaved edits are captured. Read-only with respect to project state (uses require_project_open). Includes/excludes libraries via `includeLibraries` / `includeCompiledLibraries` flags.
- **`add_device` (EXPERIMENTAL)** — wrap `parent.add_device(name, type, id, version)` with multi-version signature probing and post-hoc child enumeration for SP16's None-return path. Marked EXPERIMENTAL — `deviceType` / `deviceId` are unvalidated and wrong ids produce wrong-but-valid project nodes. Recommended workflow: add one device manually in IDE, run `inspect_device_node` to capture ids, then automate.
- **`set_device_parameter` (EXPERIMENTAL)** — wrap `device.parameter[id].value =` with fallbacks to `set_parameter_value` / `parameters[id]`. Marked EXPERIMENTAL — many fieldbus parameters are GUI-only. Pair with `inspect_device_node` to discover writable parameters.
- **`inspect_device_node`** — read-only introspection of a device node: descriptor metadata (device_id, type, version, vendor when exposed), parameter list with current values + types, and child sub-devices. Substrate for the device-tree mutation tools.
- **`list_device_repository`** — read-only enumeration of every device descriptor installed in the local CODESYS Device Repository. Probes `script_engine.device_repository` / `device_descriptions` / `devicerepository` and surfaces `{name, vendor, device_type, device_id, version, description, category}` per entry, with optional case-insensitive `vendor` and `nameContains` substring filters and a `maxResults` cap. Closes the validation gap for `add_device` (callers can now look up canonical ids instead of guessing).
- **`map_io_channel`** — bind (or clear) a fieldbus I/O channel to a global variable symbol. Resolves the channel by slash-separated name path (`Inputs/Byte 0/Bit 3`) or numeric child indices (`0/3`) for descriptors that don't expose stable channel names. Tries `channel.set_variable(name)`, then `channel.variable = name`, then `channel.symbol = name` to cover descriptor variants. `clearBinding: true` removes an existing binding (variableName ignored). RESULT_JSON returns `{channel_name, channel_class, variable_before, variable_after, cleared, resolution_attempts, set_attempts}`.

### Bug fixes leveraging substrate

- **B1: Resource handlers no longer silently switch projects.** Both `pou-code` and `project-structure` resources now use `require_project_open` instead of `ensure_project_open`.
- **B2: get_compile_messages warns when stale.** Mutators (set_pou_code, create_*, delete_object, rename_object, add_library, set_simulation_mode, etc.) call `markMutated`; `compile_project` calls `markCompiled`; `get_compile_messages` prepends a clear staleness warning when mutated > compiled.
- **B3: Launcher executor swap is race-free.** ExecutorProxy serialises tool calls behind a readiness promise around the auto-launch transition.
- **B4: read_variable returns multi-line struct values intact.** Switched from regex `/Value:\s*(.+)/` to RESULT_JSON marker block; `value`, `type`, `raw`, `application` returned structurally.
- **B5: atomic_write is atomic on Windows NTFS.** `.NET File.Replace` for existing destinations, `File.Move` for new files, retry-loop fallback for AV-locked files.

### Cut from this release

- **C5 export_project_xml** cut by the implementation-order analyst — overlaps with `create_project_archive` for backup/diff use cases. Track on roadmap.

### Tests

- 39/39 tests pass (4 new pyEscape coverage tests carried over from 0.5.1).
- Static checks (`dev/check-scripts.ps1`): all 41 scripts ASCII-clean, all template references resolve.

## 0.5.2 — 2026-05-08

Second adversarial-review pass. Tightens schemas, fixes path-resolution corruption, replaces a too-broad delete allowlist with exact-path matching, and stops `set_pou_code` from silently overwriting code with empty strings.

### Schema hardening (Zod)
- `create_pou.type` is now `z.enum(['Program', 'FunctionBlock', 'Function'])` (was `z.string()`).
- `create_pou.language` is now `z.enum(['ST', 'LD', 'FBD', 'SFC', 'IL', 'CFC'])`.
- `create_pou.name` and `parentPath` now require `min(1)`.
- `create_dut.dutType` is now `z.enum(['Structure', 'Enumeration', 'Union', 'Alias'])`.
- `create_dut.name` and `parentPath` now require `min(1)`.
- `start_stop_application.action` is now `z.enum(['start', 'stop'])` (was `z.string()`).
- `set_pou_code.pouPath` now requires `min(1)`.

### Fixed
- **`find_object_by_path_robust` no longer corrupts namespaced names.** Previously `path.replace('.', '/')` was applied unconditionally, so a path like `Application/MyLib.MyType` got split into 4 parts and the find always returned `None`. Now `.` is only treated as a separator when the input has no `/` at all.
- **`find_object_by_path_robust` recursive fallback no longer silently picks the first match.** When the project tree contains multiple objects with the same name, the helper used to return `[0]` from `find(part_name, True)` which could resolve to the wrong object. Now ambiguous matches return `None` with a clear error.
- **`find_object_by_path_robust` final-name verification uses normalised path parts.** The previous `full_path.split('/')[-1]` returned the whole input when `.` was used as a separator, causing successful traversals to be reported as name-mismatch errors.
- **`delete_object` allowlist is now an exact-path match, not a last-segment match.** Prior implementation false-positively refused legitimate user objects whose final name happened to match a system node (e.g. `Application/MyFolder/MainTask` for a user folder named `MainTask`). The new check uses an explicit set of canonical system paths.
- **`set_pou_code` no longer silently overwrites with empty string.** Empty-string values for `declarationCode` or `implementationCode` are now treated the same as omitted (don't change). Previously only `=== undefined` was checked, so an empty string from a buggy client wiped the section. New `UPDATE_DECL` / `UPDATE_IMPL` flag params explicitly mark which sections to update.
- **`ensure_project_open` final RuntimeError now includes the last underlying error.** Previously the helper raised a generic "after 3 attempts" message; now it appends the most recent `projects.open()` exception text so callers can distinguish "file locked", "file missing", "version mismatch", etc.

### Known issues (still not fixed; documented for awareness)
- Resource handler can switch projects via `ensure_project_open` (treat resource URIs as potentially state-mutating).
- Compile message store can go stale after `set_pou_code` (auto-saves but doesn't invalidate cache); call `compile_project` again to refresh.
- `read_variable` regex captures only the first line; multi-line struct values get truncated.
- Background-launcher swap mid-tool-call has a 30s race window where headless and persistent executors can both be live.
- Watcher `atomic_write` is not strictly atomic on Windows (`os.remove` + `os.rename`).

## 0.5.1 — 2026-05-08

Hardening pass after multi-agent adversarial review. Centralizes Python escaping, blocks destructive deletes, and fixes additional CODESYS scripting API mismatches.

### Security / correctness
- **Central Python string escape in `ScriptManager.interpolate()`**. Every `{KEY}` placeholder is now Python-escaped before substitution (backslashes, double/single quotes, newlines, tabs). This closes a class of injection bugs where a `"` or newline in a user-controlled identifier (POU name, variable path, library name, password) could break out of the string literal in the generated IronPython source. Use `{KEY:raw}` for the rare case where a value should bypass escaping (currently only `set_pou_code`'s declaration/implementation blocks no longer need it - the `:raw` form is provided as an escape hatch).
- **`delete_object` allowlist.** The tool now refuses to delete system nodes (`Application`, `Device`, `Plc Logic`, `Library Manager`, `Project Settings`, `Task Configuration`, `MainTask`, `Communication`, `Ethernet`, `SoftMotion General Axis Pool`, `__VisualizationStyle`) and any path with no `/` separator. Pre-fix, deleting these silently bricked the project.
- **Server.ts no longer pre-escapes `set_pou_code` content.** The redundant `\\` and `"""` escape that used to live at the call site is now handled by `interpolate()` for all params.

### Fixed
- `create_folder.py` no longer requires `create_folder()` to return a non-`None` object. SP16 returns `None` on success and the new folder must be discovered by walking the parent's children. The script now does that and only fails when post-creation enumeration also doesn't find the folder.
- Raw-string templates (`r"{KEY}"`) in `create_project.py`, `ensure_project_open.py`, `get_project_structure.py`, and `watcher.py` converted to regular strings (`"{KEY}"`). Raw strings can't survive central escaping; the regular form is now consistent across all templates.
- `launcher.ts` no longer pre-escapes `IPC_BASE_DIR` - `interpolate()` handles it.

### Tests
- 4 new unit tests in `tests/unit/script-manager.test.ts` covering pyEscape behavior: backslashes, triple quotes, single quotes, newlines, `:raw` bypass, and `$` not being a regex backref.
- E2E tests updated to expect Python-escaped paths in generated source.

### Known issues surfaced (not fixed in this release)
- **Resource URIs can silently switch projects** when the requested project differs from the currently-open one (`ensure_project_open` opens the new one, closing any unsaved work). Resources should be read-only; tracked for a future fix that adds a `verify-only` mode.
- **`atomic_write` is not strictly atomic on Windows.** The `os.remove` + `os.rename` pair leaves a window where readers see no file. Rare in practice but worth replacing with `os.replace` (Python 3.3+; for IronPython 2.7, retry-rename loop).
- **CODESYS doesn't enforce IEC identifier length** at create time; very long names are accepted and may surface as cryptic compile errors later. Consider a TS-side length cap (~24-32 chars) for new POU/DUT/GVL names.

## 0.5.0 — 2026-05-08

New tools and parameters for runtime work without dedicated hardware.

### Added
- **`set_simulation_mode` tool** — toggle device-level simulation mode on/off. Run before `connect_to_device` when no physical PLC is available. Supports a `verbose` flag (default `false` returns a terse summary; `true` returns the full script output).
- **`set_credentials` tool** — set the default username/password used for subsequent PLC logins. Username must be non-empty; for no-auth runtimes do not call this tool.
- **`connect_to_device` `ipAddress` and `gatewayName` parameters** — when `ipAddress` is provided, `set_gateway_and_address` is called on the device before login. `gatewayName` defaults to `Gateway-1` (the CODESYS install default).
- **`download_to_device` `mode` parameter** — `auto` (default; try online change, fall back to full), `online_change` (fail if rejected), or `full` (skip online change).
- **`--kill-existing-codesys` CLI flag** — opt-in: kills any pre-existing `CODESYS.exe` before launching. Off by default so an external IDE session is never killed.
- **`CODESYS_MCP_NO_CACHE` environment variable** — set to `1` to disable the in-memory Python script template cache. Useful for iterating on script templates without restarting the server.

### Changed
- **Cache is ON by default again** (was temporarily off during dev). Opt out via `CODESYS_MCP_NO_CACHE=1`.
- **Launcher uses `spawn(exe, args)` instead of `spawn(cmd, [], { shell: true })`** so the tracked PID is the actual `CODESYS.exe` PID rather than a wrapping `cmd.exe` shell PID. Health-check and shutdown paths now operate on the right process.
- **`connect_to_device` timeout reduced from 240s back to 60s** (the 240s was a debug bump; the IDE `Login` command path that needed it is no longer invoked from script).
- **`watcher.py` primary-thread `WaitOne` reduced from 240s back to 120s** for the same reason.

### Fixed
- Removed the IDE `Login` command invocation chain from `ensure_online_connection` — it hung the CODESYS primary thread indefinitely. The helper now calls `online.create_online_application` directly and returns an actionable error if it fails (with hints to enable simulation, set the gateway/address, or click `Online -> Login` in the IDE for the session if the scripting API hits its known `Stack empty` limitation).
- Em-dashes purged from `set_simulation_mode.py` (IronPython 2.7 source must stay ASCII-only without a UTF-8 coding header).
- `create_folder.py` now passes the folder name as a positional argument (CODESYS SP16 raised `TypeError: create_folder() got an unexpected keyword argument 'name'` with the previous keyword-arg call).
- `disconnect_from_device.py` no longer goes through `ensure_online_connection`. Disconnecting when not connected is now a no-op success rather than a `Stack empty` failure.
- `add_library.py` reports the actual API failure (e.g. "placeholder library X could not be resolved") instead of masking it with the generic "Library Manager does not support known add methods" message.
- `set_credentials` now Zod-validates `username.min(1)` — CODESYS rejects empty usernames with `ValueError`.

### Encoder fixes (carried forward from 0.4.x)
- Bulk POU read (`get_all_pou_code`), `get_compile_messages`, `compile_project`, `list_project_libraries`, and the single-POU resource read all handle non-ASCII content (e.g. cp1252 bytes for `§`) via the shared `_text_utils._to_unicode` helper plus `json.dumps(..., ensure_ascii=False)` and utf-8 byte-stdout writes. IronPython 2.7's default JSON encoder path crashes on such input.

## 0.4.x

Internal dev iterations. See git history.
