import sys, scriptengine as script_engine, os, traceback, time, glob

# create_project with a root device: an empty project plus the device, built
# entirely through the scripting API (no template). Verified on SP20 P5:
#   projects.create(path, True)          -> Project Settings, __VisualizationStyle
#   project.add(name, type, id, version) -> Device / Plc Logic / Application /
#                                           Library Manager (created by CODESYS)
#   app.create_task_configuration(), tc.create_task(name): cyclic, t#20ms by
#   default; interval is written as 't#<n>ms'
#   app.create_pou(name, PouType.Program, ImplementationLanguages.st)
#   task.pous.add(name)
#   libman.add_placeholder('Standard', 'Standard, * (System)')  (as in the
#   Standard template; the device-created application has no Standard library)
PROJECT_FILE_PATH = "{PROJECT_FILE_PATH}"
DEVICE_NAME = "{DEVICE_NAME}"
DEVICE_TYPE = "{DEVICE_TYPE}"
DEVICE_ID = "{DEVICE_ID}"
DEVICE_VERSION = "{DEVICE_VERSION}"  # empty = newest installed version
MAIN_TASK = "{MAIN_TASK}"  # 'true' / 'false'
CYCLE_MS = "{CYCLE_MS}"
PLC_PRG = "{PLC_PRG}"  # 'true' / 'false'
STANDARD_LIBRARY = "{STANDARD_LIBRARY}"  # 'true' / 'false'

step = "start"
started = time.time()
project = None
created_file = False


def _version_key(v):
    parts = []
    for x in _to_unicode(v).split(u'.'):
        try:
            parts.append(int(x))
        except Exception:
            parts.append(-1)
    return parts


def _newest_version(dev_type, dev_id):
    versions = []
    for entry in script_engine.device_repository.get_all_devices():
        try:
            did = entry.device_id
            if int(did.type) == dev_type and _to_unicode(did.id) == dev_id:
                versions.append(_to_unicode(did.version))
        except Exception:
            continue
    if not versions:
        raise ValueError("no installed device with type %d and id '%s' (see list_device_repository)" % (dev_type, dev_id))
    return sorted(versions, key=_version_key)[-1]


def _child(parent, name):
    for c in parent.get_children(False):
        if c.get_name() == name:
            return c
    return None


try:
    step = "check arguments"
    if not PROJECT_FILE_PATH:
        raise ValueError("project file path empty")
    if not PROJECT_FILE_PATH.lower().endswith('.project'):
        raise ValueError("project file must end with .project")
    if os.path.exists(PROJECT_FILE_PATH):
        raise ValueError("target already exists (not overwritten): %s" % PROJECT_FILE_PATH)
    dev_type = int(DEVICE_TYPE)
    want_task = MAIN_TASK == 'true'
    want_prg = PLC_PRG == 'true'
    cycle_ms = int(CYCLE_MS)

    step = "close the current project"
    current = script_engine.projects.primary
    if current is not None:
        if getattr(current, 'dirty', False):
            raise RuntimeError("the open project '%s' has unsaved changes; save or close it first" % current.path)
        current.close()

    step = "resolve device version"
    version = DEVICE_VERSION or _newest_version(dev_type, DEVICE_ID)

    step = "create the project file"
    target_dir = os.path.dirname(PROJECT_FILE_PATH)
    if target_dir and not os.path.exists(target_dir):
        os.makedirs(target_dir)
    project = script_engine.projects.create(PROJECT_FILE_PATH, True)
    created_file = True

    step = "add device"
    project.add(DEVICE_NAME, dev_type, DEVICE_ID, version)
    device = _child(project, DEVICE_NAME)
    if device is None:
        raise RuntimeError("device '%s' did not appear in the project" % DEVICE_NAME)

    step = "find the application"
    apps = [o for o in device.get_children(True) if getattr(o, 'is_application', False)]
    if not apps:
        raise RuntimeError("the device created no application (not a PLC device?)")
    # Kept as CODESYS names it: renaming an application always raises a
    # modal "no online change will be possible" confirmation (SP20 P5;
    # ScriptObject.rename and ObjectManager.RenameObject alike, and
    # system.prompt_answers cannot catch it).
    app = apps[0]

    libs = []
    if STANDARD_LIBRARY == 'true':
        step = "add the Standard library"
        libman = [c for c in app.get_children(False) if getattr(c, 'is_libman', False)]
        if not libman:
            raise RuntimeError("the application has no Library Manager")
        libman[0].add_placeholder('Standard', 'Standard, * (System)')
        libs.append(u'Standard, * (System)')

    task_info = None
    if want_task:
        step = "create the task configuration"
        tc = app.create_task_configuration()
        step = "create MainTask"
        task = tc.create_task('MainTask')
        task.kind_of_task = script_engine.KindOfTask.Cyclic
        task.interval = 't#%dms' % cycle_ms
        task_info = {u"name": u"MainTask", u"interval": _to_unicode(task.interval), u"priority": _to_unicode(task.priority)}

    prg = False
    if want_prg:
        step = "create PLC_PRG"
        app.create_pou('PLC_PRG', script_engine.PouType.Program, script_engine.ImplementationLanguages.st)
        prg = True
        if want_task:
            step = "assign PLC_PRG to MainTask"
            task.pous.add('PLC_PRG')

    step = "save the project"
    project.save()

    emit_result({
        u"project": _to_unicode(PROJECT_FILE_PATH),
        u"device": {u"name": _to_unicode(DEVICE_NAME), u"type": dev_type, u"id": _to_unicode(DEVICE_ID),
                    u"version": _to_unicode(version), u"version_was_default": not DEVICE_VERSION},
        u"application": _to_unicode(app.get_name()),
        u"task": task_info,
        u"plc_prg": prg,
        u"libraries_added": libs,
    })
    print("SCRIPT_SUCCESS: Project created with device.")
    sys.exit(0)
except Exception as e:
    print(traceback.format_exc())
    cleanup = []
    if project is not None:
        try:
            project.close()
            cleanup.append("project closed")
        except Exception as close_err:
            cleanup.append("close failed: %s" % close_err)
    if created_file:
        # The .project file plus the side files CODESYS wrote during this call
        # (<name>-*.opt, <name>_project.precompilecache, <name>.~u, ...).
        stem = os.path.splitext(PROJECT_FILE_PATH)[0]
        for f in sorted(set([PROJECT_FILE_PATH] + glob.glob(stem + '-*') + glob.glob(stem + '_*') + glob.glob(stem + '.*'))):
            try:
                if os.path.isfile(f) and os.path.getmtime(f) >= started - 1:
                    os.remove(f)
                    cleanup.append("removed %s" % os.path.basename(f))
            except Exception as rm_err:
                cleanup.append("could not remove %s: %s" % (os.path.basename(f), rm_err))
    msg = "create_project failed at step '%s': %s" % (step, e)
    if cleanup:
        msg += " (cleanup: %s)" % "; ".join(cleanup)
    print("SCRIPT_ERROR: %s" % msg)
    sys.exit(1)
