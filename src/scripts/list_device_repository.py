import sys, scriptengine as script_engine, os, traceback

VENDOR_FILTER = "{VENDOR_FILTER}"  # case-insensitive substring; empty = no filter
NAME_FILTER = "{NAME_FILTER}"  # case-insensitive substring; empty = no filter
MAX_RESULTS_STR = "{MAX_RESULTS}"  # numeric string

# Read-only against the GLOBAL device repository - no project state needed.
# Each entry of device_repository.get_all_devices() is a
# ScriptDeviceDescription (SP20 P5 stub ScriptDeviceDescription.pyi):
#   .device_id   -> DeviceID with .type (int), .id (str, e.g. '0000 0002'),
#                   .version (str)
#   .device_info -> ScriptDeviceInfo with .name, .vendor, .description,
#                   .categories (tuple of int), .order_number
# type / id / version are exactly the arguments of device.add(), i.e. of the
# add_device tool.


def _text(obj, attr):
    try:
        v = getattr(obj, attr)
    except Exception:
        return None
    if v is None:
        return None
    v = _to_unicode(v).strip()
    return v or None


try:
    print("DEBUG: list_device_repository: vendor='%s' name='%s' max=%s" %
          (VENDOR_FILTER, NAME_FILTER, MAX_RESULTS_STR))

    max_results = int(MAX_RESULTS_STR) if MAX_RESULTS_STR else 500
    vendor_filter_lc = VENDOR_FILTER.lower()
    name_filter_lc = NAME_FILTER.lower()

    repo = getattr(script_engine, 'device_repository', None)
    if repo is None:
        raise RuntimeError("scriptengine.device_repository is not available in this CODESYS.")
    listing = list(repo.get_all_devices())
    print("DEBUG: %d entries in the device repository" % len(listing))

    devices = []
    truncated = False
    unreadable = 0
    for entry in listing:
        try:
            did = entry.device_id
            info = entry.device_info
        except Exception:
            unreadable += 1
            continue
        name = _text(info, 'name')
        vendor = _text(info, 'vendor')
        if vendor_filter_lc and (vendor is None or vendor_filter_lc not in vendor.lower()):
            continue
        if name_filter_lc and (name is None or name_filter_lc not in name.lower()):
            continue
        try:
            categories = [int(c) for c in (info.categories or [])]
        except Exception:
            categories = []
        devices.append({
            u'name': name,
            u'vendor': vendor,
            u'device_type': int(did.type),
            u'device_id': _to_unicode(did.id),
            u'version': _to_unicode(did.version),
            u'description': _text(info, 'description'),
            u'order_number': _text(info, 'order_number'),
            u'categories': categories,
        })
        if len(devices) >= max_results:
            truncated = True
            break

    emit_result({
        u"devices": devices,
        u"count": len(devices),
        u"truncated": truncated,
        u"total_in_repo": len(listing),
        u"unreadable_entries": unreadable,
        u"vendor_filter": _to_unicode(VENDOR_FILTER) if VENDOR_FILTER else None,
        u"name_filter": _to_unicode(NAME_FILTER) if NAME_FILTER else None,
    })
    print("Devices listed: %d / %d (truncated=%s)" % (len(devices), len(listing), truncated))
    print("SCRIPT_SUCCESS: list_device_repository complete.")
    sys.exit(0)
except Exception as e:
    detailed_error = traceback.format_exc()
    error_message = "Error listing device repository: %s\n%s" % (e, detailed_error)
    print(error_message)
    print("SCRIPT_ERROR: %s" % error_message)
    sys.exit(1)
