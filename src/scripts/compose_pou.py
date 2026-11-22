import sys, scriptengine as script_engine, traceback

# create_or_replace_pou. Payload (base64 utf-8 JSON), validated on the TS side
# (src/pou-compose.ts): parentPath, name, type, declaration, implementation?,
# children[{kind, name, declaration?, implementation?, propertyType?, get?, set?}],
# mode, removeMissingChildren, dryRun.
#
# Order: inventory -> plan (+ warnings) -> dryRun stops -> backup of an
# existing POU -> write -> save. Any failure in the write phase restores the
# backup (or removes a half-created POU) and nothing is saved.
#
# APIs: parent.create_pou(name, type, language), pou.create_method(name,
# return_type, language), pou.create_property(name, return_type, language)
# are used by create_pou / create_method / create_property (live-verified).
# Live-verified on SP20 P5 (0.11.0 smoke run 1): pou.create_action(name),
# removing a property accessor (Get / Set child .remove()), export_native /
# import_native on a POU (backup and rollback). create_pou of a FUNCTION needs
# return_type.

PAYLOAD_B64 = "{PAYLOAD_B64}"

_POU_TYPES = {u'Program': u'PROGRAM', u'FunctionBlock': u'FUNCTION_BLOCK', u'Function': u'FUNCTION'}


def _set_text(obj, section, text):
    doc = pt_doc(obj, section)
    if doc is None:
        raise RuntimeError("'%s' has no textual %s." % (pt_name(obj), section))
    doc.replace(text)


def _text(obj, section):
    s = pt_read_section(obj, section)
    return s[u'text'] if s else None


def _inventory(pou):
    """Children of an existing POU: Method / Property (with accessors) / Action / None (other)."""
    out = []
    for c in pou.get_children(False):
        e = pt_entry(c, u'')
        kind = None
        if e[u'type'] == u'METHOD':
            kind = u'Method'
        elif e[u'type'] == u'PROPERTY':
            kind = u'Property'
        elif e[u'declaration'] is None and e[u'implementation'] is not None:
            kind = u'Action'
        item = {u'obj': c, u'name': e[u'name'], u'kind': kind,
                u'declaration': _text(c, u'declaration'), u'implementation': _text(c, u'implementation'),
                u'accessors': {}}
        if kind == u'Property':
            for a in c.get_children(False):
                item[u'accessors'][pt_name(a)] = {u'declaration': _text(a, u'declaration'),
                                                  u'implementation': _text(a, u'implementation')}
        out.append(item)
    return out


def _carry_spec(item):
    spec = {u'kind': item[u'kind'], u'name': item[u'name'], u'declaration': item[u'declaration'],
            u'implementation': item[u'implementation']}
    if item[u'kind'] == u'Property':
        import re
        m = re.search(r'PROPERTY\b[^:\r\n]*:\s*([^;\r\n]+)', item[u'declaration'] or u'', re.I)
        if m is None:
            raise ValueError("Cannot read the type of property '%s' to carry it over." % item[u'name'])
        spec[u'propertyType'] = m.group(1).strip()
        for key, aname in ((u'get', u'Get'), (u'set', u'Set')):
            spec[key] = item[u'accessors'].get(aname, False)
    if item[u'kind'] == u'Action':
        spec[u'declaration'] = None
    return spec


def _create_child(pou, spec):
    k = spec[u'kind']
    if k == u'Method':
        return pou.create_method(name=spec[u'name'], return_type=None, language=None)
    if k == u'Property':
        return pou.create_property(name=spec[u'name'], return_type=spec[u'propertyType'], language=None)
    if not hasattr(pou, 'create_action'):
        raise RuntimeError("This CODESYS version has no create_action on POUs (members: %s)." % tk_api(pou))
    try:
        return pou.create_action(spec[u'name'])
    except Exception as e:
        raise RuntimeError("create_action('%s') failed: %s. POU members: %s" % (spec[u'name'], e, tk_api(pou)))


def _apply_child(obj, spec):
    if spec.get(u'declaration') is not None:
        _set_text(obj, u'declaration', spec[u'declaration'])
    if spec.get(u'implementation') is not None:
        _set_text(obj, u'implementation', spec[u'implementation'])
    if spec[u'kind'] != u'Property':
        return
    for key, aname in ((u'get', u'Get'), (u'set', u'Set')):
        want = spec.get(key)
        acc = bk_child(obj, aname)
        if want is False:
            if acc is not None:
                try:
                    acc.remove()
                except Exception as e:
                    raise RuntimeError("Removing accessor %s of '%s' failed: %s. Accessor members: %s" % (
                        aname, spec[u'name'], e, tk_api(acc)))
        elif isinstance(want, dict):
            if acc is None:
                raise RuntimeError("Property '%s' has no %s accessor to write (property members: %s)." % (
                    spec[u'name'], aname, tk_api(obj)))
            if want.get(u'declaration') is not None:
                _set_text(acc, u'declaration', want[u'declaration'])
            if want.get(u'implementation') is not None:
                _set_text(acc, u'implementation', want[u'implementation'])


try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    p = pt_decode_payload(PAYLOAD_B64)
    parent_path = p.get(u'parentPath') or u''
    name = p.get(u'name') or u''
    new_kind = _POU_TYPES.get(p.get(u'type'))
    mode = p.get(u'mode') or u'upsert'
    children = p.get(u'children') or []
    if not parent_path or not name or not new_kind:
        raise ValueError("parentPath, name and a valid type are required.")
    parent = find_object_by_path_robust(primary_project, parent_path, "parent container")
    if parent is None:
        raise ValueError("Parent not found: %s" % parent_path)
    if not hasattr(parent, 'create_pou'):
        raise ValueError("'%s' cannot hold POUs (use an application or a folder)." % parent_path)
    pou_path = u'%s/%s' % (parent_path.rstrip(u'/'), name)

    existing = bk_child(parent, name)
    old_kind = None
    if existing is not None:
        old_kind = pt_entry(existing, pou_path)[u'type']
        if old_kind not in _POU_TYPES.values():
            raise ValueError("'%s' already exists and is %s, not a POU." % (pou_path, old_kind))
        if mode == u'create':
            raise ValueError("'%s' already exists (mode create)." % pou_path)
    elif mode == u'replace':
        raise ValueError("'%s' does not exist (mode replace)." % pou_path)
    type_change = existing is not None and old_kind != new_kind

    inv = _inventory(existing) if existing is not None else []
    inv_by = dict([(i[u'name'].lower(), i) for i in inv])
    listed = dict([(c[u'name'].lower(), c) for c in children])
    warnings, created, replaced, kept, removed, carried, dropped = [], [], [], [], [], [], []
    carries, removes = [], []

    for c in children:
        old = inv_by.get(c[u'name'].lower())
        if old is not None and old[u'kind'] != c[u'kind']:
            raise ValueError("'%s' exists as %s and cannot become a %s; remove it first or rename." % (
                c[u'name'], old[u'kind'] or u'another object', c[u'kind']))
        if old is not None and not type_change:
            replaced.append(c[u'name'])
        else:
            created.append(c[u'name'])
    for i in inv:
        if i[u'name'].lower() in listed:
            continue
        if p.get(u'removeMissingChildren'):
            removed.append(i[u'name'])
            removes.append(i)
        elif type_change:
            if new_kind == u'FUNCTION' or i[u'kind'] is None:
                dropped.append(i[u'name'])
            else:
                carried.append(i[u'name'])
                carries.append(_carry_spec(i))
        else:
            kept.append(i[u'name'])

    if type_change:
        warnings.append(u"Type change %s -> %s: the POU is deleted and re-created from the given texts; "
                        u"instances and calls written for the old type may no longer compile." % (old_kind, new_kind))
        if dropped:
            warnings.append(u"A %s cannot hold %s; they are dropped (kept in the backup)." % (new_kind, u", ".join(dropped)))
        if old_kind == u'PROGRAM' and new_kind != u'PROGRAM':
            app = getattr(primary_project, 'active_application', None)
            for t in (tk_tasks(tk_task_config(app)) if app is not None else []):
                if name in tk_pou_names(t):
                    warnings.append(u"Task '%s' calls '%s'; that call becomes a compile error. Remove it with configure_task." % (
                        _to_unicode(t.get_name()), name))

    result = {u'dryRun': bool(p.get(u'dryRun')), u'existed': existing is not None, u'typeChange': type_change,
              u'oldKind': old_kind, u'newKind': new_kind, u'pouPath': pou_path,
              u'created': created, u'replaced': replaced, u'kept': kept, u'removed': removed,
              u'carried': carried, u'dropped': dropped, u'warnings': warnings, u'backup': None}
    if p.get(u'dryRun'):
        emit_result(result)
        print("SCRIPT_SUCCESS: Dry run.")
        sys.exit(0)

    old_impl = _text(existing, u'implementation') if existing is not None else None
    backup = bk_backup(primary_project, existing) if existing is not None else None
    result[u'backup'] = backup
    try:
        if existing is None or type_change:
            if type_change:
                existing.remove()
            enum = {u'PROGRAM': script_engine.PouType.Program, u'FUNCTION_BLOCK': script_engine.PouType.FunctionBlock,
                    u'FUNCTION': script_engine.PouType.Function}[new_kind]
            if new_kind == u'FUNCTION':
                # A function cannot be created without a return type (SP20 P5:
                # "argument out of range, parameter return_type"); the header's
                # type is set again with the declaration below.
                pou = parent.create_pou(name=name, type=enum, language=None, return_type=p.get(u'returnType') or u'INT')
            else:
                pou = parent.create_pou(name=name, type=enum, language=None)
            if pou is None:
                raise RuntimeError("create_pou returned None.")
        else:
            pou = existing
        _set_text(pou, u'declaration', p[u'declaration'])
        impl = p.get(u'implementation')
        if impl is None and type_change:
            impl = old_impl
        if impl is not None:
            _set_text(pou, u'implementation', impl)

        for c in children:
            obj = bk_child(pou, c[u'name'])
            if obj is None:
                obj = _create_child(pou, c)
            _apply_child(obj, c)
        for spec in carries:
            _apply_child(_create_child(pou, spec), spec)
        for i in removes:
            obj = bk_child(pou, i[u'name'])
            if obj is not None:
                obj.remove()
    except Exception as e:
        try:
            if backup:
                bk_restore(parent, name, backup)
                note = u"rolled back from the backup"
            else:
                half = bk_child(parent, name)
                if half is not None:
                    half.remove()
                note = u"the half-created POU was removed"
        except Exception as re_err:
            note = u"ROLLBACK FAILED (%s); %s" % (re_err, (u"restore manually from %s" % backup) if backup else u"delete the POU manually")
        raise RuntimeError(u"%s (%s; nothing saved)" % (_to_unicode(e), note))

    primary_project.save()
    emit_result(result)
    print("SCRIPT_SUCCESS: %s written." % pou_path)
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
