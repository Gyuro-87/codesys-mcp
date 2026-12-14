# Native backup / restore of a project object (POU with its children).
#
# Same mechanism as the visualization tools (_visu_utils.vu_backup /
# vu_restore, live-verified on SP20 P5): a recursive export_native next to the
# project file and a replace import into the parent. Kept separate from
# _visu_utils on purpose so the verified visualization code is not touched.
# Always export recursively (pitfall 16: a non-recursive export drops children
# on import).


def bk_backup(project, obj, suffix=u'.pou-backup'):
    """Recursive native export of obj to <project dir>/<project name><suffix>/."""
    import os
    import System
    proj = _to_unicode(project.path)
    d = os.path.join(os.path.dirname(proj), os.path.splitext(os.path.basename(proj))[0] + suffix)
    if not os.path.isdir(d):
        os.makedirs(d)
    stamp = System.DateTime.Now.ToString("yyyyMMdd-HHmmss-fff")
    path = os.path.join(d, u"%s-%s.export" % (_to_unicode(obj.get_name()), stamp))
    # export_native asks a modal question when the file exists (pitfall 27).
    n = 1
    while os.path.exists(path):
        n += 1
        path = os.path.join(d, u"%s-%s-%d.export" % (_to_unicode(obj.get_name()), stamp, n))
    obj.export_native(path, True)
    return path


def bk_child(parent, name):
    for c in parent.get_children(False):
        try:
            if _to_unicode(c.get_name()).lower() == _to_unicode(name).lower():
                return c
        except Exception:
            pass
    return None


def bk_restore(parent, name, backup_path):
    """Remove the current object called name (if any) and import the backup."""
    import scriptengine as _se
    cur = bk_child(parent, name)
    if cur is not None:
        cur.remove()
    errors = []

    class Handler(_se.NativeImportHandler):
        def conflict(self, n, existingObject, newguid):
            return _se.NativeImportResolve.replace

        def progress(self, n, pastedObject, exception):
            if exception:
                errors.append(_to_unicode(exception))

        def skipped(self, n):
            errors.append(u"skipped %s" % (n,))

    parent.import_native(backup_path, None, Handler())
    if errors:
        raise RuntimeError("restore reported: %s" % "; ".join(errors))
    if bk_child(parent, name) is None:
        raise RuntimeError("'%s' missing after restore" % name)
