import sys, scriptengine as script_engine, traceback

# Payload (base64 utf-8 JSON), see src/tasks.ts ConfigureTaskPayload:
#   applicationPath, taskName, create, kind, interval, priority, event,
#   addPous, removePous, position, dryRun
# Everything is validated before the first change; dryRun stops there.

PAYLOAD_B64 = "{PAYLOAD_B64}"

try:
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    p = pt_decode_payload(PAYLOAD_B64)
    task_name = p.get(u'taskName') or u''
    if not task_name:
        raise ValueError("taskName empty.")
    app = tk_application(primary_project, p.get(u'applicationPath') or u'')
    tc = tk_task_config(app)
    task = None
    for t in tk_tasks(tc):
        if t.get_name() == task_name:
            task = t
    create = bool(p.get(u'create'))
    if create and task is not None:
        raise ValueError("Task '%s' already exists; omit create." % task_name)
    if not create and task is None:
        known = u", ".join([_to_unicode(t.get_name()) for t in tk_tasks(tc)]) or u"(none)"
        raise ValueError("Task '%s' not found (tasks: %s); pass create=true to create it." % (task_name, known))

    kind = p.get(u'kind')
    kind_value = None
    if kind:
        kind_value = getattr(script_engine.KindOfTask, kind, None)
        if kind_value is None:
            raise ValueError("Unknown task kind '%s'. KindOfTask: %s" % (kind, tk_api(script_engine.KindOfTask)))

    warnings = []
    before = tk_describe(task) if task is not None else None
    current = list(before[u'pous']) if before else []

    to_add = []
    for ref in (p.get(u'addPous') or []):
        name, hits = tk_find_pou(app, ref)
        if not hits:
            raise ValueError("POU '%s' not found in application '%s'." % (ref, app.get_name()))
        if len(hits) > 1:
            raise ValueError("POU name '%s' is ambiguous (%d objects)." % (name, len(hits)))
        k = tk_pou_kind(hits[0])
        if k != u'PROGRAM':
            raise ValueError("'%s' is %s, not a PROGRAM; only programs can be called by a task." % (name, k or u'not a textual POU'))
        if name in current or name in to_add:
            warnings.append(u"'%s' is already called by the task; not added again." % name)
            continue
        to_add.append(name)
    to_remove = []
    for ref in (p.get(u'removePous') or []):
        name = ref.replace('\\', '/').strip('/').split('/')[-1]
        if name not in current:
            warnings.append(u"'%s' is not called by the task; nothing to remove." % name)
        elif name not in to_remove:
            to_remove.append(name)

    position = p.get(u'position')
    after_pous = [n for n in current if n not in to_remove]
    if position is None or position >= len(after_pous):
        after_pous = after_pous + to_add
    else:
        after_pous = after_pous[:position] + to_add + after_pous[position:]

    planned = {
        u'name': task_name,
        u'kind': kind or (before[u'kind'] if before else None),
        u'interval': p.get(u'interval') or (before[u'interval'] if before else None),
        u'priority': _to_unicode(p.get(u'priority')) if p.get(u'priority') is not None else (before[u'priority'] if before else None),
        u'event': p.get(u'event') or (before[u'event'] if before else None),
        u'pous': after_pous,
    }

    if p.get(u'dryRun'):
        emit_result({u'dryRun': True, u'created': create, u'before': before, u'after': planned, u'warnings': warnings})
        print("SCRIPT_SUCCESS: Dry run.")
        sys.exit(0)

    if create:
        if tc is None:
            tc = app.create_task_configuration()
        task = tc.create_task(task_name)
    if kind_value is not None:
        task.kind_of_task = kind_value
    if p.get(u'interval'):
        task.interval = p.get(u'interval')
    if p.get(u'priority') is not None:
        try:
            task.priority = str(p.get(u'priority'))
        except Exception as e:
            raise RuntimeError("Setting priority failed: %s. Task members: %s" % (e, tk_api(task)))
    if p.get(u'event'):
        try:
            task.event = p.get(u'event')
        except Exception as e:
            raise RuntimeError("Setting event failed: %s. Task members: %s" % (e, tk_api(task)))

    pous = task.pous
    removed_with = []
    for name in to_remove:
        removed_with.append(tk_remove_call(task, name))
    for k, name in enumerate(to_add):
        if position is None:
            pous.add(name)
        else:
            if not hasattr(pous, 'insert'):
                raise RuntimeError("position is not supported here (task.pous has no insert; members: %s). Omit position." % tk_api(pous))
            pous.insert(position + k, name)

    # The task.pous calls can fail silently (remove(item) was a no-op on SP20 P5):
    # compare with the plan before saving.
    actual = tk_pou_names(task)
    if actual != after_pous:
        raise RuntimeError(
            "Program calls of '%s' differ from the plan: expected [%s], got [%s]. Project NOT saved; "
            "check the task in the IDE (or close the project without saving)." % (
                task_name, u", ".join(after_pous), u", ".join(actual)))

    primary_project.save()
    emit_result({u'dryRun': False, u'created': create, u'before': before, u'after': tk_describe(task),
                 u'warnings': warnings, u'removedWith': removed_with})
    print("SCRIPT_SUCCESS: Task '%s' configured." % task_name)
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
