# Shared helpers for the text list tools (list_textlists, get_textlist,
# set_textlist). Prepended after _text_utils, which provides _to_unicode.
#
# API reference: ScriptLib/Stubs/scriptengine/ScriptTextListObject.pyi
# (CODESYS >= 3.5.11): is_textlist, addlanguage, removelanguage,
# languagecount, getlanguage, rows (len, [index|id], add, remove),
# row.id, row.defaulttext, row.setdefaulttext, row.setlanguagetext,
# row.languagetextcount, row.languagetext(index).


def tl_decode_payload(b64):
    """Decode a base64(utf-8 JSON) payload sent by the TS layer.

    The rows of a text list can hold any text (quotes, newlines, accented
    characters), so they travel as base64 instead of a {KEY} string literal.
    """
    import json
    import System
    if not b64:
        return {}
    raw = System.Convert.FromBase64String(b64)
    text = System.Text.Encoding.UTF8.GetString(raw)
    return json.loads(text)


def tl_is_textlist(obj):
    try:
        return bool(getattr(obj, 'is_textlist', False))
    except Exception:
        return False


def tl_object_path(obj):
    """Slash-separated tree path of an object, without the project name."""
    parts = []
    cur = obj
    guard = 0
    while cur is not None and guard < 64:
        guard += 1
        try:
            if getattr(cur, 'is_root', False):
                break
        except Exception:
            pass
        try:
            parts.append(_to_unicode(cur.get_name()))
        except Exception:
            break
        try:
            cur = cur.parent
        except Exception:
            break
    parts.reverse()
    return u"/".join(parts)


def tl_global_guid(project):
    """GUID of the project's global text list, or None.

    get_global_textlist() CREATES the list when missing, so it is only
    called after has_global_textlist confirmed it exists.
    """
    try:
        if project.has_global_textlist:
            return project.get_global_textlist().guid
    except Exception:
        pass
    return None


def tl_is_global(project, tl):
    gguid = tl_global_guid(project)
    if gguid is None:
        return False
    try:
        return tl.guid == gguid
    except Exception:
        return False


def tl_languages(tl):
    langs = []
    for i in range(tl.languagecount()):
        langs.append(_to_unicode(tl.getlanguage(i)))
    return langs


def tl_row_translations(row, languages):
    """Translations of a row keyed by language name.

    row.languagetext(index) is indexed like the list's getlanguage(index).
    Only non-empty translations are returned.
    """
    result = {}
    try:
        count = row.languagetextcount()
    except Exception:
        count = 0
    for i, lang in enumerate(languages):
        if i >= count:
            break
        try:
            t = _to_unicode(row.languagetext(i))
        except Exception:
            t = u""
        if t:
            result[lang] = t
    return result


def tl_is_internal_id(rid):
    """CODESYS keeps a hidden bookkeeping row in every text list, e.g.
    '0000-0000-{CE5E8B3F-88CF-49EA-8416-86A9AB62654B}-Version' (seen on
    SP20 P5). It is not shown in the editor and must never be removed."""
    rid = _to_unicode(rid)
    return rid.startswith(u"0000-0000-{") and rid.endswith(u"}-Version")


def tl_row_count(tl):
    n = 0
    for i in range(len(tl.rows)):
        if not tl_is_internal_id(tl.rows[i].id):
            n += 1
    return n


def tl_read_rows(tl, languages):
    """User rows of a text list (the internal bookkeeping row is skipped)."""
    rows = []
    for i in range(len(tl.rows)):
        row = tl.rows[i]
        if tl_is_internal_id(row.id):
            continue
        rows.append({
            u"id": _to_unicode(row.id),
            u"text": _to_unicode(row.defaulttext),
            u"translations": tl_row_translations(row, languages),
        })
    return rows


def tl_find_child(parent, name):
    for c in parent.get_children(False):
        try:
            if c.get_name() == name:
                return c
        except Exception:
            pass
    return None


def tl_resolve(project, path, what):
    """Resolve a path to an object; 'Application' resolves to the application."""
    obj = find_object_by_path_robust(project, path, what)
    if obj is None:
        raise ValueError("%s not found: '%s'" % (what, path))
    return obj
