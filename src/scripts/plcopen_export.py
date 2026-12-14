import sys, scriptengine as script_engine, traceback

# export_plcopen_xml: read-only, returns the document as text (written by the
# TS side). declarations_as_plaintext is required for a lossless re-import
# (probe P5 in dev/SPEC_SOURCE_MIRROR.md).

PAYLOAD_B64 = "{PAYLOAD_B64}"  # {"paths": [...], "folders": bool}

_XML_KINDS = (u'pou', u'interface', u'gvl', u'persistentGvl', u'dut')
_CONTAINERS = (u'folder', u'application', u'plcLogic', u'device')


class _Reporter(script_engine.ExportReporter):
    def __init__(self, names):
        self.names = names
        self.errors, self.warnings, self.refused = [], [], []

    def _label(self, obj):
        return self.names.get(_to_unicode(str(obj.guid)), _to_unicode(obj.get_name()))

    def error(self, obj, message):
        self.errors.append(u'%s: %s' % (self._label(obj), _to_unicode(message)))

    def warning(self, obj, message):
        self.warnings.append(u'%s: %s' % (self._label(obj), _to_unicode(message)))

    def nonexportable(self, obj):
        self.refused.append(self._label(obj))

    @property
    def aborting(self):
        return False


try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    p = pt_decode_payload(PAYLOAD_B64)
    index = mc_index(primary_project)
    names = dict([(e[u'guid'], e[u'path']) for e in index])
    by_guid = dict([(e[u'guid'], e) for e in index])
    picked, refused = [], []
    for path in p[u'paths']:
        obj = find_object_by_path_robust(primary_project, path, "object")
        if obj is None:
            raise ValueError("Object not found: %s" % path)
        root = by_guid.get(_to_unicode(str(obj.guid)))
        if root is None:
            raise ValueError("'%s' cannot be exported." % path)
        if root[u'parent'] is not None and root[u'parent'][u'kind'] in MC_OWNERS:
            raise ValueError("'%s' is a member; export its owner %s." % (path, mc_top(root)[u'path']))
        if root[u'kind'] not in _CONTAINERS:
            group = [root]
        else:
            # A folder itself is not exportable, its contents are.
            group = [e for e in index if e[u'path'].startswith(root[u'path'] + u'/')
                     and (e[u'parent'] is None or e[u'parent'][u'kind'] in _CONTAINERS)
                     and e[u'kind'] not in _CONTAINERS]
        for e in group:
            if e[u'kind'] not in _XML_KINDS:
                if e[u'path'] not in refused:
                    refused.append(e[u'path'])
            elif e not in picked:
                picked.append(e)
    if not picked:
        raise ValueError("Nothing exportable selected (POUs, interfaces, GVLs and DUTs are).")
    reporter = _Reporter(names)
    xml = primary_project.export_xml(objects=[e[u'obj'] for e in picked], reporter=reporter, recursive=True,
                                     export_folder_structure=bool(p.get(u'folders')), declarations_as_plaintext=True)
    if reporter.errors:
        raise RuntimeError(u"export_xml reported: %s" % u"; ".join(reporter.errors))
    if not xml:
        raise RuntimeError("export_xml returned no document.")
    emit_result({
        u'xml': _to_unicode(xml),
        u'exported': [e[u'path'] for e in picked if e[u'path'] not in reporter.refused],
        u'nonExportable': refused + reporter.refused,
        u'warnings': reporter.warnings,
    })
    print("SCRIPT_SUCCESS: %d object(s) exported." % len(picked))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
