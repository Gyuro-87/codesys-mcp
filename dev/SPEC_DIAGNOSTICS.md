# SPEC: Diagnostics (0.25.0)

Status: reviewed 2026-12-29 (changes R-1..R-10 below applied), probes P1-P8 run 2026-12-29 (3.1): route B GO, reset GO, `sinceMinutes` dropped. Implemented on `feat/diagnostics`; acceptance 7.1. Prerequisite: 0.24.0 released (done 2026-12-29).
This is the last planned feature release. No other new tools are scheduled after it.

## 1. Goal

Close the loop after a runtime fault. Today the server can build, download, start and read
variables, but when the application stops on an exception it cannot tell why, and it cannot
bring the application back. Two tools fix that:

- `read_device_log`: read-only, returns filtered PLC log entries.
- `reset_application`: warm or cold reset behind the existing online safety gate.

### Out of scope

- Reset origin (application or device). It removes the application from the PLC.
- Clearing, exporting or writing the PLC log.
- Live log streaming, call stack, breakpoints, core dump analysis.

## Review 2026-12-29

R-1 `applicationName` instead of `application` (0.24.0). R-2 R4: a rejected prompt leaves no audit line. R-3 P7 PLC clock, `sinceMinutes` only with it. R-4 P8 breakpoint state. R-5 P5: a reset question without a message key is NO-GO. R-6 P6 also covers forces. R-7 test project: fresh copy, persistent list, `CmpLog` for D7. R-8 route B: 10 s limit, no event-only service. R-9 spec moved to `dev/`. R-10 release checklist completed.

## 2. Known and unknown

| Topic | State |
|---|---|
| Reset | `ScriptOnlineApplication.reset` and `ResetOption` are documented. Signature and behaviour on SP20 P5 to be confirmed in P5. |
| Exception state | `OperatingState.exception` is documented. |
| Log reading | The `ScriptOnlineDevice` member list has no log method. Expect to need route B or C. |
| Log via IDE services | A CODESYS SDK sample, "S19 Reading Log Entries from a PLC", lists loggers and reads entries through asynchronous services. So the IDE side can do it; whether the services are reachable by reflection from a script is unknown. |
| Log via file | `download_file` and `get_file_list_of_directory` exist on `ScriptOnlineDevice`. Whether the log is written to a reachable file is unknown and may depend on the runtime configuration. |

## 3. Probes (before any implementation)

Run with `eval_python`, on a **test project only**, against CODESYS Control Win V3 x64, SP20 P5.
Record each result with a written GO / NO-GO note in this file.

Fault generator for the test project:

```iecst
PROGRAM PLC_PRG
VAR
    xFault : BOOL;
    diDivisor : DINT := 1;
    diResult : DINT;
    diCounter : DINT;
END_VAR
VAR RETAIN
    diRetain : DINT;
END_VAR

diCounter := diCounter + 1;
IF xFault THEN
    diDivisor := 0;
END_IF
diResult := 100 / diDivisor;
```

A separate persistent variable list with `diPersistent : DINT` is also needed (created by script if
the API allows, otherwise added by hand in the IDE). D7 needs the application to write an entry with
accented text to the PLC log (`CmpLog`); without that library D7 is covered by a unit test only.
The test project is a fresh copy for this release (one device, one application, local Control Win).
If an integer division by zero does not raise an exception on the target, write through an
invalid pointer instead.

| # | Question | GO when |
|---|---|---|
| P1 | Route A: does `dir()` on the online device or online application show any log member missing from the docs? | Entries can be read |
| P2 | Route B: which service feeds the Log tab of the device editor? Find it by reflection, list the loggers, read the default logger. | Entries are returned with timestamp, severity, component and text, and the IDE stays responsive |
| P3 | Route C: only if A and B fail. Is there a log file reachable with `download_file`? | The file contains the exception entry from this run |
| P4 | Trigger the fault. Does the log contain the exception, and does it name the POU or a source position? What does `operation_state` return? | The exception entry is found. Position is a bonus, not a condition |
| P5 | `reset` with `Warm` and `Cold`: exact signature, does it raise a modal dialog, which application state follows, is the exception flag cleared? | Both run without a dialog and the application can be started again |
| P6 | After each reset, what are the values of `diCounter`, `diRetain` and `diPersistent`, and are active forces kept or removed? | Matches the table in 5.2; the force effect is shown in the preview |
| P7 | Can the PLC clock be read from a script (device / application member, service)? | Needed for `sinceMinutes`; NO-GO drops the parameter, never the PC clock |
| P8 | What do `application_state` / `operation_state` report while the application is halted on a breakpoint (set by the user in the IDE)? | A distinct value that `reset_application` can refuse on (R6) |

### 3.1 Probe results (2026-12-29, SP20 P5, local CODESYS Control Win V3 x64, Gateway-1/0001)

Test project: a copy of the step-2 array project with one device and one application, `PLC_PRG` as above
plus `nCycle`, a persistent list `PersistentVars` (`diPersistent`) created by script
(`application.create_persistentvars(name)`, then `textual_declaration.replace(...)`), downloaded with
`download_to_device`.

| # | Result | Decision |
|---|---|---|
| P1 | Route A: neither the online application (`application_state`, `operation_state`, `reset`, ...) nor the online device (`download_file`, `get_file_list_of_directory`, `reset_origin`, ...) has a log member, also not in the .NET method list | NO-GO |
| P2 | Route B works. `OnlineManager.APEnvironment.OnlineMgr.GetOnlineDevice(deviceGuid)` (an `IOnlineDevice3`, connected after a login) -> `CreateLoggerServiceHandler()` -> `_3S.CoDeSys.Core.Online.ILoggerServiceHandler` (Core `Online` assembly, not the editor plugin) with `BeginGetLoggerNames(cb, state)` / `EndGetLoggerNames` (`['PlcLog', '.Audit.log']`), `BeginGetLoggerEntries(cb, state, UInt32 startHandle, DateTime, loggerName)` / `EndGetLoggerEntries` (`ILoggerEntries[]`, oldest first, the whole buffer since the runtime start: 186-189 entries) and `BeginGetComponentName(cb, state, UInt32[] ids)` / `EndGetComponentName` (Hashtable id -> name: 2 `CmpApp`, 17 ?, 19 `CmpLog`, 97 `CmpUserMgr`, ...). The request completes only while the primary thread is free: `IsCompleted` stayed false for 5 s of blocking wait, was true after the script returned, and completes in 0.01-0.02 s when the wait loop calls `se.system.delay(10)` (`Application.DoEvents` is not needed). Entry members: `TimeStamp` (DateTime, `Kind=Unspecified`), `TimestampTick`, `TimeFormat` (`HighResDateTime`), `EntryHandle` (running number), `CmpID`, `ErrorID`, `InfoID`, `Info` (text, with markup such as `<app>...</app>`). The severity is only in the private field `_severity` (`_3S.CoDeSys.Core.Online.LogSeverity`: `Warnings`=0, `Informations`=1, `Errors`=2, `Exceptions`=3, `All_Entries`=4, `DebugMessages`=5, `LoggingError`=-1; not ordered by importance) | GO |
| P3 | Not needed (P2 GO) | - |
| P4 | Division by zero raises an exception on Control Win. Application state `stop`, `operation_state` 4129 (`program_loaded` 1 + `exception` 32 + `bootproject_valid` 4096). Log: `Exceptions`, CmpID 17, ErrorID 258: `*EXCEPTION* [<excpt>DivisionByZero</excpt>] occurred: App=[<app>Application</app>], Task=[<task>MainTask</task>]`, followed by `*SOURCEPOSITION* App=[...] area=<area>3</area>, offset=<off>42479</off>` (a position, not a POU name). The timestamps match UTC (download at 14:43 local = 13:43 in the log), but the DateTime carries no zone | GO |
| P5 | `online_app.reset(se.ResetOption.Warm)` / `(se.ResetOption.Cold)` through `with_executor`: no dialog, 0.25-0.75 s, returns None; state stays `stop`, the exception bit is cleared (4129 -> 4097); `start_stop_application start` runs the application again | GO |
| P6 | Warm: normal variables re-initialised (`diCounter` 0, `diDivisor` 1, `xFault` FALSE), `diRetain` 111 and `diPersistent` 222 kept. Cold: `diRetain` 0, `diPersistent` 222 kept. **Both remove every active force** (force bit 16 gone, forced list empty) | GO; the preview names the forces that are removed |
| P7 | No clock, time or date member on any interface of the online device | NO-GO: `sinceMinutes` dropped |
| P8 | Halted on a breakpoint set in the IDE: `application_state` = `ApplicationState.halt_on_bp`, `operation_state` 4097 | GO: `reset_application` refuses on `halt_on_bp` |

Consequences for the implementation:

- `read_device_log` reads through `ILoggerServiceHandler`; the wait loop uses `se.system.delay(10)` with a hard limit of 10 s.
- Severity mapping by name (`DebugMessages` debug, `Informations` info, `Warnings` warning, `Errors` error, `Exceptions` exception); filtering in TypeScript by that order.
- Markup in `Info` is removed for `text` (`<app>Application</app>` -> `Application`); the raw text is not returned.
- `timezoneKnown: false`, timestamp without `Z` (spec rule), with a note in the README that Control Win was seen to log UTC.
- Component names from `BeginGetComponentName`; an id without a name is returned as the number.
- `exceptionActive` = `operation_state & 32`.
- `reset_application` preview: the forces that will be removed (all of them).

### Decision rule

- First working route in the order A, B, C is used. Only one route is implemented.
- P1, P2 and P3 all fail: `read_device_log` is NO-GO, `reset_application` goes back to the
  deferred list, and 0.25.0 is not released.
- The log works but P5 fails: release `read_device_log` alone.
- Time box: stop route B after one working session without a readable entry.
- Route B is NO-GO when the service delivers its entries only through an event or callback that needs the primary thread to be free: the watcher is not rebuilt for this (pitfall 12). Polling is allowed with a hard limit of 10 s per call.
- P5: a modal question without a message key (not answerable through `system.prompt_answers`) makes `reset_application` NO-GO.
- P7 NO-GO: `sinceMinutes` is dropped from section 4.
- P8 without a distinct state: R6 is covered by a unit test only, named in the CHANGELOG.

## 4. `read_device_log`

Description (max. 150 characters): `Read PLC log entries (newest first), filtered by severity, component or text. Read-only.`

| Parameter | Type | Default | Meaning |
|---|---|---|---|
| `logger` | string | default logger | Logger name. An unknown name returns an error with the available names |
| `limit` | int 1-200 | 50 | Maximum entries returned after filtering |
| `minSeverity` | `debug` / `info` / `warning` / `error` / `exception` | `warning` | Lowest severity returned |
| `component` | string | - | Case-insensitive substring |
| `contains` | string | - | Case-insensitive substring of the text |

Result:

```json
{
  "target": "<gateway>/<node>",
  "logger": "PlcLog",
  "loggers": ["PlcLog"],
  "entries": [
    {
      "timestamp": "2026-01-01T12:00:00Z",
      "severity": "exception",
      "component": "CmpApp",
      "text": "..."
    }
  ],
  "returned": 1,
  "matched": 1,
  "truncated": false,
  "applicationState": "stop",
  "exceptionActive": true
}
```

Rules:

- Needs a connected device. With no connection, use the 0.24.0 "No connection" error text.
- Allowed under `--online-policy read-only`. No confirmation, no audit line.
- Return the timestamp as delivered by the PLC. If its time zone cannot be determined, omit
  the `Z` and set `timezoneKnown: false`. Never convert by guess.
- Zero matches is a success with `entries: []`. A failed read is always an error.
- Fields the chosen route does not deliver are omitted, not filled with placeholders.
- Log text is untrusted data. Say so in the workflow guide.

`get_application_state` also gets `exceptionActive`. When it is true, the answer points to
`read_device_log`.

## 5. `reset_application`

Description (max. 150 characters): `Reset the application (warm or cold). Stops it and re-initialises variables. Needs confirmation.`

### 5.1 Parameters

| Parameter | Type | Default | Meaning |
|---|---|---|---|
| `mode` | `warm` / `cold` | none, required | Reset type |
| `applicationName` | string | - | Same selection rule as in 0.24.0 (`Device/App2` or a unique name): several applications and no name means an error with the list |

The tool never starts the application. Use `start_stop_application` afterwards; it has its own
confirmation.

### 5.2 Effect shown in the preview

| Variables | Warm | Cold |
|---|---|---|
| Normal | re-initialised | re-initialised |
| `RETAIN` | kept | **lost** |
| `PERSISTENT` | kept | kept |

### 5.3 Safety

- Uses the existing gate: preview, then `confirm_online_action`, then audit log.
- The preview shows target, application, current state, mode, the effect from 5.2, that the
  application stops, and the number of active forces if it can be read.
- `--online-policy read-only` refuses it.
- State is checked again right before execution. If target or application changed since the
  preview, the action is refused.
- Halted on a breakpoint: refuse with an explanation. No forced kill in this version.
- `origin` is not in the enum, so the request fails at schema validation.
- After execution, read the state back and return `stateBefore`, `stateAfter` and
  `exceptionActive`. If the state cannot be read back, report the result as unknown, not as success.

## 6. Implementation notes

- New scripts: `src/scripts/read_device_log.py`, `src/scripts/reset_application.py`.
  IronPython 2.7, ASCII source, `emit_result()`, online calls through `with_executor(...)`.
- Filtering and limiting belong in the TypeScript layer as pure functions, so they can be unit
  tested and reused in a TwinCAT server. Python only delivers normalised entries.
- Route B is asynchronous: poll with a hard limit of 10 s per call. Every script runs on the
  primary thread in the current watcher, so a long wait freezes the IDE.
- Route B relies on undocumented services. Add a pitfall entry to `CLAUDE.md`, and return a clear
  "not available on this CODESYS version" error when a service is missing.

## 7. Acceptance tests

Live, on the test project, CODESYS Control Win V3 x64, SP20 P5.

| # | Test | Expected |
|---|---|---|
| D1 | Read the log with defaults on a healthy application | Success, newest first, warning or higher only |
| D2 | Trigger the fault, then `get_application_state` | `exceptionActive: true` with a pointer to `read_device_log` |
| D3 | `read_device_log` with `minSeverity: exception` | The fault from D2 is the first entry |
| D4 | `limit: 5` with `minSeverity: debug` | 5 entries, `truncated: true`, `matched` greater than 5 |
| D5 | Unknown logger name | Error listing the available loggers |
| D6 | Read with the runtime stopped | "No connection" error, no hint about a wrong password |
| D7 | Log text with accented characters | Text arrives unchanged |
| R1 | Warm reset after D2, then start | Preview, one confirmation, exception cleared, application runs once the fault trigger is FALSE |
| R2 | Warm reset with known values | Normal re-initialised, retain and persistent kept |
| R3 | Cold reset with known values | Retain lost, persistent kept |
| R4 | Reject the confirmation in the client prompt | Nothing changes on the PLC and no audit `start` line is written (a rejected prompt never reaches the server; the audit log records only refusals by the server: expired code, other summary, `GATE_REFUSED`) |
| R5 | Reset under `--online-policy read-only` | Refused; `read_device_log` still works |
| R6 | Reset while halted on a breakpoint | Refused with an explanation |
| R7 | `mode: origin` | Schema validation error |
| R8 | Two applications, no `applicationName` given | Error with the list, nothing reset |

Unit tests without CODESYS: severity order, filters, limit and `truncated`, timestamp handling,
preview text for both modes, refusal under `read-only`.

### 7.1 Acceptance results (2026-12-29, SP20 P5, local Control Win)

| # | Result |
|---|---|
| D1 | Pass: 6 entries, warning and higher, newest first |
| D2 | Pass: state `stop`, `Exception active: yes` with the pointer |
| D3 | Pass: `*EXCEPTION* [DivisionByZero] occurred: App=[Application], Task=[MainTask]` first (with the `*SOURCEPOSITION*` entry of the same time) |
| D4 | Pass: 5 of 190, truncated |
| D5 | Pass: "Unknown logger 'NoSuchLog'. Loggers on the PLC: PlcLog, .Audit.log." |
| D6 | Pass after a change: the IDE logs out by itself when the runtime stops, so the first answer was a bare "Not logged in"; the text now says the connection was lost (runtime stopped?). No password hint. `connect_to_device` then holds on the "No connection to the device" dialog with the 0.24.0 explanation |
| D7 | Unit test only (no `CmpLog` in the test project) |
| R1 | Pass: preview, confirmation, exception cleared, runs after `start` |
| R2 | Pass: `diCounter` 0, `xFault` FALSE, `diRetain` 111, `diPersistent` 222 |
| R3 | Pass: `diRetain` 0, `diPersistent` 222; audit `start` / `done` |
| R4 | Claude Code 2.1.358, `client prompt on confirm_online_action: on`, `tools/list` carries `_meta["anthropic/requiresUserInteraction"]: true` (Boolean). R4a, auto mode without a rule: no prompt (three runs: two cold resets, one write `xFault` FALSE -> FALSE). R4b, `permissions.ask: ["mcp__codesys__confirm_online_action"]` in the user settings, new session, auto mode: the prompt appeared before the write. So the rejection itself was not run; the `ask` rule is the recommendation (README, CLAUDE.md pitfall 39) |
| R5 | Unit test only: `reset_application` goes through `runGated`, which refuses under `read-only` like every gated tool (live-tested in 0.21.0) |
| R6 | Pass: "Refused: the application is halted on a breakpoint ... Nothing was changed." |
| R7 | Schema: `mode` is `z.enum(['warm', 'cold'])` (unit test) |
| R8 | Pass: "The project has 3 applications: ... Pass applicationName" |

## 8. Release checklist

1. Probe results recorded in section 3.
2. `pwsh dev/check-scripts.ps1`, `npm run build`, `npm test`.
3. D1-D7 and R1-R8 passed. Any test covered only by a unit test is named in the CHANGELOG.
4. README, `CLAUDE.md`, `dev/SMOKE_TEST.md` and the workflow guide updated: on a fault, read the
   log first, fix the cause, and reset only after that.
5. No real project names or data in code, tests or docs.
6. `package.json` and CHANGELOG set to 0.25.0, release commit, fast-forward merge to `main`,
   annotated tag `v0.25.0`, push `main` and the tag to `mine`, check that the GitHub Release
   exists, delete the feature branch.
7. README gets a short status note: feature complete for its planned scope, no new features
   scheduled, SP21+ persistent mode not supported.
