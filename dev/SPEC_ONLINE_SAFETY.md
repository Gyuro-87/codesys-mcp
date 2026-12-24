# Spec: online safety - write / force separation, confirmation gate, audit log (0.20.0 - 0.21.0)

Status: **closed 2026-12-24.** Reviewed 2026-12-24 (D1-D6 approved as proposed, see the last section). Step 1: **released in 0.20.0** (probes F1-F6 in 2.3, acceptance W1-W9 in 2.4). Step 2: **released in 0.21.0** (probes G1-G5 and acceptance S1-S11 in 3.7 / 3.8), follow-up **released in 0.22.0** (`confirm_online_action`, gateway-bound trusted targets; acceptance S1-S14 in 3.9). Open items are in the CLAUDE.md backlog.
Target: CODESYS V3.5 SP20 Patch 5. Based on 0.18.0; starts after the 0.19.0 release.

## 0. Findings in the current code

| # | Finding | Where | Effect |
|---|---|---|---|
| P1 | `write_variable` never writes, it **forces** (`set_prepared_value` + `force_prepared_values`), and no tool can release a force | `write_variable.py` | Every "written" variable stays frozen on the PLC, against the program and the visualization |
| P2 | `force_prepared_values()` commits **all** prepared values, also those the user prepared in the IDE | `write_variable.py` | A tool call can apply values nobody asked it to apply |
| P3 | With several nodes on the gateway and no name match, `connect_to_device` takes the **first** one | `resolve_device_address` in `ensure_online_connection.py` | The session can end up on the wrong PLC |
| P4 | `download_to_device` always creates a boot application; the reply does not say so | `download_to_device.py` | The change silently survives a power cycle |
| P5 | Start, stop, write and download run at once; the reply does not name the target device | `server.ts` | No chance to notice a wrong target, no trace afterwards |
| P6 | README says `write_variable` forces, the backlog in CLAUDE.md calls it "transient" | docs | Contradiction |
| P7 | `connect_to_device` with `ipAddress` accepts the single scan node even if it is not the requested IP; with several nodes only the name decides (found after 0.20.0) | `choose_scan_node` in `ensure_online_connection.py` | The session can end up on another PLC than the requested IP. The choice must be checked against the requested IP (probe G4) |

P1 also affects earlier live tests: a variable set with `write_variable` was forced, so an element that should change it
(slider, input field) could not. Release all forces on the test runtime before the next smoke test.

## 1. Delivery plan

| Step | Version | Content | Risk |
|---|---|---|---|
| 1 | 0.20.0 | Real write, force / release / list tools, no silent node choice (P1-P3, P6) | Medium: documented API, behaviour change |
| 2 | 0.21.0 | Confirmation gate, policy, audit log, node choice checked against the IP (P4, P5, P7) | Medium: touches every online mutator |

Step 1 comes first because a gate in front of a tool that does something else than its name would only confirm the wrong
thing. Each step is its own release with the usual checks and a live smoke, on the local CODESYS Control Win V3 x64 and
a test project only.

Out of scope: application reset (warm / cold / origin) and other new physical actions, user management on the PLC,
functional safety. **This is a guard against mistakes, not a safety function.** It does not replace an emergency stop, a
risk assessment or the access rights of the device.

## Step 1 (0.20.0): write and force

### 2.1 Tools

| Tool | Change | Content |
|---|---|---|
| `write_variable` | changed | Writes once (`write_prepared_values`); the program may overwrite it. Either `variablePath` + `value`, or `values: [{variablePath, value}]` (1..50) |
| `force_variable` | new | Holds `values: [{variablePath, value}]` until released |
| `release_force` | new | `variablePaths`, or `all: true`; `restore: true` puts the value from before the force back (default false) |
| `list_forced_variables` | new, read-only | Every forced expression of the application with its current value, also those forced in the IDE |

`get_application_state` also shows the number of forced variables.

### 2.2 Behaviour

1. **Foreign prepared values.** If the application has prepared values the call did not set, it is refused and lists
   them. They belong to the user; the tool neither commits nor clears them.
2. **Forced variable.** `write_variable` on a forced variable is refused with a pointer to `release_force`.
3. **All or nothing before the commit.** Every path is read and every value is prepared first. If one fails, the values
   prepared by this call are cleared and nothing is written.
4. **Read back.** The reply shows old value, requested value and value read back per variable. For a write, a difference
   is a note, not an error: the program may have written the variable since. For a force it is an error.
5. **Force check.** After a force or release, the list of forced expressions is read again and compared with the plan.
6. `disconnect_from_device` and `shutdown_codesys` name the variables that are still forced. They do not release them.
   (Probe F5: a script logout with active forces asks no question on SP20 P5; the forces stay on the PLC.)
7. **Node choice (P3).** Several nodes and no clear match: refused, with the list of nodes (name, address). New
   parameter `nodeAddress` on `connect_to_device` to choose one.
8. Paths and values travel as base64 JSON instead of being pasted into the script text.

### 2.3 Probes

| # | Question | If not |
|---|---|---|
| F1 | Does `write_prepared_values()` write without forcing, through `with_executor`? | Stop, no release |
| F2 | Are foreign prepared values visible in `get_prepared_expressions()`, and can one of our own be cleared without touching them? | Refuse whenever any prepared value exists before the call |
| F3 | Release of single variables: `set_unforce_value` followed by which commit call? What do `UNFORCE` and `UNFORCE_RESTORE` leave behind? | Only `all: true` (`unforce_all_values`) |
| F4 | In what form does `get_forced_expressions()` return paths (with or without the application name, array index, case)? | Normalise before comparing |
| F5 | Logout with active forces from a script: modal dialog, and what happens to the forces? | Refuse the disconnect until they are released, or the caller accepts them with `keepForces: true` |
| F6 | Do forces survive online change, full download, application stop and CODESYS exit? | Document the result |

**Results (2026-12-24, SP20 P5, CODESYS Control Win V3 x64 on 127.0.0.1, test project; every call through
`with_executor`):**

- **F1: pass.** `set_prepared_value(expr, value)` + `write_prepared_values()` writes once: a counter set to 1000 counted
  on from there (1026, 1112), `get_forced_expressions()` stayed empty, `operation_state` without bit 16, and the prepared
  value was gone after the write.
- **F2: pass.** Prepared values persist between script calls (they live in the IDE session) and
  `get_prepared_expressions()` lists them; `get_prepared_value(expr)` returns a typed literal (`'INT#77'`) or `None`.
  An own prepared value is cleared with `set_prepared_value(expr, '')` or `None`; a foreign one stays untouched.
  `write_prepared_values()` / `force_prepared_values()` commit **all** prepared values, so 2.2/1 stays: refuse when a
  foreign one exists.
- **F3: pass, commit = `force_prepared_values()`.** Single release: `set_unforce_value(expr, restore)` puts
  `'<Unforce>'` / `'<Unforce and restore>'` (= `scriptengine.online.UNFORCE` / `UNFORCE_RESTORE`) into the prepared
  values; **`force_prepared_values()` commits it**. `write_prepared_values()` with such an entry raises "Error in the
  application." and leaves the entry prepared, so on any failure the own prepared entries must be cleared. Without
  restore the program takes over from the forced value (counter forced to 5 went on from 5); with restore the value from
  before the force comes back (11 -> forced 8 -> 11). `unforce_all_values()` releases everything without restore.
- **F4: pass, no normalisation needed beyond case.** `get_forced_expressions()` returns the declared spelling without
  the application name, with the index as given: `plc_prg.iheld` came back as `PLC_PRG.iHeld`, `PLC_PRG.aArr[1]` as is.
  Compare case-insensitively. A force sets bit 16 (`force_active`) in `operation_state` (4097 -> 4113).
- **F5: no dialog.** `logout()` from a script with active forces returned at once, no modal question; the forces stay
  on the PLC and are listed again after the next login. The first reads right after a login may fail with
  "Not logged in" (transient, fine one second later). So 2.2/6 stands: `disconnect_from_device` names the forced
  variables and does not release them; no `keepForces` parameter is needed.
- **F6: depends on the action.** Forces survive application stop / start, logout / login and CODESYS exit (forced value
  still in place after a restart of the IDE and a new login). **An online change and a full download remove all
  forces** (no question; after the online change the variable kept its last forced value, after the full download it
  was reinitialised). `download_to_device` should name the forces it is about to remove (step 2 preview; step 1: note
  in the reply).

### 2.4 Acceptance

| # | Check | Expected |
|---|---|---|
| W1 | Write a counter that the program increments | Counts on from the written value; `list_forced_variables` is empty |
| W2 | Force the same counter, then release it | Stands still, then counts again |
| W3 | Write three variables in one call, one path is wrong | Error, none of the three changed, nothing left prepared |
| W4 | Prepare a value by hand in the IDE, then write another variable | Refused, names the prepared variable, which stays prepared |
| W5 | Force one variable in the IDE and one with the tool | Both listed; releasing the tool's one leaves the other |
| W6 | Write a forced variable | Refused, points to `release_force` |
| W7 | Release with and without `restore` | As found in F3 |
| W8 | Disconnect with an active force | No blocking dialog, the forced variable is named |
| W9 | WebVisu: drag a slider whose variable was set with `write_variable` | The slider moves and the variable follows |

W9 repeats the open part of N5 in `SPEC_VISU_ELEMENTS.md`.

**Results (2026-12-24, SP20 P5, Control Win V3 x64 on 127.0.0.1, test project, the real MCP tools): all pass.**

| # | Result |
|---|---|
| (connect) | The gateway scan found two nodes (the local runtime and a Raspberry Pi on the network): refused with the node list (2.2/7), then `nodeAddress` picked the local one |
| W1 | Counter written to 1000000, counts on (reply note "differs": the program wrote it since); nothing forced |
| W2 | Forced to 500, stands still; released, counts on from 500 |
| W3 | Bad path: "Cannot read", nothing changed. Also an invalid literal (`abc` for INT): CODESYS refuses it while preparing, the value prepared before it was cleared |
| W4 | Value prepared by hand in the IDE: write refused naming `PLC_PRG.iC = INT#77`, which stayed prepared |
| W5 | IDE force and tool force both listed; releasing the tool's one left the IDE one. **Finding:** the IDE force is listed as `iD` (no scope), not readable by that name; fixed by `ov_match` (an unscoped entry matches every path ending in `.iD`): a write to `PLC_PRG.iD` is refused "(listed as 'iD')", `release_force` with the full path releases it (verified), `all` + `restore` is refused for unscoped entries |
| W6 | Write of a forced variable refused, nothing changed |
| W7 | Restore 8 -> 11, without restore 42 stays; with several forces in a row the restore goes back to the value before the first one. **Finding:** the restored (and sometimes the forced) value arrives after the 0.3 s read back; the read back now waits up to 2 s |
| W8 | Disconnect with an active force: no dialog, the forced variable named; still forced after the next login |
| W9 | WebVisu: slider at the written 40, dragged by hand to about 75, `read_variable` 73; nothing forced |

End state: `release_force` of every force, `list_forced_variables` 0, application stopped, logged out.

## Step 2 (0.21.0): confirmation gate and audit log

### 3.1 Gated tools

| Gated | Not gated |
|---|---|
| `write_variable`, `force_variable`, `release_force`, `start_stop_application`, `download_to_device` | Reading and monitoring, `list_forced_variables`, `connect_to_device` (login with `Keep`, changes no code), `disconnect_from_device`, `set_simulation_mode`, everything offline |

`release_force` is gated because the program takes the variable over at once, which can move something.

### 3.2 Two calls: preview, then confirm

1. The call without `confirm` **changes nothing**. It returns the preview and a code:

```
PREVIEW - nothing was changed.
Target:  Device "PLC_1", node 0301.10F7, application "Application", state run, simulation: no
Action:  write_variable
         GVL.rSetpoint   20.0 -> 45.0
Forced variables on the target: 1 (GVL.xPump)
To run it, repeat the call with the same parameters and confirm: "7K4Q".  Valid for 5 minutes, one use.
```

2. The same call with `confirm: "7K4Q"` runs the action.

A plain `confirm: true` is not used: a model can set it in the first call, and nobody ever sees the preview. The code
exists only after a preview, so the target and the old values always appear in the conversation first.

The code is bound to the tool, the parameters and the target. It is refused, with a new preview, when

- a parameter differs, it is older than 5 minutes, or it was used before;
- the target changed (device, node address, application, simulation mode). The script compares the target again right
  before the action, not only the server;
- the application state changed since the preview (for example run -> stop).

A changed *value* does not void the code, because process values change all the time; the reply shows the value found.

Preview content per tool:

- `start_stop_application`: state now and after.
- `download_to_device`: mode, whether the application will stop, that a **boot application** is created, and the
  forces the download will remove (an online change and a full download remove all of them, F6). New parameter
  `createBootApplication` (default true, as today).
- `release_force`: every variable that would be released, marked if it is not from this session.
- Simulation mode that cannot be read is shown as `unknown` and treated as a real PLC (pitfall 11).

### 3.3 Policy (set by the person who starts the server)

`--online-policy <policy>`, or env `CODESYS_ONLINE_POLICY`:

| Policy | Effect |
|---|---|
| `read-only` | Gated tools are refused |
| `confirm` (default) | Two calls as in 3.2 |

`--trusted-target <node address>` (repeatable): on these targets the action runs in one call. Meant for the local test
runtime. The reply and the audit log still name the target. No tool can change the policy or the list; both are shown by
`get_codesys_status`.

### 3.4 What the gate cannot do

The same model can request the preview and send the code. The gate makes the action visible and catches a wrong target,
but **the decision of a person comes from the MCP client**: gated tools must stay on "ask" there and not on "always
allow". To support that, gated tools get the MCP annotation `destructiveHint: true`, reading tools `readOnlyHint: true`.
README explains the setting. `eval_python` (`--enable-eval`) bypasses the gate; it is for development only, and with
`read-only` the server refuses to start with it.

### 3.5 Audit log

`<projectDir>/<projectName>.online-audit.jsonl`, one JSON object per line, append only:

- fields: `time` (ISO with offset), `phase` (`start` / `done` / `failed` / `refused`), `id` (joins the lines of one
  action), `tool`, `target`, `parameters`, `before`, `after`, `trusted`, `serverVersion`, `error`;
- `start` is written **before** the action. If it cannot be written, the action does not run;
- a `start` without `done` or `failed` means that the outcome is unknown (timeout, crash);
- previews are not logged. Credentials are never logged; written values are, and README says so;
- no rotation in this version. README recommends adding the file to `.gitignore`.

### 3.6 Structure

`src/online/gate.ts` (codes, binding, expiry, policy) and `src/online/audit.ts` do not import anything specific to
CODESYS: they get the target as a plain object. They can be taken over by the TwinCAT MCP as they are. The CODESYS part
is one helper, `_online_target.py`, that reads the target and compares it before the action.

### 3.7 Probes

| # | Question | If not |
|---|---|---|
| G1 | Which stable values identify the target (device name, node address, application GUID) without a login? | Require `connect_to_device` before a preview |
| G2 | Is the simulation mode readable on Control Win and Control RPi descriptors? | `unknown`, see 3.2 |
| G3 | Does Claude Code show `destructiveHint` tools with a prompt, and does a saved "always allow" override it? | README names the exact permission setting |
| G4 | Can the IP be derived from the node address or the scan data (e.g. the end of the node address = the last bytes of the IP), so that the chosen node can be checked against the requested IP (P7)? | `connect_to_device` with `ipAddress` fails with the node list and asks for `nodeAddress` whenever the node cannot be matched to the IP |
| G5 | Download preview without a login (e.g. empty PLC): what can be read? | What cannot be read is shown as `unknown`. The preview never logs in by itself; the other gated tools need a login |

**Results (2026-12-24, SP20 P5; read-only probes, no login, no download; a test project with Control Win V3
x64, a throwaway project with Control for Raspberry Pi SL 4.14.0.0; the gateway scan also listed a Raspberry Pi on the
network, which was not connected to):**

- **G1: identifiable offline.** Without a login a script reads: project path; device name, device GUID,
  `get_device_identification()` (`type=4096, Id='0000 0004', Version='3.5.20.50'`), `get_address()` (node address,
  `'0001'`; empty before the first connect), `get_gateway()` (GUID; gateway `Gateway-1`, `config_params`
  `{0: 'localhost', 1: 1217}`); application name and GUID; `get_simulation_mode()`. The gateway scan gives per node
  `device_name` (host name), `type_name`, `vendor_name`, `device_id` and `address`. The scan `device_id` encodes the
  version as an integer: `Id='4', Version='50664498'` = `0x03051432` = 3.5.20.50, the same device as the project
  (type 4096, id 4); the Raspberry Pi answered `type=4102, Id='16', Version='68091904'` (`0x040F0000` = 4.15.0.0). So
  a node can be checked against the project device (type and id) before a login. No runtime identity beyond the scan
  is readable without a login.
- **G2: readable on both.** The getter is `get_simulation_mode()` (there is no `is_simulation_mode`; pitfall 11 came
  from probing that name). Control Win V3 x64: `False`. Control for Raspberry Pi SL: `False`, after
  `set_simulation_mode(True)` `True`, back `False`. A value that cannot be read stays `unknown` (3.2).
- **G3: Claude Code ignores `destructiveHint`.** Per the Claude Code docs, `readOnlyHint` only lets read-only calls run
  in parallel and `destructiveHint` / `openWorldHint` are not used for permissions. What forces a prompt: (a) an `ask`
  rule in the settings, e.g. `"ask": ["mcp__codesys__write_variable", ...]` - rules are evaluated deny, then ask, then
  allow, and an ask rule prompts even when an allow rule also matches; (b) a tool marked by the server with
  `_meta["anthropic/requiresUserInteraction"]: true`, which prompts on every call, also in `auto` and
  `bypassPermissions` mode, without a "don't ask again" option. The annotations are still set (other clients use them).
- **G4: the IP cannot be derived from the node address.** The local runtime behind the `localhost` gateway has node
  `0001` (no IP in it). A UDP node holds only the host part of the IP under the subnet mask plus driver bits: the
  Raspberry Pi at 192.0.2.50/24 is `0301.1032` (low byte `0x32` = 50, `0x10` is not the third byte), the example in
  CLAUDE.md 192.0.2.247 is `0301.10F7` (`0xF7` = 247, `0x10` is not the third byte). The mask is known only to the gateway,
  so a match of the last byte is a hint, not a proof. Consequence (P7): `connect_to_device` with `ipAddress` and without
  `nodeAddress` fails with the node list (name, type, address, and a mark where the last byte matches the IP), also when
  the scan finds a single node (it is not necessarily the requested IP). In addition the chosen node's scan `device_id` (type, id) must match the project
  device; a mismatch is an error (a Control Win project never logs in to a Raspberry Pi).
- **G5: without a login almost nothing is known.** `create_online_application` works; `is_logged_in = False`,
  `application_state` and `operation_state` are `none`, `get_forced_expressions()` and `get_prepared_expressions()`
  return **empty lists** (not an error, so "no forces" cannot be told from "unknown" without a login), `read_value`
  raises "Application not logged in." The download preview without a login therefore shows the offline target (G1) and
  `state: unknown`, `forces: unknown`, and for `mode=auto` "online change if possible, else full download". It never
  logs in by itself; the other gated tools refuse without a login.

### 3.8 Acceptance

| # | Check | Expected |
|---|---|---|
| S1 | Each gated tool without `confirm` | Preview only, PLC unchanged, no audit line |
| S2 | Repeat with the code | Runs; `start` and `done` in the log |
| S3 | Code with another value, reused, expired, from another tool | Refused, new preview, PLC unchanged |
| S4 | Preview in simulation, switch to the real runtime, then confirm | Refused because of the target |
| S5 | Preview while running, stop in the IDE, then confirm | Refused because of the state |
| S6 | `read-only` | Gated tools refused, reading works |
| S7 | Trusted local target | One call, logged with `trusted: true` |
| S8 | Audit file read-only | Action refused, PLC unchanged |
| S9 | Kill CODESYS during a download | `start` without `done`; the next status call mentions it |
| S10 | Search the log for the password after a login with credentials | Not found |

Unit tests: code binding, expiry and single use, policy, audit format and write failure.

#### Results (0.21.0, SP20 P5, CODESYS Control Win V3 x64, node 0001)

All passed with the real MCP tools on a test project; at the end nothing was forced.

| # | Result |
|---|---|
| S1 | Five previews, `iHeld` unchanged (INT#11), no audit file. `release_force` with nothing forced still gave a code: changed to a reply without a code |
| S2 | Write 11 -> 22, force `iA` 7, release with restore (7 -> 0), stop, start, download: `start` + `done` each |
| S3 | Used code: "unknown or was used before"; other value: "parameters differ"; write code to `force_variable`: "belongs to write_variable"; after 5 min 15 s: "expired". Each with a new preview |
| S4 | Download preview in simulation (no login: node `0000`, gateway unreadable, state / forces `unknown`), simulation off, confirm: refused, first difference `deviceType` (simulation reports type 4097, id `0000 000a`) |
| S5 | Application stopped in the IDE between preview and confirm: "application state changed since the preview: run -> stop". The same refusal came earlier for a download code issued before a confirmed stop |
| S6 | All five gated tools refused at once; reading works; `eval_python` absent; `--enable-eval` + `read-only` and an unknown policy stop the start with FATAL |
| S7 | One call, `Trusted target (node 0001)` line, `trusted: true` in `start` and `done` |
| S8 | Read-only audit file: `EPERM`, refused, `iHeld` unchanged |
| S9 | CODESYS killed 0.16 s after the download `start` line: status and, after the relaunch, `get_application_state` list it. The call itself waited for its 120 s timeout (pending commands are not failed on process exit; backlog). The application was still running; a new download ran clean |
| S10 | The device password is not in the 20-line file, neither plain nor base64; no `password` key |
| S11 | With the local runtime down the scan held only a Raspberry Pi: `ipAddress="127.0.0.1"` alone was refused with the list (0.20.0 would have taken that single node: P7 live). `nodeAddress="0001"` not in the scan: refused. With both nodes up: refused with the list; `0001` connected |

The device-kind check against the Raspberry Pi node was not run live (a failure would log in to it); the unit test covers it.

### 3.9 Follow-up (0.22.0)

Changes after the 0.21.0 release:

1. **`confirm_online_action(code, summary)`** replaces the `confirm` parameter. A gated tool answers on an untrusted
   target with a preview, a code and a one-line summary written by the server (`<gateway>/<node> "<device>": <action>
   <path> <old> -> <new>, ...`). The gate stores the whole call with the code; the confirmation runs that, after a
   character-exact summary match. Only `confirm_online_action` carries `requiresUserInteraction`, so the user sees one
   prompt per action with the summary in it. Refused under `read-only`.
2. **`--trusted-target <gateway>/<node>`.** Probe (SP20 P5): a gateway has `name`, `guid` and `config_params`
   `{0: 'localhost', 1: 1217}`; the GUID of the default `Gateway-1` (`52fb7373-...`) is the stock one and survives an
   address change, the name is free text. Neither tells where the gateway is; node `0001` is the local runtime of
   whatever host the gateway points at. So the target record carries `gatewayAddress`; a name-only entry is trusted
   only with a loopback host on port 1217 (another port may be a tunnel), anything else needs
   `<gateway>@<host>:<port>/<node>`. A node alone is a start-up error.
3. **Device kind with the saved address** (no `ipAddress` / `nodeAddress`, not in simulation): the saved node is
   looked up in the scan; another kind is an error before the login, an unknown kind or a missing node a warning.
4. **`superseded`**: a later success of the same tool on the same target closes unfinished `start` lines with an
   appended line; write / force / release only if every old variable is touched (`release_force all` covers all
   releases).
5. **CODESYS death** fails the pending call at once (exit event or 5 s health check); the gated action stays open.
6. Real network data replaced by 192.0.2.x examples (history not rewritten).
7. After review: the download summary names whether the application stops and is restarted; `superseded` compares
   `gatewayAddress` when both lines have it; control characters in paths and values are refused, and become spaces
   in a value read from the PLC. Live: a full download on Gateway-1/0001 showed `stops: yes, restarted afterwards:
   yes` in the one permission prompt, and the reply confirmed `run -> run (restarted after the download)`.

#### Results (0.22.0, SP20 P5, CODESYS Control Win V3 x64, Gateway-1/0001)

All passed on test projects with the real MCP tools; at the end nothing was forced and the trusted targets were
`none`.

| # | Result |
|---|---|
| S1 | Four previews with code and summary, no audit line, `iHeld` unchanged; `release_force(all)` with nothing forced: no code |
| S2 | Write, force, release with restore, stop, download, start confirmed: `start` + `done` each. A download code issued before the confirmed stop was refused for the state and replaced |
| S3 | Used code: unknown; one character changed in the summary: refused, new preview with the stored value (33, not the typed 34); another action's summary: refused; a code tried 5 min 10 s after its preview, with another code issued meanwhile: `expired` (after the prune fix below), new preview |
| S4 | Download preview in simulation (`?/0000`), simulation off, confirm: refused, `deviceType` changed |
| S5 | Stopped in the IDE between preview and confirmation: refused, `run -> stop` |
| S6 | All five gated tools and `confirm_online_action` refused; reading works; `eval_python` absent |
| S7 | `Gateway-1/0001`: one call, `trusted: true`, `gatewayAddress` `localhost:1217`; `--trusted-target 0001`: FATAL with explanation |
| S8 | Read-only audit file: `EPERM`, refused, `iHeld` unchanged |
| S9 | Kill 2.2 s after the download `start` line (by PID; the application was left in STOP, so the download was running): status listed it, no `done` / `failed`; no recovery dialog after the relaunch; the clean download wrote `superseded` for this and the earlier killed download (0.21.0 S9 line too), status clean |
| S10 | Password neither plain nor base64 in the 48-line file |
| S11 | `ipAddress` alone: error with both nodes; `nodeAddress` not in the scan: error |
| S12 | Untrusted: exactly one prompt, on `confirm_online_action`, with the summary. Trusted: no prompt |
| S13 | Raspberry Pi project with `nodeAddress="0001"` and with the saved address `0001`: both errors naming the Control Win node, `Logged In: False` |
| S14 | Kill -> error 1.5 s (exit event; an earlier run without the 2 s wait: 2.8 s via the health check) instead of 120 s |

Found during the tests: an expired code was reported as unknown once another code had been issued (prune removed
it); expired codes are now kept one more TTL.

## Decisions for review

| # | Question | Proposal |
|---|---|---|
| D1 | `confirm: true`, or a one-time code? | Code: a boolean can be set without a preview |
| D2 | `write_variable` changes from forcing to writing | Yes, with a clear CHANGELOG note; who needs the old effect uses `force_variable` |
| D3 | Default policy | `confirm`; only targets given with `--trusted-target` run in one call |
| D4 | Place of the audit log | Next to the project file |
| D5 | Boot application on download | Keep creating it, but show it in the preview and make it optional |
| D6 | Reset (warm / cold / origin) | Later, as its own small step on top of the gate |
