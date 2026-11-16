# Shared helpers for reading compile messages from the CODESYS message store.
# Prepended to compile_project / get_compile_messages via
# ScriptManager.prepareScriptWithHelpers. Requires _text_utils (for
# _to_unicode / _json_default).
#
# Why this exists: system.get_message_categories() defaults to bActive=True,
# i.e. it only returns categories that already received a message in this
# CODESYS session. Enumerated BEFORE the first build, that list typically
# holds only "Script Messages", so the Build category was never read and
# every build looked clean. system.get_message_objects() without a category
# also reads the Script Messages category only (SP20 stub), not "all".
# Fix: always include the known compile categories, and re-enumerate the
# active categories AFTER the build.

_COMPILE_CATEGORY_GUIDS = [
    '97F48D64-A2A3-4856-B640-75C046E37EA9',  # Build
    '220493A1-F49B-4416-9A3F-A545DB707CBE',  # Additional code checks
    '217BC73E-759B-4A3C-BFA1-991C938A6541',  # Precompile
]
_BUILD_CATEGORY_KEY = '97f48d64-a2a3-4856-b640-75c046e37ea9'

# Severities worth reporting. Info/text are noise (Build started, etc.).
_KEEP_SEVS = ('fatal', 'error', 'warning')


def _guid_key(g):
    try:
        return str(g).strip().strip('{}').lower()
    except Exception:
        return None


def compile_message_categories(se):
    """Active categories plus the known compile categories, de-duplicated.

    Returns a list of (guid, name) tuples.
    """
    from System import Guid as _NetGuid
    result = []
    seen = set()

    def _add(g):
        k = _guid_key(g)
        if not k or k in seen:
            return
        seen.add(k)
        try:
            name = se.system.get_message_category_description(g)
        except Exception:
            name = k
        result.append((g, name))

    try:
        for cat in (se.system.get_message_categories(True) or []):
            _add(cat)
    except Exception as cat_err:
        print("WARN: get_message_categories() failed: %s" % cat_err)
    for gs in _COMPILE_CATEGORY_GUIDS:
        try:
            _add(_NetGuid(gs))
        except Exception as guid_err:
            print("WARN: compile category %s unavailable: %s" % (gs, guid_err))
    return result


_PRECOMPILE_CATEGORY_KEY = '217bc73e-759b-4a3c-bfa1-991c938a6541'


def clear_message_categories(se, categories):
    # The Precompile category is live state owned by the background
    # precompiler: it holds the current syntax errors (build() does not
    # report them, it even says "The application is up to date"). Clearing
    # it erases those errors and they only come back when the object is
    # edited again, so a build right after would look clean.
    for cat_guid, cat_name in categories:
        if _guid_key(cat_guid) == _PRECOMPILE_CATEGORY_KEY:
            continue
        try:
            se.system.clear_messages(cat_guid)
        except Exception as clr_err:
            print("WARN: clear_messages('%s') failed: %s" % (cat_name, clr_err))


# position_text of a ScriptMessage (SP20 P5): "Line 9, Column 1 (Impl)" in a
# POU body, just "Line 8" in a GVL / DUT declaration. Matched loosely (line
# number, optional column, optional "(section)") so a localized UI
# ("Zeile 9, Spalte 1 (Impl)") parses too.
import re as _re
_POSITION_RE = _re.compile(r'(\d+)(?:\D+?(\d+))?(?:\s*\(([^)]*)\))?')


def _object_path(obj):
    """Slash path of a project object up to (excluding) the project root."""
    parts = []
    cur = obj
    while cur is not None and hasattr(cur, 'get_name'):
        if getattr(cur, 'is_root', False):
            break
        try:
            parts.append(_to_unicode(cur.get_name()))
        except Exception:
            break
        cur = getattr(cur, 'parent', None)
    parts.reverse()
    return u'/'.join(parts)


def _message_position(msg):
    """Object path, line, column and section of a message, when CODESYS has them.

    ScriptMessage.object is the POU / GVL / DUT (None without a position);
    position is an opaque number, position_text the display form
    "Line L, Column C (Impl|Decl)" or just "Line L" (GVL / DUT). The
    column in position_text is that of the statement start; position_offset
    is the extra character offset, so the real column is C + offset (verified SP20 P5: '1.0 / 0' at column 31
    reported as "Column 1" with offset 30).
    """
    out = {}
    try:
        obj = getattr(msg, 'object', None)
    except Exception:
        obj = None
    if obj is not None:
        path = _object_path(obj)
        if path:
            out['object'] = path
    try:
        text = getattr(msg, 'position_text', None)
    except Exception:
        text = None
    if text:
        text = _to_unicode(text)
        out['position'] = text
        m = _POSITION_RE.search(text)
        if m:
            out['line'] = int(m.group(1))
            if m.group(2):
                column = int(m.group(2))
                try:
                    column += int(getattr(msg, 'position_offset', 0) or 0)
                except Exception:
                    pass
                out['column'] = column
            if m.group(3):
                out['section'] = m.group(3).strip()
    return out


def collect_compile_messages(se, categories):
    """Read error/warning messages from the given categories.

    Returns (messages, meta). meta['build_category_read'] is True only if the
    Build category was actually read without an exception - callers use it to
    tell "0 errors" apart from "could not read".
    """
    severity_labels = {}
    try:
        Severity = se.Severity
        severity_labels = {
            Severity.FatalError: 'fatal',
            Severity.Error: 'error',
            Severity.Warning: 'warning',
            Severity.Information: 'info',
            Severity.Text: 'text',
        }
    except Exception as sev_err:
        print("WARN: Could not set up severity labels: %s" % sev_err)

    def _sev_to_string(sev):
        try:
            return severity_labels.get(sev, str(sev).lower())
        except Exception:
            return 'unknown'

    # Identical texts from different objects are real, separate messages
    # (e.g. "Missing element configuration" has no position), so only
    # messages with a full position are de-duplicated: the Build and the
    # Precompile category both report the same semantic error at the same
    # place (verified SP20 P5).
    messages = []
    seen_positions = set()
    scanned = []
    build_read = False

    for cat_guid, cat_name in categories:
        try:
            # No severity mask: OR-ing Severity members is fragile across
            # versions (see CHANGELOG 0.5.x); filter Python-side instead.
            cat_msgs = se.system.get_message_objects(cat_guid)
        except Exception as cat_err:
            print("WARN: failed to read category '%s': %s" % (cat_name, cat_err))
            continue
        if _guid_key(cat_guid) == _BUILD_CATEGORY_KEY:
            build_read = True
        counts = {}
        for msg in (cat_msgs or []):
            sev_str = _sev_to_string(getattr(msg, 'severity', None))
            counts[sev_str] = counts.get(sev_str, 0) + 1
            if sev_str not in _KEEP_SEVS:
                try:
                    print("DEBUG:   [%s/%s] %s" % (cat_name, sev_str,
                          _to_unicode(getattr(msg, 'text', str(msg)))))
                except Exception:
                    pass
                continue
            entry = {
                'category': cat_name,
                'severity': sev_str,
                'text': getattr(msg, 'text', getattr(msg, 'message', str(msg))),
            }
            if hasattr(msg, 'prefix') and hasattr(msg, 'number'):
                try:
                    # Internal compiler errors have no number ("CNone").
                    if msg.number is not None:
                        entry['code'] = "%s%s" % (msg.prefix or '', msg.number)
                except Exception:
                    pass
            entry.update(_message_position(msg))
            if 'object' in entry and 'line' in entry:
                key = (entry.get('severity'), entry.get('code'), _to_unicode(entry['text']),
                       entry['object'], entry['line'], entry.get('column'), entry.get('section'))
                if key in seen_positions:
                    continue
                seen_positions.add(key)
            messages.append(entry)
        print("DEBUG: category '%s': %s" % (cat_name, counts))
        scanned.append(cat_name)

    for entry in messages:
        for k in ('text', 'object', 'severity', 'category', 'code', 'position', 'section'):
            if k in entry:
                entry[k] = _to_unicode(entry[k])

    meta = {
        u'categories_scanned': [_to_unicode(n) for n in scanned],
        u'build_category_read': build_read,
    }
    return messages, meta


def emit_compile_messages(messages, meta):
    """Write the message list and the meta block between markers."""
    import json
    import sys
    for start, end, payload in (
        ("### COMPILE_MESSAGES_START ###", "### COMPILE_MESSAGES_END ###", messages),
        ("### COMPILE_META_START ###", "### COMPILE_META_END ###", meta),
    ):
        text = json.dumps(payload, ensure_ascii=False, default=_json_default)
        if isinstance(text, unicode):
            text = text.encode('utf-8')
        sys.stdout.write(start + "\n")
        sys.stdout.write(text)
        sys.stdout.write("\n" + end + "\n")
    sys.stdout.flush()
