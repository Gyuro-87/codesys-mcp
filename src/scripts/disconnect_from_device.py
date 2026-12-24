import sys, scriptengine as script_engine, os, traceback


try:
    print("DEBUG: disconnect_from_device: Project='%s'" % PROJECT_FILE_PATH)
    primary_project = ensure_project_open(PROJECT_FILE_PATH)

    target_app = primary_project.active_application
    if not target_app:
        for child in primary_project.get_children(True):
            if hasattr(child, 'is_application') and child.is_application:
                target_app = child
                break
    if not target_app:
        raise RuntimeError("No application found in project.")

    app_name = getattr(target_app, 'get_name', lambda: "Unknown")()

    # disconnect MUST NOT use ensure_online_connection - that helper raises
    # if the runtime isn't reachable, which makes "disconnect when not
    # connected" fail loudly instead of being a no-op. Try create_online_
    # application directly and treat any failure as "already disconnected".
    # create_online_application needs an executor frame (with_executor from
    # ensure_online_connection); without it it raises 'Stack empty', which
    # used to be mistaken for 'not connected' and left the session logged in.
    online_app = None
    try:
        online_app = with_executor(script_engine.online.create_online_application, target_app)
    except Exception as e:
        if "Stack empty" in str(e):
            raise RuntimeError("Cannot reach the online application (Stack empty); log out via Online -> Logout in the IDE.")
        print("DEBUG: create_online_application raised: %s" % e)

    if online_app is None:
        print("Not connected to device for application: %s (no-op)." % app_name)
        print("SCRIPT_SUCCESS: Already disconnected.")
        sys.exit(0)

    if not hasattr(online_app, 'logout'):
        raise TypeError("Online application does not support logout().")
    try:
        was_logged_in = bool(online_app.is_logged_in)
    except Exception:
        was_logged_in = True
    if was_logged_in:
        # Forces stay on the PLC after the logout (probe F5, no question on
        # SP20 P5): name them, never release them here.
        ov_print_forced("Forced variables left on the PLC", ov_forced_if_logged_in(online_app))
        with_executor(online_app.logout)
        print("DEBUG: Logout successful.")
    try:
        if online_app.is_logged_in:
            raise RuntimeError("Still logged in after logout().")
    except AttributeError:
        pass

    print("Disconnected from device for application: %s" % app_name)
    print("SCRIPT_SUCCESS: Disconnected from device successfully.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error disconnecting from device for project %s: %s\n%s" % (
        PROJECT_FILE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    sys.exit(1)
