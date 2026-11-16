import sys, scriptengine as script_engine, os, traceback

PARENT_DEVICE_PATH = "{PARENT_DEVICE_PATH}"
DEVICE_NAME = "{DEVICE_NAME}"
DEVICE_TYPE_STR = "{DEVICE_TYPE}"  # numeric string (CODESYS device type)
DEVICE_ID = "{DEVICE_ID}"  # device identification string, e.g. "0000 0002"
DEVICE_VERSION = "{DEVICE_VERSION}"  # exact version from the repository

# Device objects expose add(name, type, id, version, module=None) with
# type: int, id: str, version: str (SP20 P5 stub ScriptDeviceObject.pyi).
# There is no add_device() method. The id is a string such as "0000 0002"
# (the format of DeviceID.id in the device repository), not a number.

try:
    print("DEBUG: add_device: parent='%s' name='%s' type='%s' id='%s' ver='%s'" %
          (PARENT_DEVICE_PATH, DEVICE_NAME, DEVICE_TYPE_STR, DEVICE_ID, DEVICE_VERSION))
    primary_project = ensure_project_open(PROJECT_FILE_PATH)
    if not DEVICE_NAME:
        raise ValueError("Device name empty.")
    if not PARENT_DEVICE_PATH:
        raise ValueError("Parent device path empty.")
    if not DEVICE_ID:
        raise ValueError("deviceId empty (expected a string such as '0000 0002').")
    if not DEVICE_VERSION:
        raise ValueError("version empty (expected the exact repository version, e.g. '3.5.16.0').")

    try:
        device_type = int(DEVICE_TYPE_STR)
    except Exception:
        raise ValueError("deviceType must be a numeric CODESYS device type (e.g. 110 for Ethernet).")

    parent_obj = find_object_by_path_robust(primary_project, PARENT_DEVICE_PATH, "parent device")
    if parent_obj is None:
        raise ValueError("Parent device not found at path: %s" % PARENT_DEVICE_PATH)
    if not hasattr(parent_obj, 'add') or not hasattr(parent_obj, 'get_device_identification'):
        raise TypeError(
            "Object at '%s' is not a device (no add / get_device_identification); "
            "devices can only be added under device objects." % PARENT_DEVICE_PATH
        )

    before = set()
    for child in parent_obj.get_children(False):
        before.add(getattr(child, 'get_name', lambda: '')())
    if DEVICE_NAME in before:
        raise ValueError("'%s' already has a child named '%s'." % (PARENT_DEVICE_PATH, DEVICE_NAME))

    parent_obj.add(DEVICE_NAME, device_type, DEVICE_ID, DEVICE_VERSION)

    new_device = None
    for child in parent_obj.get_children(False):
        if getattr(child, 'get_name', lambda: '')() == DEVICE_NAME:
            new_device = child
            break
    if new_device is None:
        raise RuntimeError(
            "add() returned without error but no child named '%s' appeared under '%s'." %
            (DEVICE_NAME, PARENT_DEVICE_PATH)
        )

    ident = None
    try:
        di = new_device.get_device_identification()
        ident = {u"type": int(di.type), u"id": _to_unicode(di.id), u"version": _to_unicode(di.version)}
    except Exception as id_err:
        print("WARN: could not read the new device identification: %s" % id_err)

    primary_project.save()
    print("DEBUG: Project saved.")

    emit_result({
        u"parent_path": _to_unicode(PARENT_DEVICE_PATH),
        u"device_name": _to_unicode(DEVICE_NAME),
        u"device_type": device_type,
        u"device_id": _to_unicode(DEVICE_ID),
        u"version": _to_unicode(DEVICE_VERSION),
        u"identification": ident,
    })
    print("Device added: %s/%s" % (PARENT_DEVICE_PATH, DEVICE_NAME))
    print("SCRIPT_SUCCESS: Device added.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error adding device under '%s': %s\n%s" % (PARENT_DEVICE_PATH, e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    sys.exit(1)
