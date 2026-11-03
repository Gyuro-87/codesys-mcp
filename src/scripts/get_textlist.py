import sys, scriptengine as script_engine, traceback

TEXTLIST_PATH = "{TEXTLIST_PATH}"

try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    if not TEXTLIST_PATH:
        raise ValueError("Text list path empty.")
    tl = tl_resolve(primary_project, TEXTLIST_PATH, "text list")
    if not tl_is_textlist(tl):
        raise TypeError("'%s' is not a text list." % TEXTLIST_PATH)

    languages = tl_languages(tl)
    rows = tl_read_rows(tl, languages)
    emit_result({
        u"name": _to_unicode(tl.get_name()),
        u"path": tl_object_path(tl),
        u"isGlobal": tl_is_global(primary_project, tl),
        u"languages": languages,
        u"rows": rows,
    })
    print("SCRIPT_SUCCESS: %d row(s), %d language(s)." % (len(rows), len(languages)))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
