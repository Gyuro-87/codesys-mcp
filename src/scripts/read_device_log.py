import sys, scriptengine as script_engine, traceback

# Read the PLC log (0.25.0, dev/SPEC_DIAGNOSTICS.md 3.1 P2).
# There is no scripting API for the log (P1). The IDE's Log tab uses
# _3S.CoDeSys.Core.Online.ILoggerServiceHandler from
# OnlineMgr.GetOnlineDevice(deviceGuid).CreateLoggerServiceHandler().
# Its Begin/End requests complete only while the primary thread pumps
# messages: the wait loop calls system.delay(10), hard limit 10 s.
# A handler accumulates entries over repeated requests: one new handler per
# request, entries de-duplicated by EntryHandle.
# Filtering, ordering and the limit are done in TypeScript (device-log.ts).

LOGGER_NAME = "{LOGGER_NAME}"

_DL_LIMIT_S = 10.0

_DL_SEVERITY = {
    'DebugMessages': u'debug',
    'Informations': u'info',
    'Warnings': u'warning',
    'Errors': u'error',
    'LoggingError': u'error',
    'Exceptions': u'exception',
}


class LogRefused(Exception):
    pass


def _dl_wait(ar, what):
    import time
    t0 = time.time()
    while not ar.IsCompleted:
        if time.time() - t0 > _DL_LIMIT_S:
            raise RuntimeError(
                u"No connection to the device: the PLC did not answer the %s request within %d s."
                % (what, int(_DL_LIMIT_S)))
        script_engine.system.delay(10)
    return ar


def _dl_handler(om, device):
    od = om.GetOnlineDevice(device.guid)
    if od is None:
        raise RuntimeError(u"No online device for '%s'." % device.get_name())
    if not getattr(od, 'IsConnected', False):
        raise RuntimeError(u"No connection to the device '%s'. Call connect_to_device first." % device.get_name())
    if not hasattr(od, 'CreateLoggerServiceHandler'):
        raise RuntimeError(u"Reading the PLC log is not available in this CODESYS version (no logger service).")
    h = od.CreateLoggerServiceHandler()
    if h is None:
        raise RuntimeError(u"The device '%s' offers no logger service." % device.get_name())
    return h


def _dl_timestamp(dt):
    """(text, zone known). Never converted: the PLC's value as delivered."""
    import System
    try:
        text = _to_unicode(dt.ToString('yyyy-MM-ddTHH:mm:ss.fff', System.Globalization.CultureInfo.InvariantCulture))
    except Exception:
        return None, False
    if dt.Kind == System.DateTimeKind.Utc:
        return text + u'Z', True
    return text, False


def _dl_severity_field(entry):
    from System.Reflection import BindingFlags
    try:
        return entry.GetType().GetField('_severity', BindingFlags.NonPublic | BindingFlags.Instance)
    except Exception:
        return None


def _dl_operation_state(oa):
    try:
        return int(with_executor(lambda: oa.operation_state))
    except Exception:
        return None


try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    online_app, target_app = ensure_online_connection(primary_project)
    if not ot_logged_in(online_app):
        # The IDE logs out by itself when the runtime stops (acceptance D6).
        raise LogRefused(u"Not logged in to the PLC: call connect_to_device first. If it was logged in, "
                         u"the connection was lost (PLC runtime stopped?).")
    device = as_device(primary_project)
    om, lm = ol_internals()
    import System

    h = _dl_handler(om, device)
    names = [_to_unicode(n) for n in (h.EndGetLoggerNames(_dl_wait(h.BeginGetLoggerNames(None, None), u'logger list')) or [])]
    wanted = LOGGER_NAME.strip() if LOGGER_NAME != "{" + "LOGGER_NAME}" else u''
    if wanted:
        logger = None
        for n in names:
            if n.lower() == wanted.lower():
                logger = n
        if logger is None:
            raise LogRefused(u"Unknown logger '%s'. Loggers on the PLC: %s." % (wanted, u', '.join(names) or u'none'))
    else:
        logger = u'PlcLog' if u'PlcLog' in names else (names[0] if names else u'PlcLog')

    h = _dl_handler(om, device)
    ar = _dl_wait(h.BeginGetLoggerEntries(None, None, System.UInt32(0), System.DateTime.MinValue, logger), u'log entries')
    raw = list(h.EndGetLoggerEntries(ar) or [])

    seen = set()
    entries = []
    cmp_ids = set()
    zone_known = True
    sev_field = _dl_severity_field(raw[0]) if raw else None
    for e in raw:
        handle = int(e.EntryHandle)
        if handle in seen:
            continue
        seen.add(handle)
        item = {u'handle': handle}
        ts, known = _dl_timestamp(e.TimeStamp)
        if ts is not None:
            item[u'timestamp'] = ts
            zone_known = zone_known and known
        if sev_field is not None:
            sev = _DL_SEVERITY.get(str(sev_field.GetValue(e)))
            if sev:
                item[u'severity'] = sev
        cid = int(e.CmpID)
        item[u'componentId'] = cid
        cmp_ids.add(cid)
        if int(e.ErrorID):
            item[u'errorId'] = int(e.ErrorID)
        item[u'text'] = _to_unicode(e.Info or u'')
        entries.append(item)
    entries.sort(key=lambda x: x[u'handle'])

    components = {}
    if cmp_ids:
        try:
            h = _dl_handler(om, device)
            ids = System.Array[System.UInt32]([System.UInt32(i) for i in sorted(cmp_ids)])
            ht = h.EndGetComponentName(_dl_wait(h.BeginGetComponentName(None, None, ids), u'component name'))
            for k in ht.Keys:
                components[int(k)] = _to_unicode(ht[k])
        except Exception as ce:
            print("WARN: component names not read: %s" % ce)
    for item in entries:
        cid = item.pop(u'componentId')
        item[u'component'] = components.get(cid) or unicode(cid)

    ops = _dl_operation_state(online_app)
    res = {
        u'target': ot_target(primary_project, target_app),
        u'logger': logger,
        u'loggers': names,
        u'entries': entries,
        u'timezoneKnown': bool(entries) and zone_known,
        u'applicationState': ot_state(online_app),
    }
    if ops is not None:
        res[u'exceptionActive'] = bool(ops & 32)
    emit_result(res)
    print("SCRIPT_SUCCESS: %d log entries read from %s." % (len(entries), logger))
    sys.exit(0)
except LogRefused as e:
    print("LOG_ERROR: %s" % e)
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
