# Library documentation helpers for search_libraries / get_library_info.
#
# Found by reflection on SP20 P5 (probes in the 0.12.0 work, see CHANGELOG):
# - Referenced libraries (and their dependencies) are in the compiler's
#   language model: LibManObject.plugin APEnvironment.LanguageModelMgr
#   .LibraryContexts (IPreCompileContext: LibraryPath, Namespace,
#   AllSignatures). A signature (ISignature) has Name, POUType, LibraryPath,
#   Comment (documentation), Attributes, Inputs / Outputs / InOuts (variables
#   with Name, Type, Comment, Initial, Attributes), SubSignatures. Works for
#   compiled libraries as well.
# - Installed libraries: scriptengine.librarymanager.get_all_libraries(False)
#   (title, displayname, version, company, default_namespace); their element
#   names and comments (no variables) via the GlobalLibraryBrowser
#   (ctor(IManagedLibraryManager, IProgressCallback, bool newestVersionsOnly),
#   ~6 s for ~1000 libraries).

import re as _lb_re

# Library browser node types that are not elements (folders are walked into).
_LB_FOLDER = u'738bea1e-99bb-4f04-90bb-a7a567e74e3a'
_LB_SKIP = (u'9001d745-b9c5-4d77-90b7-b29c3f77a23b',  # image
            u'a56744ff-693f-4597-95f9-0e1c529fffc2',  # image pool entry
            u'8753fe6f-4a22-4320-8103-e553c4fc8e04',  # project settings
            u'085afe48-c5d8-4ea5-ab0d-b35701fa6009')  # project information


def _lb_apenv():
    import System
    asms = [a for a in System.AppDomain.CurrentDomain.GetAssemblies() if a.GetName().Name == 'LibManObject.plugin']
    if not asms:
        raise RuntimeError("Library manager internals not reachable (LibManObject.plugin not loaded).")
    return asms[0].GetType('_3S.CoDeSys.LibManObject.APEnvironment')


def _lb_static(name):
    from System.Reflection import BindingFlags
    flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
    return _lb_apenv().GetProperty(name, flags).GetValue(None, None)


def lb_contexts():
    """Language-model contexts of the libraries loaded for the open project, de-duplicated by path."""
    seen = set()
    out = []
    for cx in list(_lb_static('LanguageModelMgr').LibraryContexts):
        try:
            path = _to_unicode(cx.LibraryPath)
        except Exception:
            continue
        if not path or path.lower() in seen:
            continue
        seen.add(path.lower())
        out.append(cx)
    return out


def lb_direct_references(project):
    """Lower-cased effective resolutions of the references in all Library Managers."""
    out = set()
    for o in project.get_children(True):
        if not getattr(o, 'is_libman', False):
            continue
        try:
            for r in o.references:
                res = _to_unicode(getattr(r, 'effective_resolution', None) or getattr(r, 'name', u''))
                out.add(res.lower())
        except Exception:
            pass
    return out


def lb_title(path):
    return _to_unicode(path).split(u',')[0].strip()


def lb_match_library(query, path, namespace):
    q = _to_unicode(query).strip().lower()
    p = _to_unicode(path).lower()
    return q == p or q == lb_title(p) or q == _to_unicode(namespace or u'').lower()


def _lb_attrs(x):
    try:
        return [_to_unicode(a) for a in (x.Attributes or [])]
    except Exception:
        return []


# Attributes that hide the element itself. Not 'hide_all_locals' (only the
# locals of a POU; the Standard timers / counters carry it, smoke run 1).
def lb_hidden(x):
    return any([a.strip().lower() in (u'hide', u'conditionalshow') for a in _lb_attrs(x)])


def lb_attributes(x):
    """Attribute names without the internal comment markers (''NORMAL__COMMENT)."""
    return [a for a in _lb_attrs(x) if a and not a.startswith(u"''")]


def lb_signatures(cx):
    try:
        return list(cx.AllSignatures)
    except Exception:
        return []


def lb_summary(comment):
    for line in _to_unicode(comment or u'').replace(u'\r', u'').split(u'\n'):
        line = line.strip()
        if line and not line.startswith(u'..'):
            return line
    return u''


def _lb_vars(coll):
    out = []
    try:
        items = list(coll or [])
    except Exception:
        return out
    for v in items:
        def g(n):
            try:
                val = getattr(v, n)
            except Exception:
                return None
            return _to_unicode(val) if val is not None else None
        out.append({u'name': g('OrgName') or g('Name'), u'type': g('Type'), u'comment': g('Comment') or u'',
                    u'initial': g('Initial'), u'hidden': lb_hidden(v)})
    return out


def lb_sig_info(sig, full=False):
    info = {u'name': _to_unicode(getattr(sig, 'OrgName', None) or sig.Name), u'kind': _to_unicode(sig.POUType),
            u'library': _to_unicode(sig.LibraryPath), u'summary': lb_summary(sig.Comment), u'hidden': lb_hidden(sig)}
    if full:
        info[u'comment'] = _to_unicode(sig.Comment or u'')
        info[u'inputs'] = _lb_vars(getattr(sig, 'Inputs', None))
        info[u'outputs'] = _lb_vars(getattr(sig, 'Outputs', None))
        info[u'inouts'] = _lb_vars(getattr(sig, 'InOuts', None))
        # Locals (VAR): internal state such as TON.M / STARTTIME; shown only with includeHidden.
        info[u'locals'] = _lb_vars(getattr(sig, 'Locals', None))
        info[u'attributes'] = lb_attributes(sig)
        members = []
        try:
            for s in list(sig.SubSignatures or []):
                n = getattr(s, 'OrgName', None) or getattr(s, 'Name', None)
                if n is not None:
                    members.append({u'name': _to_unicode(n), u'kind': _to_unicode(getattr(s, 'POUType', u'')),
                                    u'summary': lb_summary(getattr(s, 'Comment', u'')), u'hidden': lb_hidden(s)})
        except Exception:
            pass
        info[u'members'] = members
    return info


def lb_browser_libraries():
    """GlobalLibraryBrowser over the newest version of every installed library (~6 s)."""
    import System
    from System.Reflection import BindingFlags
    t = _lb_apenv().Assembly.GetType('_3S.CoDeSys.LibManObject.GlobalLibraryBrowser')
    ctor = t.GetConstructors(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)[0]
    inst = ctor.Invoke(System.Array[object]([_lb_static('ManagedLibraryMgr'), None, True]))
    return list(inst.Libraries)


def lb_browser_elements(blib, out, path=u''):
    """Element nodes (name, comment) of a browser library; folders are walked into."""
    for n in list(blib.Nodes):
        tg = _to_unicode(n.TypeGuid).lower()
        if tg in _LB_SKIP:
            continue
        name = _to_unicode(n.Name)
        if tg == _LB_FOLDER:
            lb_browser_elements(n, out, u'%s%s/' % (path, name))
            continue
        if getattr(n, 'IsHidden', False):
            continue
        out.append({u'name': name, u'folder': path.rstrip(u'/'), u'comment': _to_unicode(n.Comment or u''),
                    u'summary': lb_summary(n.Comment)})
    return out
