import sys, os, scriptengine as script_engine, traceback

# Collector of the source mirror (export_source_mirror, diff_source_mirror).
# Read-only: walks the project tree and emits every object in tree order with
# its texts. Files, hashes and diffs are made on the TS side (src/mirror/).
# Existing readers are reused, so the data equals what get_textlist,
# get_visualization, list_tasks and list_project_libraries return.

SCOPE_B64 = "{SCOPE_B64}"  # base64(JSON {"path": ..., "regex": ...}); both null = whole project
INCLUDE_NON_TEXT = "{INCLUDE_NON_TEXT}"  # '1' / '0'

import re as _mc_re

def mc_export_xml(project, obj, kind):
    # Accessors are not exportable alone, only together with their property.
    target, recursive = (obj.parent, True) if kind == u'propertyAccessor' else (obj, False)
    return _to_unicode(project.export_xml(objects=[target], recursive=recursive))


def mc_read(project, obj, kind, entry, non_text):
    if getattr(obj, 'has_textual_declaration', False):
        entry[u'declaration'] = _to_unicode(obj.textual_declaration.text)
    if kind in (u'pou', u'method', u'action', u'transition', u'propertyAccessor'):
        if getattr(obj, 'has_textual_implementation', False):
            entry[u'language'] = u'ST'
            entry[u'implementation'] = _to_unicode(obj.textual_implementation.text)
        else:
            language = mc_language(obj)
            if language is not None:
                entry[u'language'] = language
                if language != u'IL':  # exports as an empty body (probe P1)
                    # Needed without non_text too: the .st marker names the file.
                    entry[u'xml'] = mc_export_xml(project, obj, kind)
    if not non_text:
        return
    if tl_is_textlist(obj):
        languages = tl_languages(obj)
        entry[u'textlist'] = {
            u'name': _to_unicode(obj.get_name()),
            u'path': entry[u'path'],
            u'isGlobal': kind == u'globalTextList',
            u'languages': languages,
            u'rows': tl_read_rows(obj, languages),
        }
    if kind == u'visualization':
        entry[u'visualization'] = {
            u'path': entry[u'path'],
            u'name': _to_unicode(obj.get_name()),
            u'guid': entry[u'guid'],
            u'interface': vu_read_interface(obj),
            u'elements': [vu_element_json(e, i) for i, e in enumerate(vu_elements(obj))],
        }
    elif kind == u'taskConfiguration':
        entry[u'tasks'] = {u'tasks': [tk_describe(t) for t in tk_tasks(obj)]}
    elif kind == u'libraryManager':
        owner = _owner_path(obj)
        entry[u'libraries'] = [lm_describe_reference(r, owner) for r in obj.references]


def mc_walk(project, parent, segments, in_scope, non_text, out):
    for obj in parent.get_children(False):
        type_guid = _to_unicode(str(obj.type)).lower()
        if type_guid in MC_SKIP:
            continue
        kind = MC_KINDS.get(type_guid, u'unsupported')
        segs = segments + [_to_unicode(obj.get_name())]
        path = u'/'.join(segs)
        entry = {
            u'segments': segs,
            u'path': path,
            u'guid': _to_unicode(str(obj.guid)),
            u'typeGuid': type_guid,
            u'kind': kind,
            u'inScope': in_scope(path),
        }
        if entry[u'inScope']:
            try:
                mc_read(project, obj, kind, entry, non_text)
            except Exception as e:
                # One unreadable object must not stop the export; it is reported.
                entry[u'error'] = u'could not be read completely: %s' % _to_unicode(str(e))
        out.append(entry)
        if kind != u'taskConfiguration':  # the tasks are in its JSON
            mc_walk(project, obj, segs, in_scope, non_text, out)


try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    scope = tl_decode_payload(SCOPE_B64)
    scope_path = None
    if scope.get('regex'):
        _mc_scope_re = _mc_re.compile(scope['regex'], _mc_re.IGNORECASE | _mc_re.UNICODE)
        in_scope = lambda p: _mc_scope_re.match(p) is not None
    elif scope.get('path'):
        scope_obj = find_object_by_path_robust(primary_project, scope['path'], "scope")
        if scope_obj is None:
            raise ValueError("Scope not found: %s" % scope['path'])
        scope_path = tl_object_path(scope_obj)
        in_scope = lambda p: p == scope_path or p.startswith(scope_path + u'/')
    else:
        in_scope = lambda p: True
    objects = []
    mc_walk(primary_project, primary_project, [], in_scope, INCLUDE_NON_TEXT == '1', objects)
    for entry in objects:
        del entry[u'path']  # segments are authoritative (names may hold a slash)
    emit_result({
        u'project': _to_unicode(os.path.basename(primary_project.path)),
        u'scopePath': scope_path,
        u'objects': objects,
    })
    print("SCRIPT_SUCCESS: %d object(s) collected." % len(objects))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
