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

    # Never the scripting login(OnlineChangeOption.Keep): on SP20 P5 it does
    # an online change when the project differs from the PLC (0.23.1, F1).
    # login_without_transfer uses the IDE's own application login, which
    # leaves the PLC code alone, and compares the project code with it.
    print("DEBUG: Calling login (no transfer)...")
    code = login_without_transfer(target_app)
    print("DEBUG: Logged in; code compare: %r" % (code,))

    state = "connected"
    if hasattr(online_app, 'application_state'):
        try:
            state = str(with_executor(lambda: online_app.application_state))
        except Exception:
            pass

    print("Connected to device for application: %s" % app_name)
    print("Application State: %s" % state)
    print(code_check_line(code))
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
