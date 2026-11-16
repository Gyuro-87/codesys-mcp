import sys, re, scriptengine as script_engine, traceback

PARENT_PATH = "{PARENT_PATH}"

_RE_BLOCK_COMMENT = re.compile(r"\(\*.*?\*\)", re.S)
_RE_LINE_COMMENT = re.compile(r"//[^\r\n]*")
_RE_PRAGMA = re.compile(r"\{[^}]*\}")
_RE_SECTION_KW = re.compile(r"\b(?:END_VAR|VAR\w*)\b", re.I)


def _has_decl(decl):
    # Comments and pragmas may contain ':' -> strip them first; then drop the
    # VAR_* / END_VAR keywords so single-line declarations
    # ("VAR_IN_OUT x : INT; END_VAR") are recognised as well.
    s = _RE_BLOCK_COMMENT.sub(" ", decl)
    s = _RE_LINE_COMMENT.sub(" ", s)
    s = _RE_PRAGMA.sub(" ", s)
    s = _RE_SECTION_KW.sub(" ", s)
    return ":" in s


try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    root = primary_project
    if PARENT_PATH:
        root = find_object_by_path_robust(primary_project, PARENT_PATH, "parent")
        if root is None:
            raise ValueError("Parent not found: '%s'" % PARENT_PATH)
    items = []
    for o in root.get_children(True):
        if not vu_is_visu(o):
            continue
        try:
            decl = vu_read_interface(o)
        except Exception:
            decl = u""
        items.append({
            u"path": vu_object_path(o),
            u"name": _to_unicode(o.get_name()),
            u"guid": unicode(o.guid),
            u"elementCount": len(o.visual_element_list),
            u"hasInterface": _has_decl(decl),
        })
    emit_result({u"visualizations": items})
    print("SCRIPT_SUCCESS: %d visualization(s)." % len(items))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
