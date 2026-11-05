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

## Notes

- `connect_to_device` is known to fail with `Stack empty` after enabling
  simulation through the scripting API — see README's troubleshooting
  section. Workaround: click `Online -> Login` once in the IDE per session.
- After step 6 fails for any reason, do not proceed past step 7.
