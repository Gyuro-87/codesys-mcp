# Working on a CODESYS project with these tools

Recommended order of tool calls, and which write tool fits which change.

## Orient

1. `get_codesys_status`: server version, CODESYS state, an open modal dialog.
2. `open_project` (only one project can be primary; close another one first).
3. `browse_project` (`includeMembers: true` for methods / properties / actions; `glob: "**/FB_*"` to find
   objects).
4. `get_pou_code` for the objects you will touch (line numbers help to locate code; never copy the `N| `
   prefix into an edit).

## Change code

| Change | Tool |
|---|---|
| A few lines in an existing object | `replace_in_pou` (exact text, unique match, all-or-nothing, diff in the reply) |
| A new FB / program / function, or a POU rewritten with its methods and properties | `create_or_replace_pou` (one call, backup and rollback, precompile check of the POU in the reply) |
| Whole declaration or implementation of one object | `set_pou_code` |
| GVL / DUT | `create_gvl`, `create_dut`, then `replace_in_pou` |
| Rename a variable / an object with all references | `rename_variable` / `rename_object(updateReferences=true)` (CODESYS refactoring; `dryRun` first) |
| Textual rename (anything else) | `find_references`, then `rename_symbol` (dry run first) |
| Task calls, cycle time, priority | `list_tasks`, `configure_task` |
| Libraries | `list_project_libraries`, `add_library`, `remove_library` |

Every write saves the project. Read before you write; `dryRun` shows the change first where offered.

## Check

1. `get_compile_messages` with `objectPath`: syntax errors of the edited object from the background
   precompiler, without a build (2-8 s).
2. `compile_project`: full build; the authoritative result before a download.

## Run

`connect_to_device` (or simulation), `download_to_device`, `start_stop_application`, `read_variable` /
`write_variable` / `monitor_variables`, `disconnect_from_device`.

## When something blocks

- A call fails fast with `CODESYS dialog is open`: answer the dialog in the IDE, then repeat.
- `A primary project is already open`: close the other project in the IDE.
- Language specifics: resource `codesys://guide/st-dialect`.
