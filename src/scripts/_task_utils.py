# Task configuration helpers for list_tasks / configure_task.
#
# Known API (used by create_project_device.py, live-verified on SP20 P5):
#   app.create_task_configuration(), tc.create_task(name),
#   task.kind_of_task = script_engine.KindOfTask.Cyclic, task.interval = 't#20ms',
#   task.pous.add(name).
# Live-verified on SP20 P5 (0.10.0 smoke run 2): enumerating task.pous,
# task.pous.insert(index, name), writing task.priority and task.event.
# task.pous.remove(pou_name) is a silent no-op; tk_remove_call uses remove(index). Failures there raise with the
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


def tk_remove_call(task, name):
    """Remove one program call by index and verify the result; returns the call used.

    ScriptPouObjectList (SP20 P5, no stub; signatures read by reflection):
    add(pou_name, comment), insert(index, pou_name, comment),
    replace(index, pou_name, comment), remove(Int32 index), remove(String pou_name),
    Item -> IList of tuples; iterating yields the names. remove(pou_name)
    returns without error and removes nothing, remove(index) is the working call.
    """
    pous = task.pous
    before = tk_pou_names(task)
    if name not in before:
        raise ValueError("'%s' is not called by the task." % name)
    idx = before.index(name)
    pous.remove(int(idx))
    now = tk_pou_names(task)
    expected = before[:idx] + before[idx + 1:]
    if now != expected:
        raise RuntimeError("Removing '%s' (index %d) did not give the expected calls: expected [%s], got [%s]." % (
            name, idx, u", ".join(expected), u", ".join(now)))
    return u'remove(index)'
