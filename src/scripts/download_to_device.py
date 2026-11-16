import sys, scriptengine as script_engine, os, traceback

# MODE controls download strategy (OnlineChangeOption semantics from the
# SP20 P5 stub ScriptLib/Stubs/scriptengine/ScriptOnline.pyi):
#   'auto' (default) - OnlineChangeOption.Try: online change if possible,
#                      otherwise CODESYS does a full download. If the Try
#                      login itself raises, retry once with .Never (full).
#   'online_change'  - OnlineChangeOption.Force: online change only; if it is
#                      not possible CODESYS terminates with no change (raise).
#   'full'           - OnlineChangeOption.Never: no online change, always a
#                      full download.
MODE = "{MODE}"


def _login(online_app, mode):
    """Perform the login that pushes new code to the PLC.

    In CODESYS V3 there's no separate `download()` method on
    `IScriptOnlineApplication` - the download happens as part of login,
    driven by the `OnlineChangeOption` argument:
      - `.Never` = never online change; a full download is forced
      - `.Try`   = try online change; if not possible, full download
      - `.Force` = force online change; if not possible, terminate with
                   no change
      - `.Keep`  = log in only; no online change, no download

    Returns a short label of the option that succeeded.

    All calls go through `with_executor` so the scripting executor
    fires Executing/Executed and the IDE-internal _executionStack is
    populated; otherwise login also hits "Stack empty" on a real PLC.
    """
    if not hasattr(online_app, 'login'):
        raise TypeError("Online application does not support login().")

    if not hasattr(script_engine, 'OnlineChangeOption'):
        if mode == 'online_change':
            raise RuntimeError(
                "OnlineChangeOption not available in this CODESYS "
                "version; use mode='full' instead."
            )
        with_executor(online_app.login)
        print("DEBUG: Logged in (no OnlineChangeOption, plain login).")
        return 'plain'

    oco = script_engine.OnlineChangeOption

    if mode == 'full':
        with_executor(online_app.login, oco.Never, False)
        print("DEBUG: Logged in (Never / full download).")
        return 'Never'

    if mode == 'online_change':
        try:
            with_executor(online_app.login, oco.Force, False)
        except Exception as e:
            # CODESYS reports a refused forced online change as a bare
            # "Login failed..." (verified SP20 P5, simulation, after
            # compile_project cleaned the application).
            raise RuntimeError(
                "Online change not possible (OnlineChangeOption.Force "
                "login failed: %s). Nothing was changed on the PLC. Usual "
                "cause: the application on the PLC cannot be updated by an "
                "online change (e.g. after a clean build); if the login "
                "itself is the problem, connect_to_device shows it. Use "
                "mode='full' or mode='auto' to allow a full download." % e
            )
        print("DEBUG: Logged in (Force / online change only).")
        return 'Force'

    # mode == 'auto' (default)
    try:
        with_executor(online_app.login, oco.Try, False)
        print("DEBUG: Logged in (Try online change).")
        return 'Try'
    except Exception as e:
        print("DEBUG: Try login failed, falling back to Never (full "
              "download): %s" % e)
        with_executor(online_app.login, oco.Never, False)
        print("DEBUG: Logged in (Never after Try fallback).")
        return 'Never (after Try failed)'


try:
    print("DEBUG: download_to_device: Project='%s' Mode='%s'" % (
        PROJECT_FILE_PATH, MODE))
    primary_project = ensure_project_open(PROJECT_FILE_PATH)

    online_app, target_app = ensure_online_connection(primary_project)
    app_name = getattr(target_app, 'get_name', lambda: "Unknown")()

    login_option = _login(online_app, MODE)

    # After login the new code is on the PLC. Build the boot
    # application so the change survives a power cycle. Not all
    # IScriptOnlineApplication implementations expose this - skip
    # silently if unavailable.
    if hasattr(online_app, 'create_boot_application'):
        try:
            with_executor(online_app.create_boot_application)
            print("DEBUG: Boot application created.")
        except Exception as boot_err:
            # Boot creation failure is non-fatal for the download
            # itself - the runtime has the new code, it just won't
            # survive power-cycle. Log and move on.
            print("WARN: create_boot_application failed: %s" % boot_err)

    print("Downloaded to device for application: %s" % app_name)
    print("Login option: %s" % login_option)
    print("SCRIPT_SUCCESS: Application downloaded to device successfully.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error downloading to device for project %s: %s\n%s" % (
        PROJECT_FILE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    sys.exit(1)
