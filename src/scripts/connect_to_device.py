import sys, scriptengine as script_engine, os, traceback

IP_ADDRESS = "{IP_ADDRESS}"
GATEWAY_NAME = "{GATEWAY_NAME}"
NODE_ADDRESS = "{NODE_ADDRESS}"

try:
    print("DEBUG: connect_to_device: Project='%s' IP='%s' Gateway='%s'" % (
        PROJECT_FILE_PATH, IP_ADDRESS, GATEWAY_NAME))
    primary_project = ensure_project_open(PROJECT_FILE_PATH)

    # With ipAddress or nodeAddress the node is chosen from the gateway scan
    # (V3 login routes by node form, e.g. "0301.10F7", not by IP). The node
    # address does not contain the IP (G4), so nodeAddress is required; the
    # node must be of the project's device kind. The device address is only
    # changed after a node was chosen.
    # Without them the saved address is used: its node is looked up in the
    # scan and checked the same way (not in simulation). Kind unknown or node
    # not in the scan: login goes on with a warning.
    node_addr = None
    kind_warning = None
    if IP_ADDRESS or NODE_ADDRESS:
        node_addr, kind_warning = resolve_device_address(primary_project, NODE_ADDRESS, IP_ADDRESS, GATEWAY_NAME or "Gateway-1")
        print("DEBUG: device address set to node '%s'" % node_addr)
    else:
        kind_warning = check_saved_address(primary_project)
    if kind_warning:
        print("Kind warning: %s" % kind_warning)

    online_app, target_app = ensure_online_connection(primary_project)
    app_name = getattr(target_app, 'get_name', lambda: "Unknown")()

    if not hasattr(online_app, 'login'):
        raise TypeError("Online application does not support login().")

    # CODESYS V3 login signature is `login(OnlineChangeOption, bool)`.
    # Enum values on `scriptengine.OnlineChangeOption` are Force, Keep,
    # Never, Try. The 2nd arg controls whether differently-named
    # applications already on the PLC are deleted (False = keep them).
    # Call via with_executor so the scripting executor lifecycle is
    # driven, otherwise login can also hit "Stack empty" the same way
    # create_online_application does.
    # OnlineChangeOption.Keep: "Try to login. Do not online update. Do not
    # download. Keep as it is." A plain connect must never change the PLC
    # code (Try would do an online change, or a full download, whenever
    # the project differs). Code transfer is download_to_device's job.
    print("DEBUG: Calling login...")
    if hasattr(script_engine, 'OnlineChangeOption'):
        with_executor(
            online_app.login,
            script_engine.OnlineChangeOption.Keep,
            False,
        )
        print("DEBUG: Logged in (OnlineChangeOption.Keep, keep_foreign=False).")
    else:
        # Older CODESYS SPs without the public OnlineChangeOption enum.
        with_executor(online_app.login)
        print("DEBUG: Logged in (no OnlineChangeOption available).")

    state = "connected"
    if hasattr(online_app, 'application_state'):
        try:
            state = str(with_executor(lambda: online_app.application_state))
        except Exception:
            pass

    print("Connected to device for application: %s" % app_name)
    print("Application State: %s" % state)
    if IP_ADDRESS or NODE_ADDRESS:
        print("Node address: %s" % node_addr)
    print("SCRIPT_SUCCESS: Connected to device successfully.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error connecting to device for project %s: %s\n%s" % (
        PROJECT_FILE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    sys.exit(1)
