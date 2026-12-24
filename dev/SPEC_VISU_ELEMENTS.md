# Spec: visualization elements and input action editing (0.18.0 - 0.19.0)

Status: **closed.** Step 1 released in 0.18.0, step 2 in 0.19.0 (2026-12-24). Reviewed 2026-12-24 (decisions in the last section). Step 1: **done 2026-12-24** (probes E1-E4 and
smoke N1-N9 in 1.4 / 1.5, live on SP20 P5 with CODESYS Control Win V3 x64). Step 2: **done 2026-12-24, released in 0.19.0** (probes A1-A5 GO
in 2.3, smoke R1-R7 in 2.4).
Target: CODESYS V3.5 SP20 Patch 5. Based on 0.17.0.

## 0. Delivery plan

| Step | Version | Content | Risk |
|---|---|---|---|
| 1 | 0.18.0 | New element types: meters, bar display, slider, spin box | Low to medium: known template route, two code changes |
| 2 | 0.19.0 | `removeActions` in `update_visu_elements` (remove and edit input actions) | High: undocumented API, **probe first** |

Each step is its own release: README, CHANGELOG, `dev/SMOKE_TEST.md` section, `check-scripts.ps1`, `npm test`,
live smoke on SP20 P5 with CODESYS Control Win V3 x64. Probes run through `eval_python` on a test project only and end
in a written go/no-go note in this file. The steps are independent: a no-go in step 2 does not hold back step 1.

No new tool is added; the existing visualization tools get new types and one new parameter.

Out of scope: Table, Tabs, Trend, Trace, Histogram, alarm elements, date / time elements, static colors and fonts,
color areas of meter and bar (a growable list, not a fixed property path).

## Step 1 (0.18.0): new element types

### 1.1 Types

| Type | Toolbox element |
|---|---|
| `Meter90`, `Meter180`, `Meter360` | the three meter variants |
| `BarDisplay` | Bar Display |
| `Slider` | Slider |
| `SpinBox` | Spin Box (spin control) |

Usage does not change: `add_visu_elements` with `type`, the position shortcuts and `props`.
`list_visu_element_types(type)` shows the exact property paths, which come from the generated catalog.
No new shortcuts: the bound variable is set through `props`.

Illustrative call (the paths are confirmed by the catalog):

```json
{ "type": "BarDisplay", "name": "barLevel", "x": 20, "y": 20, "width": 200, "height": 60,
  "props": { "Value": "GVL.rLevel", "Scale.Scale start": 0, "Scale.Scale end": 100 } }
```

### 1.2 Template preparation (manual, once, in the IDE)

1. Test project with an **installed** device (CODESYS Control Win V3 x64). With an uninstalled device many paths are
   missing from the catalog (pitfall 17).
2. Run `dev/visu-catalog-gen.py` (Tools > Scripting > Execute Script File). Without a `VIS_Templates` in the project it
   imports the bundled one and stops.
3. Add the six elements to `VIS_Templates` with toolbox defaults and no variables. Element names: `TPL_Meter90`,
   `TPL_Meter180`, `TPL_Meter360`, `TPL_BarDisplay`, `TPL_Slider`, `TPL_SpinBox`.
4. Run `dev/visu-probe-elements.py` (probes E1-E3, A1, read part of A2) and review its JSON.
5. Run `dev/visu-catalog-gen.py` again: it adds the `TPL_` types to the catalog, leaves the other entries alone and
   refreshes `visu_templates.export`.

The export must hold no user or project name.

### 1.3 Code changes

**a) Template lookup by element name.** `vu_template_copy` takes the first template element with the requested
`TypeName`. If the meter variants share one `TypeName`, all three would become the same meter. New types are
looked up by element name (`TPL_...`); the existing four keep the `TypeName` lookup. The generator keys its type names
the same way, because it currently skips a second element that maps to the same type name.

**b) Named templates are not sanitized.** `vu_sanitize_template_copy` clears every non-empty string in a property that
accepts an expression. For the existing types this is right. The new ones may hold literals there (scale limits `0` and
`100`, a printf format `%d`), and clearing them would break the element. The `TPL_` templates contain toolbox defaults
only, so they are copied unchanged; the generator refuses a `TPL_` element that refers to a variable. (The draft wanted
to keep numeric literals only; that would have lost the format strings.)

**c) Reading back.** `get_visualization` and the source mirror report the new type names. Variants that share one
`TypeName` are told apart by the CODESYS element name; if that is the same too, they are reported as `Meter`.

**d) Property values.** A number given for an expression property is written as its literal (`0` -> `'0'`). Updates check
a path against every type that has it, because the same path can be an integer on one type and an expression on another.

### 1.4 Probes

| # | Question | If not |
|---|---|---|
| E1 | `TypeName` of the six elements; do variants share one, and which member tells them apart? | Report `Meter` when reading |
| E2 | How are scale limits, divisions and interval stored (int, string, expression)? Do both a constant and a variable work through `set_property`? | Constant only, or a `VU_LAZY_MEMBERS` entry |
| E3 | Which paths does the tree walk miss (`VisibleIf`, group nodes without text)? | Add to `VU_TYPE_EXTRA_PATHS` and the generator |
| E4 | Does the import work in a project whose visualization libraries do not yet include the one for the element? | Clear error that names the missing library |

An element that fails its probe is left out of the release; the others ship.

**Results (2026-12-24, SP20 P5, CODESYS Control Win V3 x64, `dev/visu-probe-elements.py` + SpinBox tree probe):**

- **E1:** every element has its own `TypeName`, the meter variants too: `VisuFbElemMeter90`, `VisuFbElemMeter180`,
  `VisuFbElemMeter360`, `VisuFbElemBarDisplayImage`, `VisuFbElemSlider`, `VisuFbElemSpinControl` (`ElementName`:
  `Meter90`, `Meter180`, `Meter360`, `BarDisplayImage`, `Slider`, `SpinControl`). No `Meter` fallback needed; the
  lookup by element name (1.3 a) stays, it costs nothing.
- **E2, meter / bar / slider:** `Scale.Scale start`, `Scale.Scale end`, `Scale.Main scale`, `Scale.Subscale` are `Single`
  constants, not expressions: they cannot be bound to a variable. N6 applies to the spin box only. Write them as numbers:
  a string such as `'100.0'` is parsed with the IDE culture (decimal comma on a Hungarian system), becomes 0 and opens
  the modal "scale start value must not be greater or equal than the scale end value".
  A Python float is converted the same way (`150.5` opened the dialog too), so the value must be passed as
  `System.Single`. **Done:** catalog kind `number` (`kind_of` / `vu_value` know `Single` and `Double`; before, a `Single`
  was `complex` and could not be written), `vu_set_props` writes `System.Single`, and start >= end is refused before
  writing (`validateScale` in `src/visu.ts` when both values are known, `vu_scale_order` in the script against the
  current values, also in `dryRun`); when both change, the order of the two writes avoids an intermediate start >= end.
  Live-verified on meter, bar and slider copies (decimals, 0..100 -> -50..-10.25 -> 200..300, refusals, no dialog).
  **Meter and bar display round the scale end up** to start + n * main scale (`150.5` -> `175` with main scale 25,
  `-10.25` -> `0` from start `-50`); the slider stores the value as given. The change list reports the stored value.
- **E2, spin box:** `Value range.Minimum value`, `Value range.Maximum value` (template: empty, no member) and `Interval`
  (template: `'1'`) are expressions; constants and variables both work through `set_property` and read back unchanged.
  A Python number is stored as a number, not as text, so 1.3 d (number -> literal string) is needed for them. No
  min < max check while writing; `''` restores the default.
- **E3:** the spin box range sits under group nodes without display text (`m_ValueRange.m_pMinVariable.RealValue`,
  `m_ValueRange.m_pMaxVariable.RealValue`, `m_pInterval.pVarNumber`): the walk yields `Value range.Integral value` (not
  known to `get_property`, dropped by the generator) and `Variable` (collides with the main variable). The three real
  paths are in `VU_TYPE_EXTRA_PATHS` and `TYPE_EXTRA_PATHS`. Not readable by path (left out of the catalog):
  meters `Positioning.*` (arrow length, scale length / movement, label / unit / origin offset), `Label.Font.*`,
  `m_nIsotropicType`; bar `Label.Label`, `Label.Font.*`, `Colors.Use gradient color for bar`; spin box `Font.*`,
  `Text properties.Individual text properties.*`, most of `Color variables.*`; all: `Position.Angle`,
  `Absolute movement.Interior rotation`.
- **E3, slider:** `Page size` (hidden member `m_prPageSize`, expression, default empty) collides with `Variable` in the
  walk; added by hand like the spin box paths.
- **Template text "Zeigerinstrument":** the three meter templates carried this German text in an orphan member
  (no node in the description tree, so `get_property` cannot reach it). It was cleared in the templates through the
  object manager (`GetObjectToModify` -> `VisualElemList` -> member `Value = ''`) and the catalog regenerated; the
  template export no longer contains it.
- **Scale write order:** meter and bar display re-round the end on every write of start, end or main scale, so a main
  scale written after the end changes the end once more (seen in N1: end 100, main 20 -> 30 stored the end as 120).
  `vu_scale_plan` writes `Scale.Main scale` first, then start / end in the safe order; the change list shows the value
  before the first write as "old". Unit test: `tests/unit/scale-plan.test.ts` (runs the Python function with CPython,
  skipped without Python). The single-limit check compares with the current other limit (update) or the catalog
  default (add). The reply warns about every scale value CODESYS stored differently from the request or changed
  without being asked (`vu_scale_effects`): live, main scale 25 -> 30 alone gave `Scale.Scale end: 100 -> 120  WARNING:
  changed by CODESYS, not requested`, main scale 30 with end 100 gave `WARNING: CODESYS stored 120 instead of the
  requested 100`.
- **Scale limits and variables:** not possible (constants). Listed in the README limits.
- **E4 (new empty test project, Control Win V3 x64 3.5.20.50):** no missing-library error can occur through the tools.
  The first visualization of an application makes CODESYS add every visualization library, `VisuElemMeter`,
  `VisuElemsSpecialControls` and `VisuElemsWinControls` included; the six types compile with 0 errors (warnings
  "Missing element configuration" only while unbound). With `VisuElemMeter` removed from both library managers, adding
  a meter made CODESYS add it back at once. Oddity: with the library removed and before that add, the compile reported
  0 errors and 0 warnings, the visualization code was apparently skipped without a message.

### 1.5 Acceptance

| # | Check | Expected |
|---|---|---|
| N1 | `add_visu_elements` with all six types, each bound to a variable | Added, backup path in the reply |
| N2 | `compile_project` | 0 errors, no duplicate element names |
| N3 | Two elements of each type, only one of them with changed limits | The other keeps the toolbox defaults |
| N4 | WebVisu: write the variable of the meters and the bar | Needle and bar follow; the three meters look different |
| N5 | WebVisu: move the slider, click the spin box | `read_variable` returns the new value within the limits |
| N6 | Spin box range and interval bound to variables (meter / bar / slider limits are constants, see E2) | The range follows the variable |
| N7 | `update_visu_elements` with `dryRun`, then for real | Only the given fields change |
| N8 | Unknown property path | Error with suggestions, nothing changed |
| N9 | Add a `TextField`, `CheckBox`, `ComboBox`, `WebBrowser` | Same result as in 0.17.0 (regression for 1.3) |

**Smoke result (2026-12-24, new empty test project, visualization `VIS_Smoke`, variables in `PLC_PRG`, download and run on
the local Control Win 127.0.0.1, WebVisu read with headless Edge):**

| # | Result |
|---|---|
| N1 | Pass: 12 elements (two per type), all bound, backup path in the reply |
| N2 | Pass: 0 errors, no warning from `VIS_Smoke` |
| N3 | Pass: the second element of each type has its own limits, the first keeps the defaults |
| N4 | Pass: needles and bars follow `write_variable` (40 / 60 / 75 / 30); the 90 / 180 / 360 meters differ, changed scales (-50..150, 0..200, 10..90, 0..50) are drawn |
| N5 | Pass: spin box up arrow +1 / +2 per click, `read_variable` follows and stops at the maximum; slider display follows the variable, and a click on the track sets it (`Move to click` = TRUE: 70 within 20..80.5). A drag with synthetic CDP mouse or touch events did not move the thumb; dragging by hand in a real browser works (checked by the maintainer) |
| N6 | Pass (spin box only): interval and maximum bound to `PLC_PRG.iSpinStep` / `iSpinMax`; raising the maximum 20 -> 30 and the step 2 -> 5 at runtime changed the clicks to +2 up to 21, then +5 to 26 |
| N7 | Pass: `dryRun` lists only the given fields, the real run changes only them (`get_visualization`) |
| N8 | Pass: unknown path refused with a suggestion where one exists, nothing changed; start >= end against the current end refused; a meter-only path on the spin box refused |
| N9 | Pass: `TextField`, `CheckBox`, `ComboBox`, `WebBrowser` added and compiled. Note: a `ComboBox` without `Data array` fails to compile (`__TYPEOF needs exactly 1 operand`); bind it before compiling. Same template clearing as 0.17.0 |

Unit tests: `tests/unit/named-templates.test.ts` (with an invented catalog), `tests/unit/scale-plan.test.ts`.

## Step 2 (0.19.0): removing and editing input actions

### 2.1 Interface

`update_visu_elements` gets one new field per update, next to `addActions`:

| Field | Type | Notes |
|---|---|---|
| `removeActions` | array of `{ event, index, type }` | `index` is 0-based within the event, as listed by `get_visualization` |

- `type` is the action type listed by `get_visualization` and must match the action found at `index`. It protects against
  deleting the wrong action after the visualization was changed in the IDE.
- All indexes refer to the state before the call. Removal runs before `addActions`.
- **Editing = remove + add in one call.** The new action goes to the end of the event. If the order matters, remove all
  actions of the event and add them again in the right order.
- `get_visualization` lists the index of each action.
- `Tap` and `Toggle` are not in this list: they are properties and can already be changed or cleared through `props`.

```json
{ "element": "btnBack",
  "removeActions": [{ "event": "OnMouseClick", "index": 0, "type": "<type from get_visualization>" }],
  "addActions": [{ "type": "ChangeShownVisualization", "visualization": "VIS_Main" }] }
```

### 2.2 Behaviour

1. Check every entry first (element, event, index, type, no duplicates). One failure: nothing is written.
2. `dryRun` lists the actions to be removed with their full text.
3. Native backup, then remove, add, commit (pitfall 20: an action change needs a following property write, or the
   generated input code stays stale), save. Automatic restore if the write phase fails.
4. Re-read the actions and compare with the plan before saving. A difference counts as a failed write.
5. If a removed action is of a type that `addActions` cannot create, the reply says that only the backup can bring it
   back.

### 2.3 Probes

| # | Question | Go condition |
|---|---|---|
| A1 | Does the scripting element have a hidden remove method (reflection on the plugin assembly)? | If yes, use it and skip A2 |
| A2 | Object manager route as in `vu_lazy_write`: `GetObjectToModify` -> element -> input action collection -> remove -> `SetObject`. Is the collection writable? | Action gone after a re-read **and** after closing and reopening the project |
| A3 | Is the generated input code refreshed? | The removed action does nothing in WebVisu, the remaining ones work |
| A4 | What stays when the last action of an event is removed? | No empty event left, compile clean |
| A5 | Element GUID, z-order, frame references and other elements | Unchanged |

**Results (2026-12-24, read part only):**

- **A1: no.** `ScriptVisualElement` has `add_input_action` only; the factory has `create_*` only.
- **A2 (read):** the stored element (`_3S.CoDeSys.VisualElem.GenericVisualElem`) has
  `SetInputActions(IInputEvent, IEnumerable<IInputAction>)`, so does its `InputConfiguration` (`InputConfigurationImpl`).
  `InputEvents` and `InputEvent.Actions` are plain arrays (no remove). Route to try: `GetObjectToModify` -> element ->
  `SetInputActions(event, filtered actions)` -> `SetObject`. Two `STSnippetInputAction`s of a test button read back in
  order. The write part and A3-A5 are open.

**Results (2026-12-24, write part, SP20 P5, CODESYS Control Win V3 x64, new empty test project): GO.**

- **A2: pass.** Route: `GetObjectToModify(handle, guid)` -> element of `mo.Object.VisualElemList` (by
  `Identification`) -> `el.InputConfiguration.SetInputActions(ev, array of the kept actions)` -> `SetObject(mo, True,
  None)`. `el.SetInputActions(...)` is not reachable from IronPython (`'GenericVisualElem' object has no attribute`) and
  `GetType().GetMethods()` does not list it (explicit interface implementation); the `InputConfiguration` method works.
  The array has the element type of `ev.Actions`. Re-read and close / reopen of the project show the new state.
- **A3: pass, with the property write-back.** WebVisu after a download: the removed actions do nothing, the remaining
  ones run in order (three clicks: `iA` 0, `iB` 3, `iC` 0, `iD` 3). **Without the write-back the removed action still
  runs**, even after close / reopen, a full compile and a full download (`iE` 3 after three clicks); after a write-back
  of `Position.X` and an online change it no longer runs. The write-back (pitfall 20) is mandatory for a removal too.
- **A4: pass.** Removing the only action of an event leaves no event (`InputEvents` without it, `get_visualization`
  lists none); compile 0 errors, no warning from the visualization.
- **A5: pass.** Element GUIDs, ids, z-order, the frame reference of a frame element and the other elements are unchanged.

**No-go rule:** if neither A1 nor A2 passes A3-A5, the step is dropped and the reason is written here. Rewriting the
action block in the native export is not a fallback in this spec: the format is not suitable for hand editing
(`VISU_NATIVE_FORMAT.md`). Deleting and recreating the element is not automated either, because it changes the GUID and
can lose properties the tools cannot write.

### 2.4 Acceptance

| # | Check | Expected |
|---|---|---|
| R1 | Remove the only action of a button | Click does nothing in WebVisu, compile clean |
| R2 | Three actions on one event, remove the middle one | The other two still run, in the same order |
| R3 | Remove + add in one call (new navigation target) | Only the new target opens; element `uid` unchanged |
| R4 | Wrong `type`, index out of range, the same entry twice | Clear error, nothing changed |
| R5 | `dryRun` | Lists the actions, project not modified |
| R6 | Forced failure in the write phase | Visualization restored from the backup |
| R7 | Close and reopen the project | State as after the write |

Unit tests: validation of `removeActions`, formatting of the indexed action list (`tests/unit/remove-actions.test.ts`;
the planning functions `vu_remove_plan`, `vu_expected_events`, `vu_remove_changes` run under CPython).

**Smoke result (2026-12-24, SP20 P5, new empty test project, local Control Win 127.0.0.1, WebVisu in headless Edge):**

| # | Result |
|---|---|
| R1 | Pass: three clicks, `iA` stays 0; no event left on the button; compile 0 errors |
| R2 | Pass: three clicks give `iB` 3, `iC` 0, `iD` 30 (= `iB * 10`, so the remaining two ran in order) |
| R3 | Pass: remove + add in one call; the click opens `VIS_S2` only; `uid` unchanged |
| R4 | Pass: wrong type and index 7 of 3 reported together by the script, the duplicate by the TS check; nothing changed |
| R5 | Pass: `dryRun` lists the removals with type and text and the add; visualization unchanged. Format since 0.19.0: `action.OnMouseClick[1]: "STSnippetInputAction: ..." (would be removed)`, after a write `(removed)` |
| R6 | Pass: forced `raise` after the removal; "all changes of this call were rolled back from the backup", all three actions and the GUIDs back |
| R7 | Pass: after close / reopen the actions are as after the write |

Implementation notes: the type check uses the .NET class name shown by `get_visualization`
(`STSnippetInputAction`, `ChangeVisuInputAction`, `InputBoxInputAction`, ...), not the `addActions` names.

## Decisions (2026-12-24)

| # | Question | Decision |
|---|---|---|
| D1 | All three meter variants, or only one? | All three: same work once the lookup is by name |
| D2 | Separate tool for actions, or a field in `update_visu_elements`? | Field: no extra tool description, one backup and one save |
| D3 | Edit in place, or remove + add? | Remove + add: one mechanism to verify |
| D4 | Place in the backlog | After the online safety gate, before the SP21+ watcher rewrite |
