import sys, scriptengine as script_engine, traceback

TEXTLIST_PATH = "{TEXTLIST_PATH}"
PAYLOAD_B64 = "{PAYLOAD_B64}"

# Payload (JSON, built by server.ts):
#   rows: [{id, text, translations?: {lang: text}}]
#   languages?: [lang]            target language columns
#   languageTemplate?: path       copy language columns from this text list
#   mode: "merge" | "replace"
#   overwriteTexts: bool          merge only; replace always overwrites
#   fillMissingTranslations: bool empty translation <- default text
#   dryRun: bool

try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    p = tl_decode_payload(PAYLOAD_B64)
    mode = p.get(u"mode") or u"merge"
    if mode not in (u"merge", u"replace"):
        raise ValueError("Unknown mode '%s'." % mode)
    overwrite = bool(p.get(u"overwriteTexts")) or mode == u"replace"
    fill = bool(p.get(u"fillMissingTranslations"))
    dry = bool(p.get(u"dryRun"))
    rows_in = p.get(u"rows") or []

    # --- validate input rows ---
    seen = set()
    for r in rows_in:
        rid = r.get(u"id")
        if not rid:
            raise ValueError("Row with empty id.")
        if rid in seen:
            raise ValueError("Duplicate row id '%s'." % rid)
        if tl_is_internal_id(rid):
            raise ValueError("Row id '%s' is reserved for CODESYS internal use." % rid)
        seen.add(rid)
        if r.get(u"text") is None:
            raise ValueError("Row '%s' has no text." % rid)

    # --- target language columns (None = leave languages untouched) ---
    target_langs = None
    if p.get(u"languages") is not None or p.get(u"languageTemplate"):
        target_langs = []
        for lang in (p.get(u"languages") or []):
            if lang and lang not in target_langs:
                target_langs.append(lang)
        tmpl_path = p.get(u"languageTemplate")
        if tmpl_path:
            tmpl = tl_resolve(primary_project, tmpl_path, "language template")
            if not tl_is_textlist(tmpl):
                raise TypeError("Language template '%s' is not a text list." % tmpl_path)
            for lang in tl_languages(tmpl):
                if lang not in target_langs:
                    target_langs.append(lang)

    # --- locate parent and text list ---
    norm = TEXTLIST_PATH.replace("\\", "/").strip("/")
    if "/" in norm:
        parent_path, name = norm.rsplit("/", 1)
    else:
        parent_path, name = u"", norm
    if not name:
        raise ValueError("Text list name empty.")
    parent = tl_resolve(primary_project, parent_path, "parent object") if parent_path else primary_project

    tl = tl_find_child(parent, name)
    created = False
    if tl is not None:
        if not tl_is_textlist(tl):
            raise TypeError("'%s' exists but is not a text list." % norm)
        if tl_is_global(primary_project, tl):
            raise ValueError("'%s' is the global text list; it is managed by the visualization and is read-only here." % norm)
    else:
        if not hasattr(parent, 'create_textlist'):
            raise TypeError("Parent '%s' cannot hold text lists (use the application or the project root)." % (parent_path or "<project>"))
        created = True
        if not dry:
            tl = parent.create_textlist(name)

    current_langs = tl_languages(tl) if tl is not None else []

    # --- language changes ---
    langs_added = []
    langs_removed = []
    if target_langs is not None:
        langs_added = [l for l in target_langs if l not in current_langs]
        if mode == u"replace":
            langs_removed = [l for l in current_langs if l not in target_langs]
    final_langs = [l for l in current_langs if l not in langs_removed] + langs_added

    for r in rows_in:
        for lang in (r.get(u"translations") or {}).keys():
            if lang not in final_langs:
                raise ValueError("Row '%s': language '%s' is not a column of the text list (add it via languages)." % (r[u"id"], lang))

    if not dry:
        for l in langs_removed:
            tl.removelanguage(l)
        for l in langs_added:
            tl.addlanguage(l)

    # --- existing rows ---
    existing = {}
    if tl is not None:
        for row in tl_read_rows(tl, tl_languages(tl) if not dry else current_langs):
            existing[row[u"id"]] = row

    added = []
    updated = []
    conflicts = []
    unchanged = 0

    for r in rows_in:
        rid = r[u"id"]
        text = r[u"text"]
        wanted = dict(r.get(u"translations") or {})
        if fill:
            for lang in final_langs:
                if not wanted.get(lang):
                    wanted.setdefault(lang, None)  # None = fill only if empty

        if rid not in existing:
            added.append(rid)
            if not dry:
                row = tl.rows.add(rid, text)
                for lang in final_langs:
                    t = wanted.get(lang)
                    if t is None and fill:
                        t = text
                    if t:
                        row.setlanguagetext(lang, t)
            continue

        cur = existing[rid]
        changed = False
        n_conflicts = len(conflicts)
        row = tl.rows[rid] if not dry else None
        if cur[u"text"] != text:
            if overwrite:
                updated.append({u"id": rid, u"field": u"text", u"old": cur[u"text"], u"new": text})
                if not dry:
                    row.setdefaulttext(text)
                changed = True
            else:
                conflicts.append({u"id": rid, u"field": u"text", u"current": cur[u"text"], u"requested": text})
        for lang, t in wanted.items():
            cur_t = cur[u"translations"].get(lang, u"")
            if t is None:
                # fillMissingTranslations: only an empty translation is filled
                if cur_t or lang in langs_removed:
                    continue
                t = text
            if cur_t == t:
                continue
            if not cur_t or overwrite:
                updated.append({u"id": rid, u"field": lang, u"old": cur_t, u"new": t})
                if not dry:
                    row.setlanguagetext(lang, t)
                changed = True
            else:
                conflicts.append({u"id": rid, u"field": lang, u"current": cur_t, u"requested": t})
        if not changed and len(conflicts) == n_conflicts:
            unchanged += 1

    removed = []
    if mode == u"replace":
        removed = sorted([rid for rid in existing.keys() if rid not in seen])
        if not dry:
            for rid in removed:
                tl.rows.remove(rid)

    any_change = created or added or updated or removed or langs_added or langs_removed
    saved = False
    if any_change and not dry:
        primary_project.save()
        saved = True

    row_count = tl_row_count(tl) if tl is not None else 0
    if dry:
        row_count = len(existing) + len(added) - len(removed)

    emit_result({
        u"path": tl_object_path(tl) if tl is not None else norm,
        u"created": created,
        u"dryRun": dry,
        u"mode": mode,
        u"saved": saved,
        u"languages": final_langs,
        u"languagesAdded": langs_added,
        u"languagesRemoved": langs_removed,
        u"added": added,
        u"updated": updated,
        u"removed": removed,
        u"conflicts": conflicts,
        u"unchanged": unchanged,
        u"rowCount": row_count,
    })
    print("SCRIPT_SUCCESS: text list '%s' processed." % norm)
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
