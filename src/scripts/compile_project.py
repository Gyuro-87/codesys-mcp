import sys, scriptengine as script_engine, os, traceback, json
import tempfile
try:
    import StringIO  # IronPython 2.7 / Python 2
except ImportError:
    try:
        from io import StringIO as _IOStringIO
        class StringIO(object):  # shim that quacks like StringIO.StringIO
            class StringIO(_IOStringIO):
                pass
    except Exception:
        StringIO = None

# Message categories and collection live in the _message_store helper
# (compile_message_categories / clear_message_categories /
# collect_compile_messages / emit_compile_messages).

# --- Stable post-mortem debug file ---
# Mirror every print() this script emits to a file at a deterministic
# location. The Node-side server.ts handler can swallow result.output in
# certain success branches, leaving callers unable to see the DEBUG/WARN
# diagnostics that the script generates. With this mirror, the full
# diagnostic trace is always retrievable via:
#   %TEMP%\codesys-mcp-compile-debug.txt
# Overwritten on every compile_project call -- treat as "last run only".
_COMPILE_DEBUG_PATH = os.path.join(tempfile.gettempdir(), 'codesys-mcp-compile-debug.txt')
_ORIG_STDOUT = sys.stdout
_DEBUG_BUFFER = StringIO.StringIO() if StringIO is not None else None

class _Tee(object):
    """Write to multiple sinks. Tolerant of any sink raising on write."""
    def __init__(self, *sinks):
        self._sinks = sinks
    def write(self, data):
        for s in self._sinks:
            try:
                s.write(data)
            except Exception:
                pass
    def flush(self):
        for s in self._sinks:
            try:
                if hasattr(s, 'flush'):
                    s.flush()
            except Exception:
                pass

if _DEBUG_BUFFER is not None:
    sys.stdout = _Tee(_ORIG_STDOUT, _DEBUG_BUFFER)

def _flush_debug_to_file():
    """Write the captured stdout to the debug file. Best effort."""
    if _DEBUG_BUFFER is None:
        return
    try:
        content = _DEBUG_BUFFER.getvalue()
        if isinstance(content, unicode):
            content_bytes = content.encode('utf-8')
        else:
            content_bytes = content
        with open(_COMPILE_DEBUG_PATH, 'wb') as f:
            f.write(content_bytes)
    except Exception:
        pass

try:
    print("DEBUG: compile_project script: Project='%s'" % PROJECT_FILE_PATH)
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    project_name = os.path.basename(PROJECT_FILE_PATH)

    # --- Locate target: application (standard project) OR pool root (library) ---
    #
    # Standard `.project` files have an Application node under which Build
    # (F11) runs. Library `.library` files do NOT; their POU/DUT/GVL live
    # as Pool Objects at the project root, and the UI equivalent of F11 is
    # "Build > Check all Pool Objects". We detect the project kind and dispatch
    # accordingly. Detection order:
    #   1. active_application (fastest, works on any standard project)
    #   2. iterate children for is_application markers
    #   3. file extension is .library
    #   4. give up
    target_app = None
    app_name = "N/A"
    project_kind = "unknown"  # 'application' | 'library' | 'unknown'

    try:
        target_app = primary_project.active_application
        if target_app:
            app_name = getattr(target_app, 'get_name', lambda: "Unnamed App (Active)")()
            print("DEBUG: Found active application: %s" % app_name)
            project_kind = "application"
    except Exception as active_err:
        print("WARN: Could not get active application: %s. Searching..." % active_err)

    if not target_app:
        print("DEBUG: Searching for first compilable application...")
        apps = []
        try:
            all_children = primary_project.get_children(True)
            for child in all_children:
                if hasattr(child, 'is_application') and child.is_application and hasattr(child, 'generate_code'):
                    app_name_found = getattr(child, 'get_name', lambda: "Unnamed App")()
                    print("DEBUG: Found potential application object: %s" % app_name_found)
                    apps.append(child)
                    break
        except Exception as find_err:
            print("WARN: Error finding application object: %s" % find_err)

        if apps:
            target_app = apps[0]
            app_name = getattr(target_app, 'get_name', lambda: "Unnamed App (First Found)")()
            project_kind = "application"
            print("WARN: Compiling first found application: %s" % app_name)
        else:
            # No Application node anywhere. Could be a library project.
            is_library_ext = PROJECT_FILE_PATH.lower().endswith('.library')
            has_lib_marker = (
                (hasattr(primary_project, 'is_library') and getattr(primary_project, 'is_library', False)) or
                (hasattr(primary_project, 'IsLibrary') and getattr(primary_project, 'IsLibrary', False))
            )
            if is_library_ext or has_lib_marker:
                project_kind = "library"
                app_name = "(library pool)"
                print("DEBUG: Library project detected (ext=%s, marker=%s); will use Check-all-Pool-Objects path."
                      % (is_library_ext, has_lib_marker))
            else:
                raise RuntimeError(
                    "No compilable target found in project '%s' (no Application node and not a .library file)." % project_name
                )

    # --- Save any pending edits so the build sees them ---
    try:
        if hasattr(primary_project, 'dirty') and primary_project.dirty:
            if hasattr(primary_project, 'save'):
                primary_project.save()
                print("DEBUG: Saved dirty project before build.")
    except Exception as save_err:
        print("WARN: Pre-build save failed (continuing): %s" % save_err)

    # --- Clear stale messages ---
    # Without this, get_message_objects() returns entries from prior builds
    # and the counts are wrong. Active categories + known compile categories.
    pre_categories = compile_message_categories(script_engine)
    print("DEBUG: clearing %d message categories before build" % len(pre_categories))
    clear_message_categories(script_engine, pre_categories)

    # --- Trigger build ---
    # Dispatch based on project kind:
    #   - application: clean() + build() + generate_code() on the app node
    #   - library:     Check-all-Pool-Objects path (no Application exists)
    build_invoked = False

    if project_kind == "application":
        # Force a full rebuild by invalidating any precompile cache. Bigger
        # projects ship a `<name>.precompilecache` file; when valid, the
        # runtime may skip the semantic check entirely and emit zero errors
        # for code the UI would flag.
        if hasattr(target_app, 'clean'):
            try:
                target_app.clean()
                print("DEBUG: target_app.clean() executed for '%s'." % app_name)
            except Exception as clean_err:
                print("WARN: target_app.clean() raised: %s" % clean_err)
        if hasattr(target_app, 'clean_all'):
            try:
                target_app.clean_all()
                print("DEBUG: target_app.clean_all() executed for '%s'." % app_name)
            except Exception as clean_err:
                print("WARN: target_app.clean_all() raised: %s" % clean_err)

        # Call BOTH build() (F11 semantic check) and generate_code() (codegen).
        # On bigger applications generate_code() alone can short-circuit and
        # miss semantic errors; running both with clear_messages() upfront
        # keeps the message store correct.
        if hasattr(target_app, 'build'):
            try:
                target_app.build()
                print("DEBUG: build() executed for application '%s'." % app_name)
                build_invoked = True
            except Exception as build_err:
                print("WARN: build() raised: %s" % build_err)
        if hasattr(target_app, 'generate_code'):
            try:
                target_app.generate_code()
                print("DEBUG: generate_code() executed for application '%s'." % app_name)
                build_invoked = True
            except Exception as gen_err:
                print("WARN: generate_code() raised: %s" % gen_err)

    elif project_kind == "library":
        # Library projects have no Application node. The UI equivalent of F11
        # here is "Build > Check all Pool Objects". The scripting API exposes
        # this under one of several names depending on AB / CODESYS version;
        # try the documented ones and fall back to iterating pool objects.
        pool_method_names = (
            'check_all_pool_objects',
            'checkall_pool_objects',
            'check_pool_objects',
            'compile_pool_objects',
            'build_all',
            'check_all',
        )
        for mname in pool_method_names:
            if hasattr(primary_project, mname):
                try:
                    getattr(primary_project, mname)()
                    print("DEBUG: primary_project.%s() executed for library." % mname)
                    build_invoked = True
                    break
                except Exception as pool_err:
                    print("WARN: primary_project.%s() raised: %s" % (mname, pool_err))

        if not build_invoked:
            # Fallback: iterate every child, call .check()/.compile() on each
            # POU/DUT/GVL-like object. This is what AB's UI menu does under
            # the hood for libraries.
            print("DEBUG: No project-level pool-compile method worked; iterating children.")
            try:
                checked = 0
                for child in primary_project.get_children(True):
                    # Skip folders / namespaces / managers
                    if getattr(child, 'is_folder', False):
                        continue
                    for verb in ('check', 'compile', 'build'):
                        if hasattr(child, verb):
                            try:
                                getattr(child, verb)()
                                checked += 1
                                build_invoked = True
                            except Exception:
                                pass
                            break
                print("DEBUG: iterated pool: %d objects had a check/compile/build method that ran" % checked)
            except Exception as iter_err:
                print("WARN: pool-object iteration failed: %s" % iter_err)

    if not build_invoked:
        raise TypeError(
            "Target '%s' (kind=%s) supports no known compile entry point." % (app_name, project_kind)
        )

    # --- Collect messages ---
    # Re-enumerate AFTER the build: categories that received their first
    # message during this build are only "active" now.
    post_categories = compile_message_categories(script_engine)
    print("DEBUG: %d message categories will be scanned" % len(post_categories))
    # NOTE: syntax errors come from the background precompiler (Precompile
    # category) and only appear once this script has returned and the IDE
    # is idle - system.delay() inside the script does not let it run. The
    # server therefore re-reads via get_compile_messages until stable.
    messages, meta = collect_compile_messages(script_engine, post_categories)
    emit_compile_messages(messages, meta)

    print("Compile Initiated For Application: %s" % app_name)
    print("In Project: %s" % project_name)
    print("Message Count: %d" % len(messages))
    print("Build category read: %s" % meta.get(u'build_category_read'))
    print("SCRIPT_SUCCESS: Application compilation initiated.")
    print("DEBUG: post-mortem debug trace at %s" % _COMPILE_DEBUG_PATH)
    _flush_debug_to_file()
    sys.stdout = _ORIG_STDOUT
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error initiating compilation for project %s: %s\n%s" % (PROJECT_FILE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    _flush_debug_to_file()
    sys.stdout = _ORIG_STDOUT
    sys.exit(1)
