import sys, scriptengine as script_engine, traceback

# browse_project: flat list of the objects under ROOT_PATH (project root if
# empty), depth-first, with a readable kind. Members of POUs (methods,
# properties, actions) only with INCLUDE_MEMBERS. Glob filtering and
# formatting are done on the TS side (src/browse.ts).

ROOT_PATH = "{ROOT_PATH}"
MAX_DEPTH = "{MAX_DEPTH}"
INCLUDE_MEMBERS = "{INCLUDE_MEMBERS}"  # '1' / '0'

import re as _bp_re
_BP_STRIP = _bp_re.compile(r'\(\*.*?\*\)|//[^\n]*|\{[^}]*\}', _bp_re.S)
_BP_KEYWORDS = (u'PROGRAM', u'FUNCTION_BLOCK', u'FUNCTION', u'METHOD', u'PROPERTY', u'INTERFACE', u'TYPE', u'VAR_GLOBAL')
_BP_POU = (u'PROGRAM', u'FUNCTION_BLOCK', u'FUNCTION', u'INTERFACE')


def _bp_kind(obj, parent_kind=None):
    if parent_kind == u'Task':
        return u'Program call'
    for attr, label in (('is_folder', u'Folder'), ('is_libman', u'Library Manager'),
                        ('is_device', u'Device'), ('is_application', u'Application')):
        try:
            if getattr(obj, attr, False):
                return label
        except Exception:
            pass
    if hasattr(obj, 'create_task'):
        return u'Task Configuration'
    if hasattr(obj, 'kind_of_task'):
        return u'Task'
    decl = pt_doc(obj, u'declaration')
    if decl is not None:
        text = _BP_STRIP.sub(u' ', _to_unicode(decl.text or u''))
        m = _bp_re.match(r'\s*([A-Za-z_]+)', text)
        if m and m.group(1).upper() in _BP_KEYWORDS:
            return m.group(1).upper()
        if parent_kind == u'PROPERTY':
            return u'Accessor'
        return u'Declaration'
    if pt_doc(obj, u'implementation') is not None:
        return u'Action'
    t = _to_unicode(type(obj).__name__)
    return u'Object' if t.startswith(u'ExtendedObject') else t


def _bp_walk(obj, rel, depth, max_depth, members, out, parent_kind=None):
    try:
        children = obj.get_children(False)
    except Exception:
        return
    for c in children:
        name = pt_name(c)
        path = name if not rel else u'%s/%s' % (rel, name)
        kind = _bp_kind(c, parent_kind)
        out.append({u'path': path, u'name': name, u'kind': kind, u'depth': depth})
        if depth >= max_depth:
            continue
        if kind in _BP_POU and not members:
            continue
        _bp_walk(c, path, depth + 1, max_depth, members, out, kind)


try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    root = primary_project
    if ROOT_PATH:
        root = find_object_by_path_robust(primary_project, ROOT_PATH, "root")
        if root is None:
            raise ValueError("Root not found: %s" % ROOT_PATH)
    nodes = []
    _bp_walk(root, u'', 1, int(MAX_DEPTH or 10), INCLUDE_MEMBERS == '1', nodes)
    emit_result({u'root': _to_unicode(ROOT_PATH) or u'(project)', u'nodes': nodes})
    print("SCRIPT_SUCCESS: %d object(s)." % len(nodes))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
