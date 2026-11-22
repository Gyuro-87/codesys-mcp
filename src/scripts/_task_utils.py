# Task configuration helpers for list_tasks / configure_task.
#
# Known API (used by create_project_device.py, live-verified on SP20 P5):
#   app.create_task_configuration(), tc.create_task(name),
#   task.kind_of_task = script_engine.KindOfTask.Cyclic, task.interval = 't#20ms',
#   task.pous.add(name).
# Live-verified on SP20 P5 (0.10.0 smoke run 2): enumerating task.pous,
# task.pous.insert(index, name), writing task.priority. task.pous.remove(item)
# returned without error and removed nothing (see tk_remove_call).
# Not yet verified: writing task.event. Failures there raise with the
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
    """Remove one program call and verify it is gone; returns the call that worked.

    task.pous.remove(item) is a silent no-op on SP20 P5 (the list hands out new
    proxy objects, so the item never compares equal). The candidates below are
    each verified by re-reading the call list; the reply reports which one
    worked so the list can be cut to that one after a live run.
    """
    pous = task.pous
    before = tk_pou_names(task)
    if name not in before:
        raise ValueError("'%s' is not called by the task." % name)
    want = before.count(name) - 1
    idx = before.index(name)
    tried = []

    def _by_del():
        del pous[idx]

    def _by_remove_name():
        pous.remove(name)

    def _by_remove_at():
        pous.RemoveAt(idx)

    def _by_remove_item():
        pous.remove(list(pous)[idx])

    for label, fn in ((u'del pous[i]', _by_del), (u'pous.remove(name)', _by_remove_name),
                      (u'pous.RemoveAt(i)', _by_remove_at), (u'pous.remove(item)', _by_remove_item)):
        try:
            fn()
        except Exception as e:
            tried.append(u"%s: %s" % (label, _to_unicode(e)))
            continue
        now = tk_pou_names(task)
        if now.count(name) == want and len(now) == len(before) - 1:
            return label
        if len(now) != len(before):
            raise RuntimeError("'%s' removal via %s changed the list unexpectedly: [%s]" % (name, label, u", ".join(now)))
        tried.append(u"%s: no effect" % label)
    item = list(pous)[idx]
    raise RuntimeError("Could not remove '%s' from the task. Tried: %s. task.pous (%s) members: %s; item (%s) members: %s" % (
        name, u"; ".join(tried), type(pous).__name__, tk_api(pous), type(item).__name__, tk_api(item)))
