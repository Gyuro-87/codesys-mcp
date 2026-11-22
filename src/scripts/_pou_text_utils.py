# Helpers for the textual parts of POU-like objects (POU, Method, Property
# accessor, Action, DUT, GVL): read with a content hash, write guarded by the
# hash, base64 payload decoding. Used by read_pou_text.py / write_pou_text.py.
#
# The hash is SHA-256 over the UTF-8 bytes of the section text exactly as
# CODESYS returns it (after _to_unicode). read_pou_text returns it,
# write_pou_text recomputes it before writing and refuses on a mismatch, so a
# change made in the IDE between the read and the write is never overwritten.

PT_SECTIONS = (u'declaration', u'implementation')


def pt_decode_payload(b64):
    """Decode a base64(utf-8 JSON) payload sent by the TS layer."""
    import json
    import System
    if not b64:
        return {}
    raw = System.Convert.FromBase64String(b64)
    return json.loads(System.Text.Encoding.UTF8.GetString(raw))


def pt_hash(text):
    import System
    data = System.Text.Encoding.UTF8.GetBytes(_to_unicode(text))
    digest = System.Security.Cryptography.SHA256.Create().ComputeHash(data)
    return u''.join([u'%02x' % int(b) for b in digest])


def pt_doc(obj, section):
    """The ScriptTextDocument of a section, or None if the object has none."""
    attr = 'textual_declaration' if section == u'declaration' else 'textual_implementation'
    if not hasattr(obj, attr):
        return None
    try:
        doc = getattr(obj, attr)
    except Exception:
        return None
    if doc is None or not hasattr(doc, 'text'):
        return None
    return doc


def pt_read_section(obj, section):
    """{text, hash} of a section, or None if the object has no such textual part."""
    doc = pt_doc(obj, section)
    if doc is None:
        return None
    text = _to_unicode(doc.text) if doc.text else u''
    return {u'text': text, u'hash': pt_hash(text)}


def pt_name(obj):
    try:
        return _to_unicode(obj.get_name())
    except Exception:
        return u'?'


_PT_KINDS = (u'PROGRAM', u'FUNCTION_BLOCK', u'FUNCTION', u'METHOD', u'PROPERTY', u'INTERFACE',
             u'TYPE', u'VAR_GLOBAL', u'ACTION')


def pt_kind(entry, obj):
    """Object kind from the first keyword of the declaration (comments and
    pragmas skipped); falls back to the proxy type name."""
    import re
    decl = entry.get(u'declaration')
    if decl:
        text = re.sub(r'\(\*.*?\*\)|//[^\n]*|\{[^}]*\}', u' ', decl[u'text'], flags=re.S)
        m = re.match(r'\s*([A-Za-z_]+)', text)
        if m and m.group(1).upper() in _PT_KINDS:
            return m.group(1).upper()
        if entry.get(u'name') in (u'Get', u'Set'):
            return u'ACCESSOR'
    elif entry.get(u'implementation') is not None:
        return u'ACTION'
    t = _to_unicode(type(obj).__name__)
    return u'OBJECT' if t.startswith(u'ExtendedObject') else t


def pt_entry(obj, path):
    entry = {u'path': _to_unicode(path), u'name': pt_name(obj)}
    for s in PT_SECTIONS:
        entry[s] = pt_read_section(obj, s)
    entry[u'type'] = pt_kind(entry, obj)
    return entry


def pt_collect_children(obj, path, out, depth=0):
    """Depth-first list of descendants that have at least one textual part."""
    if depth > 6:
        return
    try:
        children = obj.get_children(False)
    except Exception:
        return
    for child in children:
        cpath = u'%s/%s' % (path, pt_name(child))
        e = pt_entry(child, cpath)
        if e[u'declaration'] is not None or e[u'implementation'] is not None:
            out.append(e)
        pt_collect_children(child, cpath, out, depth + 1)
