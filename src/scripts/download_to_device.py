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
# RESTORE_STATE: 'true' = if the application was running before the
# download, start it again afterwards (a full download leaves it in STOP).
RESTORE_STATE = "{RESTORE_STATE}"
# CREATE_BOOT: 'true' = create the boot application after the download.
CREATE_BOOT = "{CREATE_BOOT}"
# Gate: {"mode": "preview"|"run", "expected": {"target": {...}, "state": "..."}}
GATE_B64 = "{GATE_B64}"

_STOPS = {
    'full': u'yes (full download)',
    'auto': u'only if an online change is not possible (then full download)',
    'online_change': u'no (online change only; refused if not possible)',
}


def _login(online_app, mode):
    """Perform the login that pushes new code to the PLC.

    In CODESYS V3 there's no separate `download()` method on
    `IScriptOnlineApplication` - the download happens as part of login,
    driven by the `OnlineChangeOption` argument:
      - `.Never` = never online change; a full download is forced
      - `.Try`   = try online change; if not possible, full download
      - `.Force` = force online change; if not possible, terminate with
                   no change
      - `.Keep`  = documented as "log in only", but does an online change
                   when the project differs (SP20 P5, F1): never used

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


def _boot_settings(primary_project, target_app):
    """(on_download, on_online_change) of the application's boot application
    settings, or (None, None). Read through ObjectMgr.GetObjectToRead, which
    does not mark the project changed (0.24.0 probe E6a; GetObjectToModify
    does, even when released without a commit)."""
    try:
        import System
        from System.Reflection import BindingFlags
        asms = [a for a in System.AppDomain.CurrentDomain.GetAssemblies()
                if a.GetName().Name == 'OnlineManager.plugin']
        env = asms[0].GetType('_3S.CoDeSys.OnlineManager.APEnvironment')
        flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
        objmgr = env.GetProperty('ObjectMgr', flags).GetValue(None, None)
        bs = objmgr.GetObjectToRead(primary_project.handle, target_app.guid).Object.BootApplicationSettings
        return bool(bs.CreateBootApplicationOnDownload), bool(bs.CreateBootApplicationOnOnlineChange)
    except Exception as e:
        print("DEBUG: boot application settings not readable: %s" % e)
        return None, None


def _no_boot_refusal(mode, on_download, on_online_change):
    """Why createBootApplication=false cannot be kept in this mode, or None.
    CODESYS creates the boot application by itself on a full download /
    online change when the application says so (F2); the script cannot
    switch that off without changing the project."""
    full_possible = mode in ('full', 'auto')
    change_possible = mode in ('auto', 'online_change')
    which = []
    if full_possible and on_download is not False:
        which.append(u"'Implicit boot application on download'" + (u'' if on_download else u' (setting not readable)'))
    if change_possible and on_online_change is not False:
        which.append(u"'Implicit boot application on online change'" + (u'' if on_online_change else u' (setting not readable)'))
    if not which:
        return None
    return (u"createBootApplication: false cannot be kept: in mode %s CODESYS creates the boot application itself "
            u"because of the application setting %s (application properties, Boot Application). "
            u"Switch it off in the IDE and save, or leave createBootApplication out. Nothing was changed."
            % (mode, u' and '.join(which)))


def _app_state(online_app):
    """Application state as a lower-case string ('run', 'stop', ...) or None."""
    if not hasattr(online_app, 'application_state'):
        return None
    try:
        return str(with_executor(lambda: online_app.application_state)).lower()
    except Exception as e:
        print("WARN: could not read application_state: %s" % e)
        return None


def _state_before_download(online_app):
    """State of the application on the PLC before the download.

    Reading the state needs a login. When not logged in yet, log in without
    transfer (login_without_transfer); never with OnlineChangeOption.Keep,
    which does an online change when the project differs (0.23.1, F1), so a
    'full' download would start with an online change. The download login
    that follows logs out and in again anyway (login() docstring).
    Returns None when the state cannot be determined.
    """
    try:
        logged_in = bool(with_executor(lambda: online_app.is_logged_in))
    except Exception:
        logged_in = False
    if not logged_in:
        try:
            login_without_transfer(online_app.application)
            print("DEBUG: Logged in (no transfer) to read the state before the download.")
        except Exception as e:
            print("WARN: login to read the previous state failed: %s" % e)
            return None
    return _app_state(online_app)

try:
    print("DEBUG: download_to_device: Project='%s' Mode='%s'" % (
        PROJECT_FILE_PATH, MODE))
    primary_project = ensure_project_open(PROJECT_FILE_PATH)

    online_app, target_app = ensure_online_connection(primary_project)
    app_name = getattr(target_app, 'get_name', lambda: "Unknown")()

    restore = RESTORE_STATE.lower() == 'true'
    create_boot = CREATE_BOOT.lower() == 'true'
    gate = ot_decode(GATE_B64)
    if not gate:
        raise ValueError("Gated action without gate data.")
    if not create_boot:
        refusal = _no_boot_refusal(MODE, *_boot_settings(primary_project, target_app))
        if refusal:
            raise RuntimeError(refusal)
    if gate.get(u'mode') == u'preview':
        # Never logs in (G5): without a login state and forces are unknown.
        info = ot_gate_info(primary_project, target_app, online_app)
        emit_result({u'gate': info, u'preview': {
            u'mode': _to_unicode(MODE),
            u'stops': _STOPS.get(MODE, u'unknown'),
            u'bootApplication': create_boot,
            u'restoreState': restore,
            u'forcesRemoved': info[u'forced'],
        }})
        print("SCRIPT_SUCCESS: preview.")
        sys.exit(0)
    # Right before the action: same target and state as in the preview.
    ot_check(primary_project, target_app, online_app, gate.get(u'expected'))
    state_before = _state_before_download(online_app) if restore else None
    print("DEBUG: state before download: %s" % state_before)
    # An online change or a full download removes every force (probe F6).
    # Known only when the session is logged in already (never logs in here).
    forced_before = ov_forced_if_logged_in(online_app)

    login_option = _login(online_app, MODE)

    # After login the new code is on the PLC. Build the boot
    # application so the change survives a power cycle. Not all
    # IScriptOnlineApplication implementations expose this - skip
    # silently if unavailable.
    boot_status = 'not created (createBootApplication=false)' if not create_boot else 'not created (no create_boot_application in this CODESYS)'
    if not create_boot:
        print("DEBUG: Boot application not created (createBootApplication=false).")
    elif hasattr(online_app, 'create_boot_application'):
        try:
            with_executor(online_app.create_boot_application)
            print("DEBUG: Boot application created.")
            boot_status = 'created'
        except Exception as boot_err:
            # Boot creation failure is non-fatal for the download
            # itself - the runtime has the new code, it just won't
            # survive power-cycle. Log and move on.
            print("WARN: create_boot_application failed: %s" % boot_err)
            boot_status = 'FAILED (%s)' % boot_err

    state_after = _app_state(online_app)
    restarted = False
    if restore and state_before == 'run' and state_after != 'run':
        # A full download stops the application. Start it again so the
        # PLC ends in the state it was in before the download.
        with_executor(online_app.start)
        restarted = True
        state_after = _app_state(online_app)
        print("DEBUG: application restarted after the download.")

    print("Downloaded to device for application: %s" % app_name)
    print("Login option: %s" % login_option)
    print("State before: %s" % (state_before or 'unknown'))
    print("State after: %s" % (state_after or 'unknown'))
    print("Restarted: %s" % ('yes' if restarted else 'no'))
    print("Boot application: %s" % boot_status)
    forced_after = ov_forced_if_logged_in(online_app)
    if forced_before:
        after_keys = set(ov_key(x) for x in (forced_after or []))
        ov_print_forced("Forces removed by the download", [x for x in forced_before if ov_key(x) not in after_keys])
    if forced_after:
        ov_print_forced("Forced variables", forced_after)
    print("SCRIPT_SUCCESS: Application downloaded to device successfully.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error downloading to device for project %s: %s\n%s" % (
        PROJECT_FILE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    sys.exit(1)
