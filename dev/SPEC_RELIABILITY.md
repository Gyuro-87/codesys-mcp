# Spec: reliability - no lost work, no false results, project switching (0.23.0 - 0.24.0)

Status: **reviewed 2026-12-24, D1-D5 approved as proposed. Step 1 released in 0.23.0** (2026-12-28), acceptance P1-P11 and the review runs in 2.8. Step 2: probes V1-V6 run (4.3, 2026-12-29), implemented for 0.24.0 (E2-E6), acceptance T1-T10 run live 2026-12-29 (4.5). Findings F1 and F4 fixed in 0.23.1, F2 in 0.24.0.
Target: CODESYS V3.5 SP20 Patch 5, persistent mode. Based on 0.22.0.

## 0. Findings in the current code (read, not yet reproduced)

| # | Finding | Where | Effect |
|---|---|---|---|
| R1 | Shutdown closes every project **without saving and without asking**. No check for unsaved changes. The same path runs when the server gets SIGINT / SIGTERM without `--keep-alive` | quit script in `launcher.ts`, `shutdown_codesys` | Work done by hand in the IDE can be lost |
| R2 | The watcher gives up after a fixed 120 s and reports "Timeout waiting for primary thread execution" as a **failure**, while the script goes on in CODESYS. The longer limits of some tools (300 s, 600 s) therefore have no effect | `watcher.py` (`WaitOne(120000)`) | A long download, import or build is reported as failed while it still runs; the audit log says `failed` instead of "outcome unknown" |
| R3 | If a script succeeds but its result cannot be parsed, ten places answer with an **empty text and no error** (eight tool replies, the gate preview, one text reused in an error) | `formatToolResponse(result, '')` after `parseResultJson` | The caller takes "nothing" for "all right" |
| R4 | With another project open, every tool retries three times and ends with a generic error. There is no tool to close or switch a project | `ensure_project_open.py` | Slow, unclear, needs work by hand |
| R5 | A late result file stays in `results/` forever; the next command is sent although the previous script may still run | `ipc.ts` | Confusing follow-up timeouts |
| R6 | `ipc.test.ts` failed once in a full run (0.19.0), cause unknown | `tests/unit` | It tests the channel everything depends on |

## 1. Delivery plan

| Step | Version | Content | Risk |
|---|---|---|---|
| 1 | 0.23.0 | R1-R6: no lost work, no false results, project switching | Medium: watcher and IPC change |
| 2 | 0.24.0 | Array reading, separate boot application, choice of application | Low to medium |

Step 1 comes first because its errors cost work or give wrong answers; step 2 only adds comfort.

Out of scope: the SP21+ watcher rewrite. Step 1 changes the watcher only where R2 needs it, so that the rewrite is not
done twice.

## Step 1 (0.23.0)

### 2.1 Unsaved changes (R1)

- `shutdown_codesys` with unsaved changes is **refused** and names the project. New parameter `unsaved`: `save` or
  `discard`. Without unsaved changes nothing changes.
- When the server stops by itself (the client exits or reconnects) and a project has unsaved changes, **CODESYS stays
  open**. Nothing is saved and nothing is thrown away; the next server start takes the instance over if that is possible,
  as today with `--keep-alive`.
- If the check gets no answer (dialog, long script), the result counts as "has unsaved changes".
- `--kill-existing-codesys` keeps its behaviour; its description gets a warning.

### 2.2 Long scripts (R2, R5)

- The watcher has no limit of its own any more: it waits until the script ends and then writes the result.
- The time limit is only in the TypeScript part. When it runs out, the reply says **"still running in CODESYS, outcome
  unknown"** instead of "failed". A gated action stays open in the audit log.
- While a script is still running, new tool calls are refused at once, with the name of the running tool and its start
  time. `get_codesys_status` shows it too and works without the watcher.
- When the late result arrives, it is read, logged and deleted, and `get_codesys_status` shows it once: tool, success or
  failure, duration. For a gated action the audit log gets the matching `done` or `failed` line.
- Result files left over from earlier requests are deleted when a session starts.

### 2.3 Unreadable results (R3)

One helper replaces the ten places: script succeeded, result unreadable -> `isError: true`, "The script ran, but its
result could not be read: <reason>", and for changing tools "the change may have been made, check it". A unit test
searches the source for the old pattern so that it does not come back.

### 2.4 Project switching (R4)

| Case | Behaviour |
|---|---|
| `open_project`, another project open, saved, not logged in | Closes it and opens the new one; the reply names both |
| `open_project`, the open project has unsaved changes | Refused; `unsaved: save` or `discard` as in 2.1 |
| `open_project`, logged in to a PLC | Refused; points to `disconnect_from_device` |
| Any other tool with the path of another project | Fails at once: "open is X, asked for Y, use `open_project`". **Never switches by itself** |
| New tool `close_project` | Same rules; `projectFilePath` must name the open project |

If the new project cannot be opened, the previous one is opened again and the reply says so.

### 2.5 The unexplained test failure (R6)

Run `ipc.test.ts` 200 times under CPU load. If it fails, find the cause and fix it. If not, write down how it was tried.

### 2.6 Probes

| # | Question | If not |
|---|---|---|
| L1 | Is `project.dirty` reliable: after an edit by hand, by script, after a compile, after a login? | Treat the project as unsaved when in doubt |
| L2 | What does `project.close()` do with unsaved changes: silent loss or a dialog? | - |
| L3 | What reaches the server when Claude Code reconnects (`/mcp`) or exits on Windows: signal, closed stdin, or a hard kill? Does CODESYS stay open today? | Handle closed stdin as well; describe in README |
| L4 | Does a script of more than 120 s run to its end after the watcher gave up? (`time.sleep(150)` on the primary thread, test project) | R2 needs another fix |
| L5 | Closing and opening another project in one script: is the new project primary at once, does an open dialog block it? | Two scripts |

### 2.6.1 Probe results

| # | Date | Result |
|---|---|---|
| R6 | 2026-12-27 | **Reproduced, cause found.** `ipc.test.ts` 200 runs under full CPU load (16 busy-loop workers, 16 cores): 196 passed, 4 failed (`large output - 100KB` 2x, `SCRIPT_SUCCESS marker` 1x, `SystemExit(0)` 1x), always `result.success === false`. A diagnostic copy that prints the result (4 parallel loops x 40 runs, under the same load) caught 2 more, both: `Mock watcher error: [Errno 13] Permission denied: '...\commands\<id>.command.json'` at `with open(command_path, "r")` (`tests/mock_watcher.py:54`). The watcher sees the file in the listing right after the rename in `atomicWrite` (`src/ipc.ts`), but cannot open it for a moment (sharing violation: rename still settling, Defender or indexer) and gives up after one try. **The real `src/scripts/watcher.py` reads the command file the same way (line 197, no retry)**; only its result write has a WinError 32 retry. In production this would be a rare tool failure where the script never ran. Not fixed yet (probe step) |
| L1 | 2026-12-27 | **Reliable, with one trap.** `project.dirty` (copy of a test project, SP20 P5): after open `False`; edit by script (`textual_implementation.append`) `True`, after `save()` `False`; after `compile_project` on a saved project `False`; edit by hand in the editor, not saved: `True`, and a script sees the unsaved text at once; login by hand in the IDE (no download) `False`; `connect_to_device` without address parameters (saved address, no write) and the logout after it: `False`. **Trap:** `connect_to_device` writes the device address (`set_gateway_and_address`) before the login, and that alone sets `dirty = True`, even when the address is the same as before (reproduced without a login by writing `Gateway-1` / `0001` again). A connect attempt that failed at the login (wrong password) left the project dirty for this reason. Consequence for 2.1: write the address only when it differs, or save the project state before the connect; otherwise every connect makes `shutdown_codesys` refuse |
| L2 | 2026-12-27 | **Silent loss.** `close()` on a project with an unsaved script edit returned after 1.8 s, no dialog; the file on disk was unchanged (size and time) and the reopened project did not have the edit. 2.1 must check `dirty` itself before any close |
| L3 | 2026-12-27 | *Exit of Claude Code (restart of the session, unplanned run):* the Claude Code MCP log shows `Closing MCP server stdin`; 7 s later a new server started. The server has no handler for a closed stdin (only SIGINT / SIGTERM, `server.ts`), and no line of its own about the shutdown reached any log. **CODESYS did not stay open:** the old instance was gone and the lock file `<project>.~u` (created at open, rewritten 3 s before the stdin closed) was left behind, so the project was not closed: a hard kill, not the quit script (which closes projects and removes the lock). The project had been saved 4 minutes earlier, so no work was lost this time. *`/mcp` reconnect with an unsaved hand edit in the declaration:* the same: `Closing MCP server stdin`, a new server 0.6 s later, CODESYS gone, the lock file left, the project file unchanged and **the edit lost** (not in the project after reopening). So both cases end in a closed stdin, and CODESYS dies with the server although it is spawned `detached`; most likely Claude Code ends the whole process tree on Windows (not verified). Consequence for 2.1: CODESYS must be started outside the server's process tree (or adopted) to survive, and a closed stdin must be handled like a signal |
| L4 | 2026-12-27 | **R2 not confirmed.** `time.sleep(150)` on the primary thread with `timeoutMs` 200000: success after 150 s, the marker file has `start 17:18:00`, `end 17:20:30`. Watcher log: marshal at t, result at t+150 s. On SP20 P5 `execute_on_primary_thread` is synchronous (returns when the script ends), so `done_event.WaitOne(120000)` starts only afterwards and never times out. The only limit is the TS timeout; the watcher change in 2.2 is not needed for this, only the reply text and the busy state |
| L5 | 2026-12-27 | **Works in one script.** `primary.close()` then `projects.open(other)`: `primary` is `None` between the two, the opened project is primary at once, not dirty, no dialog, 5.4 s in total |
| R5 | 2026-12-27 | **Confirmed live.** `eval_python` `sleep(40)` with `timeoutMs` 15000: timeout after 15 s; a quick call sent right after waited behind it in the watcher and ran 25 s later (it had a 60 s limit, so it passed). The late `.result.json` stayed in `results/` (nobody reads or deletes it) |

### 2.7 Acceptance

| # | Check | Expected |
|---|---|---|
| P1 | Edit by hand, then `shutdown_codesys` | Refused, project named, edit still there |
| P2 | The same with `save` and with `discard` | Saved / not saved, CODESYS closed |
| P3 | Edit by hand, then `/mcp` reconnect | CODESYS still open, edit still there |
| P4 | A script of 150 s with a limit of 200 s | Success after 150 s |
| P5 | The same with a limit of 60 s, a tool call at 80 s, status at 160 s | "still running" / refused at once / late result shown once |
| P6 | Gated action over the limit | Audit line open, closed when the late result arrives |
| P7 | A script that succeeds with a damaged result block | Error with the reason, never an empty reply |
| P8 | `open_project` with a saved, an unsaved and a logged-in project | As in 2.4 |
| P9 | `compile_project` with the path of another project | Fails in under 2 s, nothing switched |
| P10 | `open_project` with a missing file | Error, the previous project is open again |
| P11 | Smoke test of the basic tools | As in 0.22.0 |

### 2.8 Implementation notes and acceptance results (2026-12-27)

Changes against 2.1-2.5, from the probes:

- **2.1 / L3:** a check on server stop is not enough, because Claude Code ends the server's whole process tree (closed
  stdin, then a hard kill). CODESYS is started outside the tree (short-lived PowerShell `Start-Process -PassThru`), the
  server stops on a closed stdin as on a signal, and `shutdown('keep')` closes CODESYS only when nothing is unsaved.
  `--keep-alive` (unused before) keeps it open in every case.
- **2.2 / L4:** the watcher's 120 s limit never fired; it now waits without a limit and writes `results/<id>.started`,
  so the TS side can tell "still running" from "never started" (the latter is withdrawn). A command held by a modal
  dialog counts as running too.
- **2.4:** `ensure_project_open` fails at once (`PROJECT_MISMATCH`); a missing file is refused before anything is
  closed (so "the previous project is opened again" applies to a file that exists but cannot be opened).
- **L1:** `connect_to_device` writes the device address only when it changes.
- **R3:** besides the parse sites, `create_project` and `create_project_archive` reported success with an unreadable
  result; both are errors now.

| # | Result |
|---|---|
| P1 | Pass. Unsaved hand edit, `shutdown_codesys`: "Refused: unsaved changes in ...ProjA.project. Nothing was closed"; CODESYS kept running, edit present, `dirty` True |
| P2 | Pass. Script edit + `unsaved: 'save'`: "Saved: ...", file written, CODESYS gone, no lock file left; reopened: edit present. Script edit + `'discard'`: "Closed without saving: ..."; reopened: edit absent, not dirty |
| P3 | Pass. Unsaved hand edit, `/mcp`: the CODESYS process (started outside the tree; its parent PowerShell had exited) kept running, the project file was unchanged; the new server adopted the same session (same PID and session id) and the edit was still there, `dirty` True |
| P4 | Pass. `sleep(150)` with a 200 s limit: success after 150 s |
| P5 | Pass. Limit 60 s: "Still running in CODESYS after 60 s: eval_python (started 19:35:45) ... not cancelled"; `compile_project` at 80 s: "Refused: CODESYS is still running eval_python (started 19:35:45, 82 s ago). Nothing was run" (at once); status at 82 s showed the running call; status at 160 s: "Late result: eval_python started 19:35:45 succeeded after 150 s", not repeated by the next status; `results/` empty |
| P6 | Not provoked live: no gated action runs longer than its limit on the test PLC. Covered by the code path shared with P5 (`StillRunningError` / `DialogPendingError` -> `onLateResult` -> audit `done` / `failed` / `refused`) and the IPC unit tests |
| P7 | Not provoked live (needs a damaged result block). Unit test: every failed RESULT_JSON parse returns an error reply; no empty-text reply is left in `src/*.ts` |
| P8 | Pass. Saved project: "Project opened: ...ProjA.project. Closed ...ProjB.project."; unsaved: "'...ProjA.project' has unsaved changes. Call again with unsaved ..."; logged in (also with `unsaved: 'discard'`, and `close_project`): "... is logged in to a PLC (application Application). Call disconnect_from_device first; nothing was closed." `connect_to_device` with `nodeAddress` / `ipAddress` left the project not dirty (L1 fix) |
| P9 | Pass. `compile_project` with the path of the other project: `PROJECT_MISMATCH` at once (2.2 s including two shell calls around it), nothing switched |
| P10 | Pass. Missing file: "Project file not found", nothing closed. A file with garbage content: "Could not open ...Broken.project: System.IO.IOException: The file is corrupted. '...ProjB.project' is open again." (first live run cut the message after the first line of the CODESYS exception; fixed in `open_project.py`) |
| P2 (correction) | The quit branch of the shutdown script iterated `se.projects`, which is not iterable on SP20 P5 (only `.all`): the script failed after its answer, so `save` / `discard` closed CODESYS through the terminate / kill path, not by closing the projects. Found by the review run below (a clean `/mcp` left CODESYS open); fixed, and the fake `scriptengine` of the unit tests is no longer iterable either (the old script fails 3 tests) |
| Restart during a call | Pass (review, 2026-12-27). `eval_python` `sleep(300)` with a 5 s limit, then `/mcp`: the same CODESYS kept running (one instance), the new server adopted it, read `eval_python` and the start time from the marker, refused `compile_project` at once ("Refused: CODESYS is still running eval_python (started 21:21:16, 32 s ago)"), status showed the running call, and after the end "Late result: eval_python started 21:21:16 succeeded after 300 s" once. A first try was too late (the script had ended before `/mcp`); it showed instead that a result arriving while no server runs was deleted unseen at adoption: now reported as a late result |
| Clean `/mcp` | Pass (review). Clean project, `/mcp`: the old CODESYS closed its projects and quit (no lock file left), the next call started exactly one new CODESYS. The old server is killed about a second after its stdin closes, so the decision is made by the script inside CODESYS; a server that starts meanwhile waits for it (`stopping.signal`) |
| R6 after the fix | Review, 2026-12-27, `ipc.test.ts` 4 x 50 runs in parallel under full CPU load (16 busy threads, 16 cores), so each run took 40-60 s instead of 5 s. **The sharing violation (`Errno 13` on the command file) did not occur again** in 400 runs. Run 1: 194/200; the 6 failures were test timing under that load (mock watcher not ready within 10 s, a late result waited for 8 s, a file-polling check of the tool name) and one `success=false` whose reason the test did not print. The tests now wait up to 30 s, print the error on failure, check the tool name through the result, and the mock writes its start marker best effort like the watcher. Run 2: 199/200; the one failure: a command sent inside `runInTool('compile_project')` carried `server`. Reading the tool name before the first await did not stop it (the tool-name test alone, 200 runs: 1 failure), and plain Node under the same load lost the async context in none of 8000 calls through the same mutex / await pattern. So the store was empty even synchronously inside `runInTool`: most likely vitest loaded a second instance of `call-context` (not proven). The test now uses `runInTool` re-exported by `ipc.ts`; the compiled server has one module instance. Effect at most: a wrong tool name in a message, never a wrong result |
| Second review (2026-12-28) | Pass. Live: a project created a moment before and never connected switches to another one (with `with_executor` the login check works; a direct call would raise `Stack empty`, which now counts as logged in); P8 saved / unsaved / logged in (also with `discard`) / plain switch after logout; P2 `save`: saved, no lock file, CODESYS gone, and the reply names the saved project again: the shutdown script quits CODESYS before the watcher can write its result, so it also writes its answer to `shutdown-answer.json`, which the server reads. A failed login (runtime not running) left the project not dirty |
| Known limitation | A gated action running when the server restarts (`/mcp`): the next server shows its late result in status, but the audit `start` line stays open (the late-result listener that writes `done` / `failed` belonged to the previous server). It is superseded by a later success of the same action on the same target. Documented in README (Known limitations) and CLAUDE.md (deferred work) |
| Environment | Pass (review). CODESYS outside the tree: same user as the server, not elevated (neither is the server), `CODESYS_DEVICE_USER` / `CODESYS_DEVICE_PASSWORD` present, working folder = CODESYS install folder. The password is not in the command line of CODESYS or the server, nor in the session files or the MCP logs |
| P11 | Pass. `browse_project`, `get_pou_code`, `replace_in_pou` (saved), `compile_project` 0/0, `connect_to_device`, `get_application_state`, `disconnect_from_device` |

## Step 2 (0.24.0)

| Topic | Content |
|---|---|
| Arrays | `read_variable` with `GVL.aValues[3..7]` or a whole array: one value per line, up to 200 elements, the rest counted. Several dimensions and structures if the probe allows it |
| Boot application | `create_boot_application` as its own tool, **gated** like a download: it decides what the PLC runs after a power cycle |
| Several applications | `applicationName` on the online and compile tools; with more than one application and no name: error with the list instead of silently taking the active one |

### 4.1 Probes

Run on a copy of a test project and the local Control Win only.

| # | Question |
|---|---|
| V1 | What does `read_value` return for a whole array (elementary type, structure, STRING, several dimensions)? |
| V2 | Where can the bounds be read reliably, also when the declaration uses a constant or a negative index? |
| V3 | How long does reading 200 elements take? Is there a batch read (`read_values`), and does one bad element spoil the others? |
| V4 | `create_boot_application` while logged in: does it stop the application? What happens when the project code differs from what runs on the PLC: an error, a dialog, or a boot application from the old / the new code? |
| V5 | Two applications under one device, and two devices each with an application named `Application`: how is one named unambiguously? Does setting `active_application` mark the project as changed, and does it switch in the user's IDE too? |
| V6 | What exact error comes when the runtime is not running, when the gateway is not running, and with a wrong password? |

### 4.2 Acceptance (after the implementation)

| # | Test |
|---|---|
| T1 | `GVL.a[3..7]`, a whole array, a negative lower bound, two dimensions: the right elements, with their type |
| T2 | An array of more than 200 elements: the first 200 and the number left out |
| T3 | A range outside the bounds or reversed: an error with the real bounds, no partial result |
| T4 | Reading a plain variable: the same as in 0.23.0 |
| T5 | `create_boot_application`: preview, one confirmation question, audit line. The summary says that this is what starts after a PLC restart. After a runtime restart the application starts |
| T6 | Project code differs from the PLC: as V4 found, but never silently from the old code |
| T7 | Several applications, no `applicationName`: an error with the list; with a name the tool runs on that one and the summary shows it |
| T8 | One application: nothing changes, `applicationName` is not needed |
| T9 | After a call with `applicationName` the original application stays active in the IDE and the project is not marked as changed |
| T10 | Runtime not running: the error says so and does not mention the password. With a wrong password the current hint stays |

### 4.3 Probe results (2026-12-29)

Test project made for the probes (Control Win device, GVL with `ARRAY[0..9] OF INT`, `ARRAY[-3..3] OF DINT`,
`ARRAY[N_LOW..N_HIGH] OF REAL` with constants, BOOL / STRING / WSTRING arrays, `ARRAY[1..2, 0..2]`, an array of arrays,
an array of a structure, `ARRAY[1..300] OF INT`), local Control Win, SP20 P5. Online calls through `with_executor`.

| # | Result |
|---|---|
| V1 | `read_value` of a **whole array** raises `ValueError: Type 'Array' is not a literal type` for every kind (elementary, STRING, WSTRING, several dimensions, array of arrays, array of structures). A **structure** (a whole one or an array element) raises `Invalid pointer size`. Elements work: `GVL.aInt[3]` -> `'INT#30'`, negative index `aNeg[-3]`, constant index `aInt[GVL.N_LOW]`, `a2D[2,1]` (not `a2D[2][1]`: `Invalid expression`), `aOfA[2][3]`, members `aStruct[2].sName`. Values are typed literals as strings: `INT#30`, `REAL#2.5`, `DINT#-30`, `TRUE`, `'alpha'`, `"wide1"`. An index out of the bounds gives the same `Invalid expression` as an unknown name. `read_value` also evaluates expressions (`SIZEOF(GVL.aInt)` -> `USINT#20`, `GVL.aInt[1] + 1`); `LOWER_BOUND` / `UPPER_BOUND` are refused |
| V2 | The compiler model has reliable bounds: `LanguageModelMgr.GetCompileContext(appGuid).GetSignature('GVL')` -> variable -> `CompiledType` (`ArrayType`) -> `Dimensions[i].LowerBorderInt(scope)` / `UpperBorderInt(scope)` with `scope = compileContext.CreateGlobalScope()`. Constant bounds come back resolved (`N_LOW..N_HIGH` -> `2..6`), negative bounds and every dimension of `ARRAY[1..2, 0..2]` too; `GetNumOfElements(scope)` gives the count, `Base` the element type (`ARRAY [1..3] OF INT` for an array of arrays, `ST_Item` for structures, whose members come from `GetSignature('ST_Item')`). Without the scope the raw bound is an expression (`N_LOW`, `VariableExpression`). Signature lookup is case-insensitive, names come back upper case (`AINT`). Programs work the same way (`GetSignature('PLC_PRG')`) |
| V3 | `read_value` costs 0.2-0.5 s per call: 200 elements one by one took **41 s**. `read_values(tuple)` exists and reads 200 elements in 0.3-0.5 s, 300 in 0.5 s, 1000 in 0.44 s (returns a .NET `List[str]`: no negative indexing). **One bad expression fails the whole batch** (out of the bounds or unknown: `Invalid expression`; a whole array or a structure: the V1 errors), and `failed_expressions` is empty, so the bad one is not named. Indexes must therefore be checked against the V2 bounds before reading, and structures expanded into members |
| V4 | Online `create_boot_application()` while logged in: returns in 40-80 ms, the application **keeps running** (cycle counter goes on), no dialog. With project code that **differs** from the PLC it raises nothing either and builds the boot application from the code **running on the PLC**, not from the project (cold start of the runtime afterwards: the value set by the old init code, 7, not the new one, 46). The project's `.bootinfo` stayed the file of the last download. Offline `ScriptApplication.create_boot_application(path)` writes `.app` + `.crc` from the project code in 0.5 s, no dialog, project not dirty. The mismatch is detectable: `OnlineManager.APEnvironment.OnlineMgr.GetApplication(appGuid).CodeId` (code on the PLC, after login) against `GetCompileContext(appGuid).CodeId` **after `application.generate_code()`** (a `build()` leaves it 0, without either it is the id of the last code generation). Application object settings (read via `ObjectMgr`): `CreateBootApplicationOnDownload = True`, `CreateBootApplicationOnOnlineChange = False` |
| V5 | Two devices each with `Application` (a second root device added by `project.add(name, 4096, '0000 0004', version)`; CODESYS adds `Plc Logic/Application`) and a second application under one device (`App2`; no scripting API to create one, added by hand in the IDE, no dialog). Unambiguous name: the device-relative path (`Device/Application`, `Device2/Application`, `Device/App2`) or the GUID; the bare name is ambiguous. Setting `project.active_application` does **not** mark the project dirty but **does switch it in the user's IDE** (bold entry moved). `create_online_application(app)` with a non-active application, its `login(Keep)`, `read_value` and `logout` all work **without changing the active application**, so the tools never need to set it. The active application set by a script is what the project reopens with |
| V6 | Runtime process not running: the first `connect_to_device` opened a modal dialog `No connection to the device. Please rescan your network.` [OK]; the next attempt raised after ~9 s `Login failed: Unable to connect to the device for item 'Device.Application' due to the following reason: No connection to the device. Please rescan your network.Do you want to continue with the items?`. The gateway scan lists other nodes but not the saved one. Gateway service stopped: no dialog, `... Network error: Network call failed...`, scan `Gateway scan failed: Network error: Network call failed. Not connected`. Both got the authentication hint. Wrong password: the **Device User Logon** dialog every time (27 s until Cancel). Only in a fresh CODESYS process: once a login succeeded, any user name or password logs in again as the first user (`current_logged_on_username = admin`) until CODESYS restarts; `logout`, `device.disconnect()` and `clear_all_credentials()` do not reset it. The Control Win service can show `Stopped` while its process still runs |

#### Findings outside step 2

| # | Finding | Effect |
|---|---|---|
| F1 | **`login(OnlineChangeOption.Keep)` performs an online change when the project code differs from the PLC.** Seen three times (PLC `CodeId` changed to the project's, cycle counter went on, new values active), against the stub text "Do not online update. Do not download." | `connect_to_device` (0.23.0) writes edited code to the PLC without preview, confirmation or audit line. `download_to_device` logs in with Keep before its own login to read the state, so `mode full` can first do an online change (inside a confirmed download) |
| F2 | `CreateBootApplicationOnDownload = True` is the application default | `download_to_device` with `createBootApplication: false` still leaves a boot application of the downloaded code on the PLC; the parameter does not do what it says |
| F3 | After a deliberate `shutdown_codesys` the status shows `Last Error: CODESYS process died unexpectedly` | Misleading status |
| F4 | `/mcp` while an application is logged in: the stop script closes the (saved) project, which asks "This operation will close all connections and logout from all applications" [OK / Cancel] | CODESYS blocked on a modal dialog until answered by hand. Fixed in 0.23.1 (CODESYS stays open while logged in) |

#### Probe E6a (2026-12-29): how to skip the boot application per call

- `ObjectMgr.GetObjectToModify(handle, appGuid)` alone marks the project dirty, and `SetObject(mo, False, None)` (release without commit) leaves it dirty. A modify object that is never released locks the application ("This object is already in use") until the project is closed. Toggling `BootApplicationSettings.CreateBootApplicationOnDownload` per call would therefore leave every download with an unsaved project: rejected.
- `IOnlineApplication` (internal, `OnlineMgr.GetApplication(guid)`) has `Download(bool bOnlineChange, BootProjectTransferMode transferMode)` (also with `IDownloadInfo` / `maxDownloadSize`); `BootProjectTransferMode` = `UseProjectSetting` (0), `SkipBootProjectTransfer` (1), `ForceBootProjectTransfer` (2). This skips the boot application per call without touching the project. It also has `CreateBootProject()` (no arguments), a candidate for E3.
- Plan for E6: `createBootApplication: false` downloads through `Download(bOnlineChange, SkipBootProjectTransfer)` inside `with_executor`, after the login without transfer; `true` keeps the current path. Not tried live yet (needs a download).

### 4.4 Proposals (for review)

| # | Proposal |
|---|---|
| E1 | F1 first, as 0.23.1: before any Keep login generate the code and compare the `CodeId`s is not possible (the PLC id is known only after login), so `connect_to_device` and the state read of `download_to_device` must not log in when the project differs. Probe first whether `OnlineDevice` / application list gives the PLC code id without an application login; otherwise log in with `Force`-free alternatives or refuse with "project differs from the PLC, use download_to_device" |
| E2 | Arrays: `read_variable` accepts `X[a..b]` and a whole array; bounds from V2, checked before the read (T3); elements read with one `read_values` call, structures expanded into members, at most 200 values, rest counted (T2) |
| E3 | `create_boot_application`: gated, logged in only, builds from the code on the PLC (V4). With a `CodeId` mismatch after `generate_code()` it refuses ("the PLC runs other code than the project; the boot application would save the PLC code") unless `fromPlcCode: true` is given; the summary names the code source (T6) |
| E4 | `applicationName` = device-relative path or bare name when unique; the object is passed to `create_online_application` / `generate_code` / `build` directly; `active_application` is never set (V5, T9). Several applications without a name: error with the paths (T7) |
| E5 | `connect_to_device` hint by error: `No connection to the device` / saved node missing from the scan -> runtime not running; `Network call failed` -> gateway not running; the authentication hint only when the logon dialog is reported or the text says so (T10) |
| E6 | `download_to_device`: either write `CreateBootApplicationOnDownload` per call or drop `createBootApplication: false` and document the default (F2) |

## 3. Decisions for review

| # | Question | Proposal |
|---|---|---|
| D1 | `shutdown_codesys` with unsaved changes | Refuse; the caller chooses `save` or `discard` |
| D2 | Server stops while changes are unsaved | Leave CODESYS open, do not save by itself |
| D3 | Switch projects without asking | Only in `open_project`, only when nothing can be lost and nobody is logged in |
| D4 | New calls while an old script still runs | Refuse at once instead of queueing |
| D5 | Step 2 in the same release | No, step 1 alone is large enough and more urgent |

### 4.5 Acceptance results (2026-12-29, SP20 P5, local CODESYS Control Win, Gateway-1/0001)

| # | Result |
|---|---|
| T1 | Pass. `GVL.aInt[3..7]` 5 values `INT#30..INT#70` with type; `GVL.aNeg` -3..3; `GVL.a2D` 6 values `[1,0]..[2,2]`; constant bounds `aConst` [2..6]; `GVL.aStruct` 9 members; STRING / WSTRING. One `read_values` call |
| T2 | Pass. `GVL.aBig` (300): the first 200 and "100 more value(s) not shown (300 in total ...)" |
| T3 | Pass. `[3..12]`, `[7..3]`, `aStruct[4].iId`: refused with the real bounds, nothing read; the reply is the reason only |
| T4 | Pass. `GVL.iPlain = INT#48 (INT)`: same value, now with the declared type instead of "unknown" |
| T5 | Pass. Preview, one confirmation (a code expired once while the prompt was open; the new code ran), audit `start` + `done`; summary "... from the PLC code, which is the project code: this is what starts after a PLC restart"; application kept running. After a runtime restart the application started by itself from the new boot application (init-block marker `GVL.stOne.iId` 7 -> 46) |
| T6 | Pass. Project changed (48 -> 49) without download: refused ("The PLC runs other code than the project ..."); with `fromPlcCode` the preview says "the PLC code, which DIFFERS from the project"; not run |
| T7 | Pass. No `applicationName` with 3 applications: "The project has 3 applications: Device/Application, Device2/Application, Device/App2 ..."; bare `Application` ambiguous; `Device/App2` and `Device2/Application` answer for their own application; the gate target of `Device2/Application` is `Device2` (before: the first device) |
| T8 | Pass by unit test (one application: no name needed); every earlier one-application call path unchanged |
| T9 | Pass. After calls with `applicationName` the IDE's active application unchanged, project not dirty; a unit test fails on any `active_application =` in a script |
| T10 | Pass. Runtime not running: "Hint: the PLC does not answer: the runtime is not running, or the saved node is not the PLC ..." without the password advice. Wrong password: unchanged hint (unit test); the Device User Logon dialog is explained when it holds a call |

E6 (F2): `createBootApplication: false` refused in mode auto with the setting "Implicit boot application on download" on (default); nothing downloaded.
Found during the run: `connect_to_device` lacked `_text_utils` in its helper list (NameError `_to_unicode` from `_app_select`); fixed before the release with a unit test on every helper list.
