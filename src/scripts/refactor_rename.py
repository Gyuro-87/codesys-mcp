import sys, scriptengine as script_engine, traceback

# Rename with reference update through the CODESYS refactoring service
# (_refactor_utils.py). Payload (base64 utf-8 JSON):
#   kind 'object':   objectPath, newName, dryRun       (POU, GVL, DUT, ...)
#   kind 'variable': objectPath (owner: POU / GVL / DUT), variable, newName, dryRun
# Task calls of a renamed program are not covered by the refactoring service
# (smoke probe 16) and are updated here with the task primitives.

PAYLOAD_B64 = "{PAYLOAD_B64}"

try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    p = pt_decode_payload(PAYLOAD_B64)
    kind = p.get(u'kind')
    path = p.get(u'objectPath') or u''
    new_name = _to_unicode(p.get(u'newName') or u'').strip()
    obj = find_object_by_path_robust(primary_project, path, "target object")
    if obj is None:
        raise ValueError("Object not found: %s" % path)
    if getattr(obj, 'is_application', False):
        raise ValueError("Applications are never renamed by a tool (CODESYS asks a modal question).")
    handle, guid = rf_handle_guid(obj)
    factories = rf_service().Factories
    old_name = _to_unicode(obj.get_name())

    if kind == u'variable':
        var = _to_unicode(p.get(u'variable') or u'').strip()
        try:
            op = factories.CreateRenameVariableOperation(guid, var, u'MCP rename_variable', new_name)
        except Exception as e:
            raise ValueError("Cannot rename '%s' in %s: %s" % (var, path, e))
        label = u"%s.%s -> %s" % (old_name, var, new_name)
    else:
        # POUs, types and GVLs are signatures: CreateRenameSignatureOperation
        # renames the object and every use (type declarations, calls,
        # qualified access). CreateRenameLanguageModelProvidingObjectOperation
        # renames only the object itself (smoke run 1, R5: the declaration
        # 'fb : FB_Motor' in another POU stayed). It is kept for objects
        # without a declaration (folders and the like).
        if tk_pou_kind(obj) in (u'PROGRAM', u'FUNCTION_BLOCK', u'FUNCTION', u'INTERFACE', u'TYPE', u'VAR_GLOBAL'):
            op = factories.CreateRenameSignatureOperation(guid, u'MCP rename_object', new_name)
        else:
            op = factories.CreateRenameLanguageModelProvidingObjectOperation(handle, guid, u'MCP rename_object', new_name)
        label = u"%s -> %s" % (old_name, new_name)

    affected = rf_preview(op, handle)
    tasks_calling = []
    if kind != u'variable':
        for t in [o for o in primary_project.get_children(True) if hasattr(o, 'kind_of_task')]:
            if old_name in tk_pou_names(t):
                tasks_calling.append(t)

    result = {u'kind': kind, u'rename': label, u'affected': affected,
              u'taskCalls': [_to_unicode(t.get_name()) for t in tasks_calling], u'dryRun': bool(p.get(u'dryRun'))}
    if p.get(u'dryRun'):
        emit_result(result)
        print("SCRIPT_SUCCESS: Dry run.")
        sys.exit(0)

    done = rf_perform(op, handle)
    result[u'modified'] = done[u'modified']
    result[u'warning'] = done[u'warning']
    # The refactoring sometimes updates task calls itself (seen in one
    # direction of the same rename, smoke run 2); only the rest is done here.
    updated, by_refactoring = [], []
    for t in tasks_calling:
        names = tk_pou_names(t)
        if old_name in names and new_name not in names:
            tk_rename_call(t, old_name, new_name)
            updated.append(_to_unicode(t.get_name()))
        else:
            by_refactoring.append(_to_unicode(t.get_name()))
    result[u'taskCalls'] = updated
    result[u'taskCallsByRefactoring'] = by_refactoring
    primary_project.save()
    emit_result(result)
    print("SCRIPT_SUCCESS: %s" % label)
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
