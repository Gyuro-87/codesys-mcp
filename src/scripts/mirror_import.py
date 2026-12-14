import sys, scriptengine as script_engine, traceback

# import_source_mirror: applies the plan made by src/mirror/import.ts.
# Payload (base64 utf-8 JSON): ops = [{op, path, name, kind, guid?, parentGuid?,
# parentPath?, declaration?, implementation?, propertyType?, accessors?}] in
# order; parents come before their children, deletes come first.
#
# Every existing object that is touched (with its members: the owning POU or
# interface) is exported natively before the first change. Any failure removes
# what was created, restores all backups and saves nothing.

PAYLOAD_B64 = "{PAYLOAD_B64}"


def _norm(text):
    return _to_unicode(text).replace(u'\r\n', u'\n').rstrip(u'\n')


def _write(obj, op):
    for section in PT_SECTIONS:
        text = op.get(section)
        if text is None:
            continue
        doc = pt_doc(obj, section)
        if doc is None:
            raise RuntimeError("%s has no textual %s." % (op[u'path'], section))
        doc.replace(text)
        if _norm(doc.text or u'') != _norm(text):
            raise RuntimeError("%s: CODESYS did not keep the %s text as written." % (op[u'path'], section))


def _create(parent, op):
    kind, name = op[u'kind'], op[u'name']
    if bk_child(parent, name) is not None:
        raise RuntimeError("%s already exists." % op[u'path'])
    T = script_engine.PouType
    if op[u'op'] == u'folder':
        parent.create_folder(name)
    elif kind == u'program':
        parent.create_pou(name=name, type=T.Program, language=None)
    elif kind == u'functionBlock':
        parent.create_pou(name=name, type=T.FunctionBlock, language=None)
    elif kind == u'function':
        # Needs a return type; the declaration text replaces it.
        parent.create_pou(name=name, type=T.Function, language=None, return_type=u'INT')
    elif kind in (u'struct', u'enum', u'union', u'alias'):
        # One object type for all of them, the text decides.
        parent.create_dut(name, script_engine.DutType.Structure)
    elif kind == u'gvl':
        parent.create_gvl(name)
    elif kind == u'persistentGvl':
        parent.create_persistentvars(name)
    elif kind == u'interface':
        parent.create_interface(name)
    elif kind == u'method':
        parent.create_method(name=name, return_type=None, language=None)
    elif kind == u'action':
        parent.create_action(name)
    elif kind == u'transition':
        parent.create_transition(name)
    elif kind == u'property':
        parent.create_property(name=name, return_type=op[u'propertyType'], language=None)
    else:
        raise RuntimeError("%s: cannot create a %s." % (op[u'path'], kind))
    obj = bk_child(parent, name)  # some create functions return None
    if obj is None:
        raise RuntimeError("%s was not created." % op[u'path'])
    return obj


try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    ops = pt_decode_payload(PAYLOAD_B64)[u'ops']
    index = mc_index(primary_project)
    by_guid = dict([(e[u'guid'], e) for e in index])

    def _entry(guid, path):
        e = by_guid.get(guid)
        if e is None:
            raise RuntimeError("%s is no longer in the project; run the import again." % path)
        return e

    # Backup phase: nothing is changed yet.
    backups, saved = [], {}  # [(parent object, name, file)]
    for op in ops:
        guid = op.get(u'guid')
        if guid is None and op.get(u'parentGuid') is not None:
            e = _entry(op[u'parentGuid'], op[u'parentPath'])
            if e[u'kind'] not in MC_OWNERS:
                continue  # new object in an application or folder
        elif guid is not None:
            e = _entry(guid, op[u'path'])
        else:
            continue
        top = mc_top(e)
        if top[u'guid'] in saved:
            continue
        saved[top[u'guid']] = True
        holder = top[u'parent'][u'obj'] if top[u'parent'] is not None else primary_project
        backups.append((holder, _to_unicode(top[u'obj'].get_name()), bk_backup(primary_project, top[u'obj'])))

    made = {}      # lower-case path -> created object
    new_tops = []  # (parent object, name) to remove on failure
    at = u''       # operation in progress, for the error text
    try:
        for op in ops:
            at = u'%s %s: ' % (op[u'op'], op[u'path'])
            kind = op[u'op']
            if kind == u'delete':
                _entry(op[u'guid'], op[u'path'])[u'obj'].remove()
                continue
            if op.get(u'guid') is not None:
                _write(_entry(op[u'guid'], op[u'path'])[u'obj'], op)
                continue
            if kind == u'write':  # accessor of a property created here
                owner = made[op[u'parentPath'].lower()]
                obj = bk_child(owner, op[u'name'])
                if obj is None:
                    raise RuntimeError("%s was not created with its property." % op[u'path'])
                _write(obj, op)
                continue
            parent = made.get((op.get(u'parentPath') or u'').lower())
            if parent is None:
                if op.get(u'parentGuid') is not None:
                    e = _entry(op[u'parentGuid'], op[u'parentPath'])
                    parent = e[u'obj']
                    owned = e[u'kind'] in MC_OWNERS
                else:
                    parent, owned = primary_project, False
                if not owned and bk_child(parent, op[u'name']) is None:
                    new_tops.append((parent, op[u'name']))
            obj = _create(parent, op)
            made[op[u'path'].lower()] = obj
            _write(obj, op)
            if op[u'kind'] == u'property':
                keep = [a.lower() for a in op.get(u'accessors') or []]
                for acc in list(obj.get_children(False)):
                    if _to_unicode(acc.get_name()).lower() not in keep:
                        acc.remove()
        at = u''
        primary_project.save()
    except Exception as e:
        print("DEBUG: write phase failed: %s" % traceback.format_exc())
        failed = []
        for parent, name in reversed(new_tops):
            try:
                half = bk_child(parent, name)
                if half is not None:
                    half.remove()
            except Exception as x:
                failed.append(u"remove %s manually (%s)" % (name, _to_unicode(str(x))))
        for parent, name, path in backups:
            try:
                bk_restore(parent, name, path)
            except Exception as x:
                failed.append(u"restore %s manually from %s (%s)" % (name, path, _to_unicode(str(x))))
        note = (u"ROLLBACK INCOMPLETE: " + u"; ".join(failed)) if failed else u"everything rolled back"
        raise RuntimeError(u"%s%s (%s; nothing saved)" % (at, _to_unicode(str(e)), note))

    emit_result({u'backups': [b[2] for b in backups]})
    print("SCRIPT_SUCCESS: %d operation(s) applied." % len(ops))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
