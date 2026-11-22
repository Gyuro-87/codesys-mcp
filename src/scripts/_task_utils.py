# Task configuration helpers for list_tasks / configure_task.
#
# Known API (used by create_project_device.py, live-verified on SP20 P5):
#   app.create_task_configuration(), tc.create_task(name),
#   task.kind_of_task = script_engine.KindOfTask.Cyclic, task.interval = 't#20ms',
#   task.pous.add(name).
# Live-verified on SP20 P5 (0.10.0 smoke run 2): enumerating task.pous,
# task.pous.insert(index, name), writing task.priority and task.event.
# task.pous cannot remove (remove(pou_name) no-op, remove(index) raises);
# tk_remove_call goes through the object manager instead. Failures there raise with the
# public members of the object (tk_api) so a smoke test shows the real API.

import re as _tk_re


def tk_api(obj):
    try:
        return u", ".join([n for n in dir(obj) if not n.startswith('_')])
    except Exception:
        return u"?"


def tk_application(project, app_path):
    if app_path:
        app = find_object_by_path_robust(project, app_path, "application")
        if app is None:
            raise ValueError("Application not found: %s" % app_path)
        return app
    app = getattr(project, 'active_application', None)
    if app is None:
        raise RuntimeError("No active application; pass applicationPath.")
    return app


def tk_task_config(app):
    for c in app.get_children(False):
        if hasattr(c, 'create_task'):
            return c
    return None


def tk_tasks(tc):
    if tc is None:
        return []
    return [c for c in tc.get_children(False) if hasattr(c, 'kind_of_task')]


def tk_pou_names(task):
    names = []
    for p in task.pous:
        n = getattr(p, 'name', None)
        names.append(_to_unicode(n if n is not None else p))
    return names


def tk_describe(task):
    def _get(name):
        try:
            v = getattr(task, name)
        except Exception:
            return None
        return _to_unicode(v) if v is not None else None
    return {
        u'name': _to_unicode(task.get_name()),
        u'kind': _get('kind_of_task'),
        u'interval': _get('interval'),
        u'priority': _get('priority'),
        u'event': _get('event'),
        u'pous': tk_pou_names(task),
    }


_TK_COMMENT = _tk_re.compile(r'\(\*.*?\*\)|//[^\n]*|\{[^}]*\}', _tk_re.S)


def tk_pou_kind(obj):
    """'PROGRAM' / 'FUNCTION_BLOCK' / 'FUNCTION' / ... from the declaration header, or None."""
    doc = getattr(obj, 'textual_declaration', None)
    if doc is None or not hasattr(doc, 'text'):
        return None
    text = _TK_COMMENT.sub(u' ', _to_unicode(doc.text or u''))
    m = _tk_re.match(r'\s*([A-Za-z_]+)', text)
    return m.group(1).upper() if m else None


def tk_find_pou(app, ref):
    """Resolve a POU name (or a path whose last segment is the name) inside the application."""
    name = ref.replace('\\', '/').strip('/').split('/')[-1]
    hits = []
    for o in app.get_children(True):
        try:
            if o.get_name() == name and hasattr(o, 'textual_declaration'):
                hits.append(o)
        except Exception:
            pass
    return name, hits


def _tk_object_manager():
    """CODESYS object manager (same entry point as _visu_utils.vu_object_manager)."""
    import System
    from System.Reflection import BindingFlags
    asms = [a for a in System.AppDomain.CurrentDomain.GetAssemblies() if a.GetName().Name == 'VisualObject.plugin']
    if not asms:
        raise RuntimeError("CODESYS object manager not reachable (VisualObject.plugin not loaded).")
    t = asms[0].GetType('_3S.CoDeSys.VisualObject.APEnvironment')
    flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
    return t.GetProperty('ObjectMgr', flags).GetValue(None, None)


def _tk_handle_guid(obj):
    import clr
    from System.Reflection import BindingFlags
    flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
    base = clr.GetClrType(type(obj)).GetField('BASE_OBJECT', flags).GetValue(obj)
    return base.handle, base.guid


def tk_remove_call(task, name):
    """Remove one program call and verify the result; returns the route used.

    The scripting list (task.pous, ScriptPouObjectList) cannot remove on
    SP20 P5: remove(pou_name) is a silent no-op and remove(index) raises
    "Cannot remove the specified item because it was not found in the
    specified Collection". The call is removed from the internal task object
    instead: object manager GetObjectToModify -> TaskObject.POUs
    (_3S.CoDeSys.TaskObject.PouObjectList: RemoveAt(int), items with Name)
    -> SetObject. Found by reflection (smoke run 4).
    """
    before = tk_pou_names(task)
    if name not in before:
        raise ValueError("'%s' is not called by the task." % name)
    om = _tk_object_manager()
    handle, guid = _tk_handle_guid(task)
    mo = om.GetObjectToModify(handle, guid)
    try:
        lst = mo.Object.POUs
        idx = -1
        for k in range(lst.Count):
            if _to_unicode(lst[k].Name) == name:
                idx = k
                break
        if idx < 0:
            raise RuntimeError("'%s' not found in the internal call list of the task." % name)
        lst.RemoveAt(idx)
    except Exception:
        om.SetObject(mo, False, None)
        raise
    om.SetObject(mo, True, None)
    now = tk_pou_names(task)
    expected = [n for k, n in enumerate(before) if k != before.index(name)]
    if now != expected:
        raise RuntimeError("Removing '%s' did not give the expected calls: expected [%s], got [%s]." % (
            name, u", ".join(expected), u", ".join(now)))
    return u'object manager (TaskObject.POUs.RemoveAt)'


def tk_rename_call(task, old, new):
    """Replace the call of program old by new at the same position (after a rename)."""
    before = tk_pou_names(task)
    idx = before.index(old)
    tk_remove_call(task, old)
    task.pous.insert(idx, new)
    now = tk_pou_names(task)
    expected = before[:idx] + [new] + before[idx + 1:]
    if now != expected:
        raise RuntimeError("Renaming the call of '%s' in task '%s' gave [%s], expected [%s]." % (
            old, _to_unicode(task.get_name()), u", ".join(now), u", ".join(expected)))
