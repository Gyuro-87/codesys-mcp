# ensure_online_connection.py
#
# Shared helper module for every online (logged-in) CODESYS V3
# operation. Exports these functions:
#
#   - ensure_online_connection(primary_project)
#       Returns (online_application, target_app). Handles missing
#       active_application, and the "Stack empty" bug that hits
#       create_online_application from IPC-driven scripts.
#
#   - with_executor(fn, *args)
#       Runs fn(*args) inside a CODESYS scripting executor frame so
#       the IDE-internal _executionStack is populated. Every online
#       op (login, start, stop, read_value, set_prepared_value,
#       force_prepared_values, create_boot_application, ...) should
#       be invoked via with_executor - without it, calls can hit
#       "Stack empty" the same way create_online_application does.
#
#   - login_without_transfer(target_app)
#       Logs in without ever transferring code and tells whether the
#       project code is the code on the PLC. Never use the scripting
#       login(OnlineChangeOption.Keep) for that: on SP20 P5 it does an
#       online change when the project differs (0.23.1, finding F1).
#
#   - resolve_device_address(primary_project, node_address, ip_address)
#       Scans the gateway and sets the device address to the chosen
#       Network/Block-Driver node (e.g. "0301.10F7") that the login
#       layer routes by (a raw IP gives "Network error: No route to
#       host"). The node is given by node_address, never guessed from
#       the IP (0.21.0, P7 / G4), and must be of the project's device
#       kind.
#
# Why they live in one file: every online tool already includes
# `ensure_online_connection` as a script helper. Bundling the others
# here means no tool registration in server.ts has to change to pick
# up the workarounds, and there's no "did the build copy the right
# helpers" trap for future maintainers.
#
# CODESYS coverage:
#   - Verified against V3 SP16 Patch 5 (build 3.5.16.50) on an
#     ifm AE3100 IIoT Controller.
#   - The "Stack empty" workaround is V3-fragile because `_executor`
#     is a private field on `_3S.CoDeSys.ScriptDriverOnline.ScriptOnline`.
#     If a future SP renames it, with_executor degrades to a direct
#     call and ensure_online_connection surfaces an actionable
#     error pointing at the manual workaround (Online -> Login in
#     the IDE).
#   - resolve_device_address is a generic V3 fact (gateway + node
#     address) and should work for any vendor's CODESYS V3 runtime
#     (ifm, Wago, Beckhoff, B&R, generic CmpTarget, simulation).
#   - V2 is not supported (no scriptengine.online).


def _get_online_executor():
    """Resolve scriptengine.online._executor via reflection.
    Returns the executor object (an IScriptExecutor with
    ExecuteSource) or None if reflection fails. Safe to call
    repeatedly; the cost is one field lookup + one method-binding
    check.
    """
    try:
        import scriptengine as se
        import clr
        from System.Reflection import BindingFlags
        if not hasattr(se, 'online'):
            return None
        flags = (BindingFlags.Public
                 | BindingFlags.NonPublic
                 | BindingFlags.Instance)
        field = clr.GetClrType(type(se.online)).GetField('_executor', flags)
        if field is None:
            return None
        executor = field.GetValue(se.online)
        if not hasattr(executor, 'ExecuteSource'):
            return None
        return executor
    except Exception:
        return None


def with_executor(fn, *args):
    """Invoke fn(*args) inside a CODESYS scripting executor frame.

    Use this to wrap every call into `scriptengine.online` or the
    `OnlineApplication` returned by `ensure_online_connection`:

        with_executor(online_app.start)
        value = with_executor(online_app.read_value, 'GVL.x')
        with_executor(online_app.set_prepared_value, 'GVL.x', '42')
        with_executor(online_app.force_prepared_values)

    On CODESYS SPs where reflection into `_executor` doesn't work,
    `with_executor` falls back to calling fn directly. That path
    still works if the user has clicked Online -> Login in the IDE
    earlier in the session (which populates the stack the IDE way).

    Re-raises whatever exception the wrapped call raised; returns
    its return value otherwise.

    Env credentials (CODESYS_DEVICE_USER/PASSWORD) are set inside the
    same executor frame, right before fn: set_default_credentials is
    only "in effect until the end of the current script execution",
    and every ExecuteSource is a separate execution. Credentials set
    outside the frame are therefore not seen by login, which then
    falls back to the interactive Device User Logon dialog.
    """
    executor = _get_online_executor()
    if executor is None:
        _set_env_credentials_here()
        return fn(*args)

    import __builtin__ as _b
    _b._mcp_online_fn = fn
    _b._mcp_online_args = args
    _b._mcp_online_creds = _set_env_credentials_here
    _b._mcp_online_result = None
    _b._mcp_online_exc = None
    try:
        inner = (
            "import __builtin__ as _b\n"
            "try:\n"
            "    _b._mcp_online_creds()\n"
            "    _b._mcp_online_result = _b._mcp_online_fn(*_b._mcp_online_args)\n"
            "except BaseException as _e:\n"
            "    _b._mcp_online_exc = _e\n"
        )
        executor.ExecuteSource(inner)
        if _b._mcp_online_exc is not None:
            raise _b._mcp_online_exc
        return _b._mcp_online_result
    finally:
        for _n in ('_mcp_online_fn',
                   '_mcp_online_args',
                   '_mcp_online_creds',
                   '_mcp_online_result',
                   '_mcp_online_exc'):
            try:
                delattr(_b, _n)
            except Exception:
                pass


def _ident(text):
    """(type, id) from 'DeviceID(type=4096, Id=..., Version=...)', else None."""
    import re
    m = re.search(r"type=(\d+),\s*Id='([^']*)'", text or u'')
    return (int(m.group(1)), m.group(2).strip()) if m else None


def same_device_kind(project_ident, scan_ident):
    """True / False, or None when it cannot be told.

    Project descriptor ids are hex strings ('0000 0010'), the scan reports
    the id as a decimal number ('16'): probe G1, Control Win (4) and
    Control for Raspberry Pi SL (16 = 0x10).
    """
    if not project_ident or not scan_ident:
        return None
    try:
        pid = int(project_ident[1].replace(u' ', u''), 16)
        sid = int(scan_ident[1], 10)
    except ValueError:
        return None
    return project_ident[0] == scan_ident[0] and pid == sid


def _last_byte_matches(address, ip):
    """The low byte of a UDP node address equals the last IP byte (a hint only, G4)."""
    try:
        last = int(ip.strip().split(u'.')[-1])
        if u'.' not in address or len(ip.split(u'.')) != 4:
            return False
        return int(address.split(u'.')[-1][-2:], 16) == last
    except (ValueError, AttributeError):
        return False


def choose_scan_node(nodes, node_address, ip_address, project_ident):
    """Index of the scan node to use; plain Python (unit test under CPython).

    nodes: dicts {name, type, address, ident} from the gateway scan (ident =
    (type, id) or None). The node address does not contain the IP (only its
    host part, G4), so the node is never chosen from ipAddress alone (P7):
    without node_address this raises with the node list, also for a single
    node. The chosen node must be of the project's device kind.
    """
    def fmt(n):
        mark = u' [last byte matches %s]' % ip_address if ip_address and _last_byte_matches(n[u'address'], ip_address) else u''
        return u"'%s' %s (%s)%s" % (n[u'name'] or u'?', n[u'type'] or u'?', n[u'address'] or u'?', mark)
    listing = u', '.join(fmt(n) for n in nodes)
    if not node_address:
        raise ValueError(
            u"The node address does not contain the IP, so ipAddress alone cannot pick the PLC. The gateway scan "
            u"found %d node(s): %s. Repeat with nodeAddress set to one of them." % (len(nodes), listing))
    want = node_address.strip().lower()
    hit = [i for i, n in enumerate(nodes) if (n[u'address'] or u'').strip().lower() == want]
    if not hit:
        raise ValueError(u"Node address '%s' is not among the %d node(s) of the gateway scan: %s." % (
            node_address, len(nodes), listing))
    n = nodes[hit[0]]
    if same_device_kind(project_ident, n[u'ident']) is False:
        raise ValueError(
            u"Node '%s' (%s) is a '%s', not the device of the project (type %s, id %s). Not connected." % (
                n[u'name'], n[u'address'], n[u'type'], project_ident[0], project_ident[1]))
    return hit[0]


def _scan_project_device(primary_project, gateway_name=u''):
    """(device, gateway, nodes, project_ident) for the project device.

    gateway_name: the gateway to scan (default: the device's). nodes are dicts
    {name, type, address, ident}. Raises RuntimeError when there is no device
    or gateway, or the scan fails or is empty.
    """
    import scriptengine as se

    device = None
    for child in primary_project.get_children(True):
        if (hasattr(child, 'set_gateway_and_address')
                and hasattr(child, 'get_gateway')):
            device = child
            break
    if device is None:
        raise RuntimeError("No device in the project supports set_gateway_and_address.")
    gw_guid = None if gateway_name else device.get_gateway()
    target_gw = None
    for g in se.online.gateways:
        try:
            if (gateway_name and g.name == gateway_name) or (not gateway_name and g.guid == gw_guid):
                target_gw = g
                break
        except Exception:
            continue
    if target_gw is None:
        raise RuntimeError("Gateway '%s' was not found." % (gateway_name or 'of the device'))
    try:
        scan = list(target_gw.perform_network_scan())
    except Exception as e:
        raise RuntimeError("Gateway scan failed: %s. Not connected." % e)
    if not scan:
        raise RuntimeError("The gateway scan found no node. Not connected.")
    nodes = [{u'name': unicode(getattr(n, 'device_name', u'') or u''),
              u'type': unicode(getattr(n, 'type_name', u'') or u''),
              u'address': unicode(getattr(n, 'address', u'') or u''),
              u'ident': _ident(unicode(getattr(n, 'device_id', u'')))} for n in scan]
    try:
        project_ident = _ident(unicode(device.get_device_identification()))
    except Exception:
        project_ident = None
    return device, target_gw, nodes, project_ident


def _kind_warning(project_ident, node):
    """Warning text when the device kind of node cannot be checked, else None."""
    if same_device_kind(project_ident, node[u'ident']) is None:
        return (u"the device kind of node '%s' (%s) could not be compared with the project device; "
                u"check that it is the intended PLC" % (node[u'name'] or u'?', node[u'address']))
    return None


def resolve_device_address(primary_project, node_address=u'', ip_address=u'', gateway_name=u''):
    """Set the project device to the node chosen from the gateway scan.

    The device is changed only after a node was chosen. Returns (address,
    warning or None); raises RuntimeError when the scan fails or
    choose_scan_node refuses (wrong device kind included).
    """
    device, target_gw, nodes, project_ident = _scan_project_device(primary_project, gateway_name)
    try:
        target = nodes[choose_scan_node(nodes, node_address, ip_address, project_ident)]
    except ValueError as e:
        raise RuntimeError(e.message)
    # Writing the address marks the project as changed even when it is the
    # same (probe L1): then shutdown and open_project would see unsaved
    # changes the user never made. Write only when gateway or node differ.
    same = False
    try:
        cur_addr = unicode(device.get_address() or u'').strip().lower()
        cur_gw = unicode(device.get_gateway() or u'').lower()
        same = cur_addr == target[u'address'].strip().lower() and cur_gw == unicode(target_gw.guid).lower()
    except Exception as e:
        print("DEBUG: resolve_device_address: current address unreadable: %s" % e)
    if same:
        print("DEBUG: resolve_device_address: '%s' node '%s' is already set" % (target[u'name'], target[u'address']))
    else:
        device.set_gateway_and_address(target_gw.name, target[u'address'])
        print("DEBUG: resolve_device_address: '%s' -> node '%s'" % (target[u'name'], target[u'address']))
    return target[u'address'], _kind_warning(project_ident, target)


def check_saved_address(primary_project):
    """Device kind check for a login with the address saved in the project.

    Not in simulation (no node). Returns a warning or None; raises
    RuntimeError when the node is of another device kind (no login then).
    """
    device = None
    for child in primary_project.get_children(True):
        if hasattr(child, 'get_address') and hasattr(child, 'get_gateway'):
            device = child
            break
    if device is None:
        return None
    try:
        if device.get_simulation_mode():
            return None
    except Exception:
        pass
    saved = unicode(device.get_address() or u'').strip()
    if not saved:
        return u"the project device has no saved address; the device kind was not checked"
    try:
        device, target_gw, nodes, project_ident = _scan_project_device(primary_project)
    except RuntimeError as e:
        return u"the device kind was not checked (%s)" % unicode(e).rstrip(u'.')
    hit = [n for n in nodes if n[u'address'].strip().lower() == saved.lower()]
    if not hit:
        return (u"the saved node '%s' is not in the gateway scan (%s); the device kind was not checked"
                % (saved, u', '.join(u"'%s' (%s)" % (n[u'name'], n[u'address']) for n in nodes)))
    n = hit[0]
    if same_device_kind(project_ident, n[u'ident']) is False:
        raise RuntimeError(
            u"Node '%s' (%s) saved in the project is a '%s', not the device of the project (type %s, id %s). Not connected."
            % (n[u'name'], n[u'address'], n[u'type'], project_ident[0], project_ident[1]))
    return _kind_warning(project_ident, n)


_MCP_EXPLICIT_CRED_KEY = 'codesys-mcp.explicit-credentials-user'


_ZERO_ID = u'00000000-0000-0000-0000-000000000000'


def ol_internals():
    """(OnlineMgr, LanguageModelMgr) of OnlineManager.plugin, or RuntimeError.

    Internal API (reflection, SP20 P5), no stub: OnlineMgr.GetApplication(guid)
    is the IDE's online application (IsLoggedIn, Login(bool), CodeId, DataId);
    LanguageModelMgr.GetCompileContext(guid) has the project's CodeId / DataId.
    """
    import System
    from System.Reflection import BindingFlags
    asms = [a for a in System.AppDomain.CurrentDomain.GetAssemblies()
            if a.GetName().Name == 'OnlineManager.plugin']
    env = asms[0].GetType('_3S.CoDeSys.OnlineManager.APEnvironment') if asms else None
    if env is None:
        raise RuntimeError("OnlineManager internals not reachable in this CODESYS version")
    flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
    om = env.GetProperty('OnlineMgr', flags).GetValue(None, None)
    lm = env.GetProperty('LanguageModelMgr', flags).GetValue(None, None)
    if om is None or lm is None:
        raise RuntimeError("OnlineManager internals not reachable in this CODESYS version")
    return om, lm


def compare_plc_code(target_app, ioa, lm):
    """Compare the code on the PLC (ioa, logged in) with the project code.

    Generates the project code first: without it the compile context holds
    the ids of the last code generation, a build() alone leaves them 0
    (probe V4). Returns {same: True/False/None, plc, project, reason}.
    """
    plc = (unicode(ioa.CodeId), unicode(ioa.DataId))
    if plc[0] == _ZERO_ID:
        return {u'same': None, u'plc': plc[0], u'project': None,
                u'reason': u'the PLC reported no code id'}
    try:
        target_app.generate_code()
    except Exception as e:
        return {u'same': None, u'plc': plc[0], u'project': None,
                u'reason': u'code generation failed (%s)' % e}
    cc = lm.GetCompileContext(target_app.guid)
    if cc is None:
        # generate_code does not raise on compile errors; the context is gone.
        return {u'same': None, u'plc': plc[0], u'project': None,
                u'reason': u'the project does not compile'}
    proj = (unicode(cc.CodeId), unicode(cc.DataId))
    return {u'same': plc == proj, u'plc': plc[0], u'project': proj[0], u'reason': u''}


def login_without_transfer(target_app, internals=None):
    """Log in to target_app without transferring code; compare the code.

    The scripting login(OnlineChangeOption.Keep) is documented as "do not
    online update, do not download" but on SP20 P5 performs an online change
    when the project differs from the PLC (0.23.1, F1, seen three times).
    The IDE's own application login (OnlineApplication.Login(False)) logs in
    and leaves the code alone; the choice "download / online change" is made
    by the layers above it. There is no fallback to Keep: without the
    internals the call fails and nothing is changed.

    Returns the compare_plc_code dict plus u'loggedIn': True.
    """
    try:
        om, lm = internals or ol_internals()
    except Exception as e:
        raise RuntimeError(
            u"%s. Not logged in: the scripting login could change the PLC code "
            u"(it does an online change when the project differs). Log in in the "
            u"IDE (Online -> Login) instead." % unicode(e).rstrip(u'.'))
    ioa = om.GetApplication(target_app.guid)
    if ioa is None:
        raise RuntimeError(u"No online application for '%s'." % target_app.get_name())
    if not ioa.IsLoggedIn:
        ok = with_executor(ioa.Login, False)
        if not ok or not ioa.IsLoggedIn:
            raise RuntimeError(u"Login to '%s' failed; nothing was transferred to the PLC."
                               % target_app.get_name())
    res = compare_plc_code(target_app, ioa, lm)
    res[u'loggedIn'] = True
    return res


def code_check_line(res):
    """One 'Code: ...' line for the tool reply."""
    if res.get(u'same') is True:
        return u"Code: the project code is the code on the PLC."
    if res.get(u'same') is False:
        return (u"Code: the project differs from the code on the PLC; nothing was transferred. "
                u"Values are those of the PLC code; download_to_device transfers the project.")
    return u"Code: not compared (%s); nothing was transferred." % res.get(u'reason', u'')


def apply_device_credentials():
    """Set the default login credentials before an online operation.

    Order:
      1. An explicit set_credentials call in this CODESYS process wins
         (it leaves the user name - never the password - in AppDomain
         data under _MCP_EXPLICIT_CRED_KEY); nothing is changed here.
      2. Env CODESYS_DEVICE_USER / CODESYS_DEVICE_PASSWORD, read from
         the CODESYS process environment (inherited from the MCP
         server), so the password is never written into a script file.
      3. Neither: nothing is set (runtime without user management).

    Prints one INFO line naming the source (never the password).
    Returns 'explicit', 'env' or 'none'.
    """
    from System import AppDomain, Environment
    try:
        explicit_user = AppDomain.CurrentDomain.GetData(_MCP_EXPLICIT_CRED_KEY)
    except Exception:
        explicit_user = None
    if explicit_user:
        print("INFO: device credentials: from set_credentials (user='%s')" % explicit_user)
        return 'explicit'

    user = Environment.GetEnvironmentVariable('CODESYS_DEVICE_USER') or ''
    if not user.strip():
        print("INFO: device credentials: none (CODESYS_DEVICE_USER not set in the CODESYS process)")
        return 'none'
    password = Environment.GetEnvironmentVariable('CODESYS_DEVICE_PASSWORD') or ''

    import scriptengine as se
    if not hasattr(se, 'online') or not hasattr(se.online, 'set_default_credentials'):
        raise RuntimeError(
            "CODESYS_DEVICE_USER is set, but scriptengine.online."
            "set_default_credentials is not available in this CODESYS version."
        )
    # Set them in the current execution too (harmless), but the call
    # that counts is the one with_executor makes inside its frame.
    try:
        se.online.set_default_credentials(user, password)
    except Exception as e:
        if 'Stack empty' not in str(e):
            raise
    _ENV_CREDS_STATE['active'] = True
    print("INFO: device credentials: from env CODESYS_DEVICE_USER (user='%s'), "
          "set inside every online executor frame" % user)
    return 'env'


# Set by apply_device_credentials when the env source is selected;
# with_executor then (re)applies the env credentials in its frame.
_ENV_CREDS_STATE = {'active': False}


def _set_env_credentials_here():
    """Apply the env credentials in the CURRENT script execution.

    No-op unless apply_device_credentials selected the env source.
    Never prints the password.
    """
    if not _ENV_CREDS_STATE.get('active'):
        return
    from System import Environment
    user = Environment.GetEnvironmentVariable('CODESYS_DEVICE_USER') or ''
    if not user.strip():
        return
    password = Environment.GetEnvironmentVariable('CODESYS_DEVICE_PASSWORD') or ''
    import scriptengine as se
    se.online.set_default_credentials(user, password)


def ensure_online_connection(primary_project):
    """Return (online_application, target_app) for the given project.

    Handles "no active application" and the CODESYS V3 "Stack empty"
    bug described in the module docstring. Raises a `RuntimeError`
    with actionable text if neither the direct path nor the
    ExecuteSource fallback can produce an online application.
    """
    print("DEBUG: ensure_online_connection")
    apply_device_credentials()

    target_app = primary_project.active_application
    if not target_app:
        for child in primary_project.get_children(True):
            if hasattr(child, 'is_application') and child.is_application:
                target_app = child
                break
    if not target_app:
        raise RuntimeError(
            "No application found in the project. Right-click an "
            "Application node in the IDE and choose 'Set Active "
            "Application'."
        )

    app_name = getattr(target_app, 'get_name', lambda: '?')()
    print("DEBUG: target_app: '%s'" % app_name)

    # Make active_application authoritative. Some "Stack empty"
    # paths trace back to project/active-app disagreement; this
    # assignment is idempotent when the right app is already active.
    try:
        primary_project.active_application = target_app
    except Exception as _e:
        print("DEBUG: could not set active_application: %s" % _e)

    import scriptengine as se
    if not hasattr(se, 'online'):
        raise RuntimeError(
            "This CODESYS version does not expose 'scriptengine.online'. "
            "Need SP14+ with the Python scripting API."
        )

    # 1. Direct call. Succeeds when the executor stack is already
    #    populated (e.g. user clicked Online -> Login in the IDE
    #    earlier this session, or the calling context is already
    #    inside an ExecuteSource frame).
    try:
        oa = se.online.create_online_application(target_app)
        if oa is not None:
            print("DEBUG: create_online_application OK (direct)")
            return oa, target_app
    except Exception as direct_err:
        msg = str(direct_err)
        if 'Stack empty' not in msg:
            # Genuine error (auth/network/version/...). Surface as-is.
            raise RuntimeError(
                "create_online_application failed for '%s': %s. For "
                "simulation, call set_simulation_mode(enable=True) "
                "first; for a real PLC, ensure the gateway/address is "
                "set on the device." % (app_name, direct_err)
            )
        print("DEBUG: Stack empty on direct call; falling back to ExecuteSource")

    # 2. ExecuteSource fallback. Drives the executor lifecycle so
    #    the inner source sees a populated _executionStack.
    executor = _get_online_executor()
    if executor is None:
        raise RuntimeError(
            "create_online_application raised 'Stack empty' and the "
            "ExecuteSource fallback is unavailable (scriptengine."
            "online._executor field could not be resolved via "
            "reflection - likely renamed in this CODESYS version). "
            "Manual workaround: click Online -> Login once in the "
            "IDE for this session."
        )

    try:
        oa = with_executor(se.online.create_online_application, target_app)
    except Exception as fallback_err:
        raise RuntimeError(
            "create_online_application failed for '%s' even via "
            "ExecuteSource: %s. Manual workaround: click "
            "Online -> Login once in the IDE for this session." % (
                app_name, fallback_err
            )
        )

    if oa is None:
        raise RuntimeError(
            "create_online_application returned None for '%s'." % app_name
        )

    print("DEBUG: create_online_application OK (via ExecuteSource)")
    return oa, target_app
