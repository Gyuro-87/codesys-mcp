# Shared helpers for the visualization tools (list_visualizations,
# get_visualization, create_visualization, set_visualization_interface,
# add/update/delete_visu_elements). Prepended after _text_utils and
# find_object_by_path.
#
# API (SP20 P5, ScriptDriverVisualization.plugin 4.7.0.0, no stub file):
#   app/folder.create_visualobject(name)
#   visu.visual_element_list: add_element(VisualElementType), add_element_copy,
#       remove(elem), remove_id(id), iteration, len()
#   visu.input_action_factory: create_change_shown_visualization,
#       create_write_variable, create_write_variable_default,
#       create_execute_st_code
#   visu.create_frame_reference(name)   (does NOT check that name exists)
#   elem.get_property(path) / elem.set_property(path, value)
#       path = English display path of the property editor, e.g. 'Position.X'
#   elem.add_input_action(action, InputActionEventType)
#   elem.set_frame_references(List[IScriptVisualFrameReference])
#   elem.id is reused after deletes; elem.ReadOnlyElement.Identification
#   (GUID) is stable and is used as element uid.
# The visualization interface is not exposed; it is read and written through
# export_native/import_native (TextDocument/TextBlobForSerialisation).

import System

VU_VISU_TYPE = u"f18bec89-9fef-401d-9953-2f11739a6808"
VU_VM_TYPE = u"4d3fdb8f-ab50-4c35-9d3a-d4bb9bb9a628"
VU_STYLE_TYPE = u"8e687a04-7ca7-42d3-be06-fcbda676c5ef"
VU_NS = "_3S.CoDeSys.ScriptDriverVisualization.VisualObject."

_vu_cache = {}


def vu_decode_payload(b64):
    """Decode a base64(utf-8 JSON) payload sent by the TS layer."""
    import json
    if not b64:
        return {}
    raw = System.Convert.FromBase64String(b64)
    return json.loads(System.Text.Encoding.UTF8.GetString(raw))


def _vu_assembly(name):
    for a in System.AppDomain.CurrentDomain.GetAssemblies():
        if a.GetName().Name == name:
            return a
    raise RuntimeError("CODESYS assembly '%s' is not loaded (visualization plugin missing?)." % name)


def vu_type(short_name):
    key = "t:" + short_name
    if key not in _vu_cache:
        t = _vu_assembly("ScriptDriverVisualization.plugin").GetType(VU_NS + short_name)
        if t is None:
            raise RuntimeError("Visualization scripting type '%s' not found." % short_name)
        _vu_cache[key] = t
    return _vu_cache[key]


def vu_enum(type_name, value):
    t = vu_type(type_name)
    names = list(System.Enum.GetNames(t))
    if value not in names:
        raise ValueError("Unknown %s '%s'. Valid: %s" % (type_name, value, ", ".join(names)))
    return System.Enum.Parse(t, value)


def vu_localizer():
    if "lp" not in _vu_cache:
        t = _vu_assembly("VisualElem.plugin").GetType("_3S.CoDeSys.VisualElem.LocalizedProperties")
        _vu_cache["lp"] = t.GetProperty("Singleton").GetValue(None, None)
    return _vu_cache["lp"]


# --- objects -----------------------------------------------------------------

def vu_type_of(obj):
    try:
        return unicode(obj.type).lower()
    except Exception:
        return u""


def vu_is_visu(obj):
    return vu_type_of(obj) == VU_VISU_TYPE


def vu_object_path(obj):
    parts = []
    cur = obj
    guard = 0
    while cur is not None and guard < 64:
        guard += 1
        try:
            if getattr(cur, 'is_root', False):
                break
        except Exception:
            pass
        try:
            parts.append(_to_unicode(cur.get_name()))
        except Exception:
            break
        try:
            cur = cur.parent
        except Exception:
            break
    parts.reverse()
    return u"/".join(parts)


def vu_resolve_visu(project, path, writable=False):
    obj = find_object_by_path_robust(project, path, "visualization")
    if obj is None:
        raise ValueError("Visualization not found: '%s'" % path)
    t = vu_type_of(obj)
    if t in (VU_VM_TYPE, VU_STYLE_TYPE):
        raise ValueError("'%s' is the Visualization Manager / visualization style; it is protected and cannot be %s here." % (path, "modified" if writable else "read"))
    if t != VU_VISU_TYPE:
        raise TypeError("'%s' is not a visualization." % path)
    return obj


def vu_all_visus(project):
    result = []
    for o in project.get_children(True):
        if vu_is_visu(o):
            result.append(o)
    return result


def vu_find_visu_by_name(project, name):
    """Visualization referenced by name (frames, change-shown-visu)."""
    hits = [v for v in vu_all_visus(project) if v.get_name() == name]
    if not hits:
        raise ValueError("Referenced visualization '%s' does not exist in the project." % name)
    return hits[0]


# --- values ------------------------------------------------------------------

_VU_NET_INTS = (System.Byte, System.SByte, System.Int16, System.UInt16, System.Int32,
                System.UInt32, System.Int64, System.UInt64)
# Scale limits of meter / bar / slider are System.Single (a Python float is a
# System.Double).
_VU_NET_FLOATS = (float, System.Single, System.Double)


def vu_value(v):
    """CODESYS property value -> JSON-safe value. Objects (style colors,
    fonts) become {'complex': text} and are read-only for the tools."""
    if v is None:
        return None
    if hasattr(v, "Expression") and hasattr(v, "Unit"):
        # FontSizeObject (Font variables.Size): the expression is the value.
        return _to_unicode(v.Expression or u"")
    if isinstance(v, (bool, System.Boolean)):
        return bool(v)
    if isinstance(v, (int, long) + _VU_NET_INTS):
        return int(v)
    if isinstance(v, _VU_NET_FLOATS):
        return float(v)
    if isinstance(v, basestring):
        return _to_unicode(v)
    try:
        return {u"complex": _to_unicode(v.ToString())}
    except Exception:
        return {u"complex": u"?"}


# --- elements ----------------------------------------------------------------

def vu_uid(elem):
    return unicode(elem.ReadOnlyElement.Identification)


def vu_shape(elem):
    """VISU_ST_* of Rectangle/RoundedRectangle/Ellipse ('' = rectangle)."""
    ro = elem.ReadOnlyElement
    try:
        nodes = ro.DescriptionTree.TypeNodes
        for k in range(len(nodes)):
            if nodes[k].Name == "m_StaticType":
                m = ro.MemberList.GetVisualElemMemberByTypeNodeId(nodes[k].CRCIdNumber)
                if m is not None and m.Value is not None:
                    return _to_unicode(m.Value)
                return u""
    except Exception:
        pass
    return None


# Expression properties whose intermediate tree nodes have no display text, so
# the walk cannot name them (they collapse to '<group>.Variable'); the paths
# below are the property editor names and work with get/set_property.
VU_TYPE_EXTRA_PATHS = {
    u"VisuFbWebBrowser": (u"Control variables.URL", u"Control variables.Show",
                          u"Control variables.Back", u"Control variables.Forward"),
    # Spin box: min / max collapse to 'Value range.Integral value' (which
    # get_property does not know), the interval to 'Variable' (the main
    # variable wins). Probe 2026-12-24, SP20 P5.
    u"VisuFbElemSpinControl": (u"Value range.Minimum value", u"Value range.Maximum value", u"Interval"),
    # Slider: m_prPageSize.Variable also collapses to 'Variable'.
    u"VisuFbElemSlider": (u"Page size",),
}


def vu_property_nodes(elem):
    """[(display path, accepts_expression)] of the element's leaf properties."""
    lp = vu_localizer()
    out = []
    seen = set()

    def walk(n, parts):
        try:
            nm = lp.GetName(n)
        except Exception:
            nm = None
        vis = bool(nm) and bool(n.DisplayTextId)
        p2 = parts + [_to_unicode(nm)] if vis else parts
        cc = n.ChildCount
        if cc == 0 and vis:
            path = u".".join(p2)
            if path not in seen:
                seen.add(path)
                out.append((path, bool(getattr(n, "AcceptsExpression", False))))
        for k in range(cc):
            walk(n[k], p2)

    nodes = elem.ReadOnlyElement.DescriptionTree.TypeNodes
    for k in range(len(nodes)):
        walk(nodes[k], [])
    extra = VU_TYPE_EXTRA_PATHS.get(_to_unicode(elem.ReadOnlyElement.TypeName), ())
    for p, ex in ((u"Input configuration.Tap.Variable", True), (u"Input configuration.Tap.Tap FALSE", False),
                  (u"Input configuration.Toggle.Variable", True)) + tuple((x, True) for x in extra):
        if p not in seen:
            out.append((p, ex))
    return out


def vu_property_paths(elem):
    return [p for p, _ in vu_property_nodes(elem)]


def vu_read_props(elem):
    props = {}
    for path in vu_property_paths(elem):
        if path.startswith(u"References"):
            continue
        if path in VU_LAZY_MEMBERS:
            props[path] = vu_lazy_read(elem, path)
            continue
        try:
            props[path] = vu_value(elem.get_property(path))
        except Exception:
            pass
    return props


def vu_frame_refs(elem):
    """[(visu_name, [param, ...])] of a frame element, else None."""
    ro = elem.ReadOnlyElement
    try:
        if not ro.IsFrame:
            return None
    except Exception:
        return None
    nodes = ro.DescriptionTree.TypeNodes
    for k in range(len(nodes)):
        if nodes[k].Name == "m_References":
            arr = nodes[k][0]
            refs = []
            for i in range(arr.ChildCount):
                rn = arr[i]
                name = _to_unicode(getattr(rn, "ReferencedVisualization", u""))
                params = [_to_unicode(rn[j].Name) for j in range(rn.ChildCount)]
                refs.append((name, params))
            return refs
    return []


def vu_frame_json(elem):
    refs = vu_frame_refs(elem)
    if refs is None:
        return None
    out = []
    for name, params in refs:
        vals = {}
        for p in params:
            try:
                vals[p] = vu_value(elem.get_property(u"References.%s.%s" % (name, p)))
            except Exception:
                vals[p] = None
        out.append({u"visualization": name, u"params": vals})
    return out


def vu_input_events(elem):
    out = []
    try:
        evs = elem.ReadOnlyElement.InputEvents
    except Exception:
        return out
    for ev in evs:
        acts = []
        for i, a in enumerate(ev.Actions):
            acts.append({u"index": i, u"type": _to_unicode(a.GetType().Name), u"text": _to_unicode(a.ToString())})
        out.append({u"event": _to_unicode(ev.EventName), u"actions": acts})
    return out


def vu_opt_prop(elem, path):
    """Value of path, or None when the element has no such property (point
    based elements such as Line / Polygon / Polyline / BezierCurve have no
    Position.*)."""
    try:
        return vu_value(elem.get_property(path))
    except Exception:
        return None


def vu_element_json(elem, index, include_props=True):
    ro = elem.ReadOnlyElement
    d = {
        u"uid": vu_uid(elem),
        u"index": index,
        u"id": int(elem.id),
        u"typeName": _to_unicode(ro.TypeName),
        u"elementName": _to_unicode(ro.ElementName),
        u"shape": vu_shape(elem),
        u"name": vu_value(elem.get_property("Element name")),
        u"x": vu_opt_prop(elem, "Position.X"),
        u"y": vu_opt_prop(elem, "Position.Y"),
        u"width": vu_opt_prop(elem, "Position.Width"),
        u"height": vu_opt_prop(elem, "Position.Height"),
    }
    if include_props:
        d[u"properties"] = vu_read_props(elem)
    fr = vu_frame_json(elem)
    if fr is not None:
        d[u"frame"] = fr
    evs = vu_input_events(elem)
    if evs:
        d[u"inputEvents"] = evs
    return d


def vu_elements(visu):
    return [e for e in visu.visual_element_list]


def vu_find_element(visu, ref):
    """Element by uid (GUID) or by element name. Raises if missing/ambiguous."""
    ref = _to_unicode(ref)
    elems = vu_elements(visu)
    hits = [e for e in elems if vu_uid(e).lower() == ref.lower()]
    if not hits:
        hits = [e for e in elems if _to_unicode(e.get_property("Element name")) == ref]
    if not hits:
        raise ValueError("Element '%s' not found in '%s' (use uid or element name)." % (ref, visu.get_name()))
    if len(hits) > 1:
        raise ValueError("Element name '%s' is ambiguous in '%s'; use the uid." % (ref, visu.get_name()))
    return hits[0]


def vu_refetch(visu, elem):
    """Fresh wrapper of elem: after set_frame_references the wrapper of a
    newly added element keeps a stale ReadOnlyElement (no references)."""
    uid = vu_uid(elem)
    for e in vu_elements(visu):
        if vu_uid(e) == uid:
            return e
    raise RuntimeError("Element %s vanished from '%s'." % (uid, visu.get_name()))


def vu_unique_name(visu, base):
    names = set([_to_unicode(e.get_property("Element name")) for e in vu_elements(visu)])
    if base not in names:
        return base
    i = 1
    while (u"%s_%d" % (base, i)) in names:
        i += 1
    return u"%s_%d" % (base, i)


# get/set_property only resolve a path whose member exists in the element's
# member list (and whose node is visible). These members are not created with
# the element (SP20 P5: a new Button / Rectangle / Polygon / Pie has no
# m_bUseGradient member, the IDE adds it on the first edit). A member holding
# the default value is dropped when the object is stored, so a missing member
# means "default". get/set_property fail while the member is missing and also
# after it was reset to the default, so these paths bypass them: vu_lazy_read
# reads the member list, vu_lazy_write sets or adds the member through the
# object manager. path -> (type node name, default value).
VU_LAZY_MEMBERS = {
    u"Use gradient color": (u"m_bUseGradient", False),
}


def vu_lazy_node_crc(elem, path):
    """CRC id of the type node behind a VU_LAZY_MEMBERS path, None if the
    element type has no such node."""
    node_name = VU_LAZY_MEMBERS[path][0]
    nodes = elem.ReadOnlyElement.DescriptionTree.TypeNodes
    for k in range(len(nodes)):
        if nodes[k].Name == node_name and nodes[k].ChildCount == 0:
            return nodes[k].CRCIdNumber
    return None


def vu_lazy_read(elem, path):
    """Current value of a VU_LAZY_MEMBERS path from the member list (missing
    member = default)."""
    crc = vu_lazy_node_crc(elem, path)
    m = elem.ReadOnlyElement.MemberList.GetVisualElemMemberByTypeNodeId(crc)
    return VU_LAZY_MEMBERS[path][1] if m is None or m.Value is None else vu_value(m.Value)


def vu_lazy_write(visu, elem, path, value):
    """Write a VU_LAZY_MEMBERS path through the object manager: set the
    member's value, or add the member when it is missing (get/set_property
    are unreliable for these: they fail while the member is missing and
    after it was reset to the default)."""
    node_name = VU_LAZY_MEMBERS[path][0]
    crc = vu_lazy_node_crc(elem, path)
    uid = elem.ReadOnlyElement.Identification
    member_type = _vu_assembly("VisualElem.plugin").GetType("_3S.CoDeSys.VisualElem.VisualElemMember")
    om = vu_object_manager()
    handle, guid = _vu_handle_guid(visu)
    mo = om.GetObjectToModify(handle, guid)
    done = False
    try:
        for el in mo.Object.VisualElemList:
            if el.Identification == uid:
                m = el.MemberList.GetVisualElemMemberByTypeNodeId(crc)
                if m is not None:
                    m.Value = value
                else:
                    args = System.Array[System.Object]([System.Int64(crc), node_name, value])
                    el.MemberList.Add(System.Activator.CreateInstance(member_type, args))
                done = True
                break
    finally:
        om.SetObject(mo, done, None)
    if not done:
        raise RuntimeError("element %s not found in the modifiable visualization" % vu_uid(elem))


def _vu_missing_prop_error(label, path):
    if path.startswith(u"Radius setting."):
        return ValueError("%s: '%s' is not available here: it exists on RoundedRectangle only, needs a device "
                          "that supports a configurable radius (CODESYS 'ConfigurableRoundRectRadius'; "
                          "e.g. not CODESYS Control Win), and 'Radius setting.Value' also needs "
                          "'Radius setting.Radius' = VISU_ST_EXPLICIT (set both in one call)." % (label, path))
    return ValueError("%s: unknown property '%s'." % (label, path))


_VU_NO_PROP = object()


def vu_planned_old(elem, path, props):
    """Current value for the diff of a path get_property cannot resolve yet:
    the initial value of a lazy member the type has (VU_LAZY_MEMBERS), None
    for 'Radius setting.Value' made visible by 'Radius setting.Radius' =
    VISU_ST_EXPLICIT in the same call, else _VU_NO_PROP."""
    if path in VU_LAZY_MEMBERS and vu_lazy_node_crc(elem, path) is not None:
        return vu_lazy_read(elem, path)
    if path == u"Radius setting.Value" and (props or {}).get(u"Radius setting.Radius") == u"VISU_ST_EXPLICIT":
        try:
            elem.get_property(u"Radius setting.Radius")
            return None
        except Exception:
            pass
    return _VU_NO_PROP


def vu_prop_order(props):
    """Sorted paths, except that 'Radius setting.Value' (visible only with
    Radius = VISU_ST_EXPLICIT) goes before 'Radius setting.Radius' when the
    call switches the radius type away from VISU_ST_EXPLICIT."""
    paths = sorted(props.keys())
    r, v = u"Radius setting.Radius", u"Radius setting.Value"
    if r in paths and v in paths and props[r] != u"VISU_ST_EXPLICIT":
        paths.remove(v)
        paths.insert(paths.index(r), v)
    return paths


VU_SCALE_START = u"Scale.Scale start"
VU_SCALE_END = u"Scale.Scale end"


VU_SCALE_WATCH = (u"Scale.Main scale", u"Scale.Subscale", u"Scale.Scale start", u"Scale.Scale end")


def vu_scale_effects(requested, before, after):
    """Scale values CODESYS changed on its own: meter and bar display re-round
    the end to start + n * main scale on every scale write. requested: the
    props of the call; before / after: {path: number} around all writes.
    Returns [(path, old, new, warning)] for a value not asked for that changed,
    and for an asked number stored differently. Plain Python (unit-tested)."""
    def num(v):
        if isinstance(v, bool):
            return None
        try:
            return float(v)
        except (TypeError, ValueError):
            return None

    def same(a, b):
        return abs(a - b) <= 1e-6 * max(1.0, abs(b))  # values are .NET Single

    out = []
    for path in sorted(after):
        now = num(after[path])
        old = num(before.get(path))
        if now is None:
            continue
        if path in requested:
            want = num(requested[path])
            if want is not None and not same(now, want):
                out.append((path, old, now, u"CODESYS stored %g instead of the requested %g" % (now, want)))
        elif old is not None and not same(now, old):
            out.append((path, old, now, u"changed by CODESYS, not requested"))
    return out


def vu_change_dict(c):
    """(path, old, new[, warning[, removed]]) -> the change entry of RESULT_JSON."""
    d = {u"field": c[0], u"old": c[1], u"new": c[2]}
    if len(c) > 3 and c[3]:
        d[u"warning"] = c[3]
    if len(c) > 4 and c[4]:
        d[u"removed"] = True
    return d


def vu_scale_plan(cur_start, cur_end, props, paths, label):
    """Pure part of vu_scale_order (no CODESYS objects; unit-tested): a limit
    missing from props is compared with the element's current value. Raises
    on start >= end; returns paths with the two limits in a safe order."""
    start_key, end_key = u"Scale.Scale start", u"Scale.Scale end"
    new_start = props.get(start_key, cur_start)
    new_end = props.get(end_key, cur_end)
    try:
        new_start, new_end = float(new_start), float(new_end)
    except (TypeError, ValueError):
        return paths  # not a number: the write reports it
    if new_start >= new_end:
        raise ValueError("%s: '%s' (%s) must be less than '%s' (%s)." % (
            label, start_key, new_start, end_key, new_end))
    if start_key in props and end_key in props:
        paths = [p for p in paths if p not in (start_key, end_key)]
        pair = [start_key, end_key] if new_start < float(cur_end) else [end_key, start_key]
        paths = pair + paths
    # Meter and bar display round the end up to start + n * main scale on
    # every write: the main scale goes first, or a later main scale change
    # would move an end that was already written (and reported).
    main_key = u"Scale.Main scale"
    if main_key in paths:
        paths = [main_key] + [p for p in paths if p != main_key]
    return paths


def vu_scale_order(elem, props, paths, label):
    """Scale start / end (System.Single on meter, bar, slider): CODESYS opens
    a modal dialog when a write leaves start >= end, which blocks the call.
    Refuse such a pair before writing, and order the two writes so that no
    intermediate state has start >= end."""
    if VU_SCALE_START not in props and VU_SCALE_END not in props:
        return paths
    try:
        cur_start = elem.get_property(VU_SCALE_START)
        cur_end = elem.get_property(VU_SCALE_END)
    except Exception:
        return paths  # the type has no such pair; the write reports the path
    if not isinstance(cur_start, _VU_NET_FLOATS) or not isinstance(cur_end, _VU_NET_FLOATS):
        return paths
    return vu_scale_plan(float(cur_start), float(cur_end), props, paths, label)


def vu_set_props(elem, props, label, visu=None):
    """Apply {path: value}; returns [(path, old, new)]. Raises on the first
    failing path (CODESYS rejects unknown paths). VU_LAZY_MEMBERS paths are
    written through the object manager (needs visu). Order: vu_prop_order,
    then vu_scale_order."""
    changes = []
    # Values before the first write: writing the start or the main scale
    # re-rounds the end at once, and the change list must show the start state.
    # All scale values, also those not in props: CODESYS re-rounds the end.
    initial = {}
    if any(p in props for p in VU_SCALE_WATCH):
        for path in VU_SCALE_WATCH:
            try:
                initial[path] = vu_value(elem.get_property(path))
            except Exception:
                pass
    for path in vu_scale_order(elem, props, vu_prop_order(props), label):
        value = props[path]
        if path in VU_LAZY_MEMBERS:
            if visu is None or vu_lazy_node_crc(elem, path) is None:
                raise _vu_missing_prop_error(label, path)
            if value is None:
                value = VU_LAZY_MEMBERS[path][1]
            old = vu_lazy_read(elem, path)
            if old != value:
                vu_lazy_write(visu, elem, path, value)
                elem = vu_refetch(visu, elem)
                now = vu_lazy_read(elem, path)
                if now != value:
                    raise ValueError("%s: '%s' reads back %r after writing %r." % (label, path, now, value))
                changes.append((path, old, value))
            continue
        try:
            raw = elem.get_property(path)
            old = vu_value(raw)
        except Exception:
            if visu is None:
                raise _vu_missing_prop_error(label, path)
            # Retry once on a fresh wrapper: an earlier path of this call may
            # have made this one visible ('Radius setting.Radius' =
            # VISU_ST_EXPLICIT -> 'Radius setting.Value').
            elem = vu_refetch(visu, elem)
            try:
                raw = elem.get_property(path)
                old = vu_value(raw)
            except Exception:
                raise _vu_missing_prop_error(label, path)
        if value is None:
            value = u""
        font_size = raw is not None and hasattr(raw, "Expression") and hasattr(raw, "Unit")
        if font_size:
            # Write the FontSizeObject back with a new Expression; a plain
            # string would replace the object (SP20 P5).
            if not isinstance(value, basestring):
                value = unicode(value)
            value = _to_unicode(value)
        elif isinstance(old, basestring) and isinstance(value, (int, long, float)) and not isinstance(value, bool):
            value = unicode(value)  # literal in an expression property
        elif isinstance(raw, System.Single) and isinstance(value, (int, long, float)) and not isinstance(value, bool):
            # A Python number (Double) is converted through text with the IDE
            # culture: '150.5' becomes 0 on a decimal-comma system.
            value = System.Single(value)
            old_num = float(raw)
            if old_num == float(value):
                continue
        if old == value:
            continue
        try:
            if font_size:
                raw.Expression = value
                elem.set_property(path, raw)
            else:
                elem.set_property(path, value)
        except Exception as e:
            raise ValueError("%s: cannot set '%s' = %r: %s" % (label, path, value, e))
        if isinstance(value, System.Single):
            # Meter and bar display round the scale end up to start + n *
            # main scale (150.5 -> 175 with main scale 25); report what is stored.
            try:
                value = float(elem.get_property(path))
            except Exception:
                value = float(value)
        changes.append((path, initial.get(path, old), value))
    if initial:
        final = {}
        for path in initial:
            try:
                final[path] = vu_value(elem.get_property(path))
            except Exception:
                pass
        for path, old, now, warning in vu_scale_effects(props, initial, final):
            idx = [i for i, c in enumerate(changes) if c[0] == path]
            if idx:
                changes[idx[0]] = (path, changes[idx[0]][1], now, warning)
            else:
                changes.append((path, old, now, warning))
    return changes


# --- frames ------------------------------------------------------------------

def vu_ref_list(visu, names):
    L = System.Collections.Generic.List[vu_type("IScriptVisualFrameReference")]()
    for n in names:
        L.Add(visu.create_frame_reference(n))
    return L


def vu_apply_frame(project, visu, elem, frame, label):
    """frame = {references: [names], params: {param | 'VIS.param': expr}}.
    Returns list of change tuples."""
    changes = []
    refs = frame.get(u"references")
    current = vu_frame_refs(elem)
    if current is None:
        raise ValueError("%s is not a frame element; 'frame' is not allowed." % label)
    if refs is not None:
        for n in refs:
            vu_find_visu_by_name(project, n)
            if n == visu.get_name():
                raise ValueError("%s: a frame cannot reference its own visualization '%s'." % (label, n))
        cur_names = [r[0] for r in current]
        if cur_names != list(refs):
            saved = vu_frame_json(elem) or []
            elem.set_frame_references(vu_ref_list(visu, []))
            elem.set_frame_references(vu_ref_list(visu, refs))
            elem = vu_refetch(visu, elem)
            changes.append((u"frame.references", cur_names, list(refs)))
            # keep parameter values of references that stayed
            for r in saved:
                for p, v in r[u"params"].items():
                    if r[u"visualization"] in refs and v:
                        path = u"References.%s.%s" % (r[u"visualization"], p)
                        try:
                            if _to_unicode(elem.get_property(path)) != v:
                                elem.set_property(path, v)
                        except Exception:
                            pass
            current = vu_frame_refs(elem)
    params = frame.get(u"params") or {}
    if params:
        if not current:
            raise ValueError("%s: frame has no referenced visualization; set 'references' first." % label)
        avail = {}
        for name, plist in current:
            for p in plist:
                avail[u"%s.%s" % (name, p)] = True
        for key in sorted(params.keys()):
            full = key
            if u"." not in key:
                if len(current) != 1:
                    raise ValueError("%s: parameter '%s' is ambiguous with %d references; use 'VIS_Name.%s'." % (label, key, len(current), key))
                full = u"%s.%s" % (current[0][0], key)
            if full not in avail:
                raise ValueError("%s: '%s' is not a parameter of the referenced interface (available: %s). Check the interface or compile once." % (label, full, ", ".join(sorted(avail.keys())) or "none"))
            path = u"References." + full
            old = _to_unicode(elem.get_property(path))
            new = params[key] or u""
            if old != new:
                elem.set_property(path, new)
                changes.append((path, old, new))
    return changes


def vu_refresh_frames_for(project, visu_name):
    """Re-resolve every frame that references visu_name (after an interface
    change). Parameter values are kept by name; dropped ones are reported."""
    report = []
    for v in vu_all_visus(project):
        for e in vu_elements(v):
            refs = vu_frame_refs(e)
            if not refs or visu_name not in [r[0] for r in refs]:
                continue
            saved = vu_frame_json(e) or []
            names = [r[0] for r in refs]
            e.set_frame_references(vu_ref_list(v, []))
            e.set_frame_references(vu_ref_list(v, names))
            e = vu_refetch(v, e)
            new_refs = dict(vu_frame_refs(e))
            dropped = []
            for r in saved:
                for p, val in r[u"params"].items():
                    if not val:
                        continue
                    if p in new_refs.get(r[u"visualization"], []):
                        path = u"References.%s.%s" % (r[u"visualization"], p)
                        if _to_unicode(e.get_property(path)) != val:
                            e.set_property(path, val)
                    else:
                        dropped.append(u"%s.%s := %s" % (r[u"visualization"], p, val))
            report.append({u"visualization": vu_object_path(v), u"element": vu_uid(e),
                           u"name": vu_value(e.get_property("Element name")), u"droppedParams": dropped})
    return report


# --- input actions -----------------------------------------------------------

def vu_add_action(project, visu, elem, spec, label):
    f = visu.input_action_factory
    event = spec.get(u"event") or u"OnMouseClick"
    ev = vu_enum("InputActionEventType", event)
    kind = spec.get(u"type")
    if kind == u"ChangeShownVisualization":
        target = spec.get(u"visualization")
        expr = spec.get(u"visualizationExpression")
        if bool(target) == bool(expr):
            raise ValueError("%s: ChangeShownVisualization needs exactly one of 'visualization' or 'visualizationExpression'." % label)
        if expr:
            # target resolved at runtime from a STRING expression (e.g. a frame parameter)
            a = f.create_change_shown_visualization(vu_enum("ChangeShownVisualizationType", "AssignmentExpression"), expr)
        else:
            vu_find_visu_by_name(project, target)
            a = f.create_change_shown_visualization(vu_enum("ChangeShownVisualizationType", "Assignment"), target)
    elif kind == u"WriteVariable":
        a = f.create_write_variable(
            spec.get(u"variable") or u"",
            spec.get(u"inputType") or u"Default",
            u"" if spec.get(u"min") is None else unicode(spec.get(u"min")),
            u"" if spec.get(u"max") is None else unicode(spec.get(u"max")),
            spec.get(u"dialogTitle") or u"",
            bool(spec.get(u"password")),
            bool(spec.get(u"useTextOutputVariable", True)))
    elif kind == u"ExecuteST":
        code = spec.get(u"code")
        if not code:
            raise ValueError("%s: ExecuteST needs 'code'." % label)
        a = f.create_execute_st_code(code)
    else:
        raise ValueError("%s: unknown action type '%s' (ChangeShownVisualization, WriteVariable, ExecuteST)." % (label, kind))
    elem.add_input_action(a, ev)
    vu_commit_actions(elem)
    return (u"action.%s" % event, None, u"%s" % a)


def vu_commit_actions(elem):
    """Write a property back with its own value. An action change alone (add
    or remove) does not refresh the generated input code of the
    visualization: an added action stays dead and a removed one keeps running
    at runtime (even after a reopen and a full download) until the next
    modification. Point based elements have no Position.X; Center.X exists on
    all types."""
    for path in ("Position.X", "Center.X"):
        try:
            v = elem.get_property(path)
        except Exception:
            continue
        elem.set_property(path, v)
        return
    raise RuntimeError("no property to commit the action change with (Position.X / Center.X)")


# Action types addActions can create again (input_action_factory); a removed
# action of another type comes back only from the backup.
VU_CREATABLE_ACTIONS = (u"ChangeVisuInputAction", u"InputBoxInputAction", u"STSnippetInputAction")


def vu_remove_plan(events, removes, label):
    """Check removeActions against the current events of one element.
    events: vu_input_events(elem) ([{event, actions: [{index, type, text}]}]);
    removes: [{event, index, type}], indexes of the state before the call.
    Returns ({event: sorted indexes}, [(event, index, type, text)]). Raises
    ValueError listing every problem. Plain Python (unit-tested)."""
    by_event = {}
    for ev in events:
        by_event[ev[u"event"]] = ev[u"actions"]
    problems = []
    plan = {}
    removed = []
    seen = set()
    for k, r in enumerate(removes):
        event = r.get(u"event") or u"OnMouseClick"
        index = r.get(u"index")
        want = r.get(u"type")
        where = u"%s: removeActions[%d] (%s[%s])" % (label, k, event, index)
        if (event, index) in seen:
            problems.append(u"%s: listed twice." % where)
            continue
        seen.add((event, index))
        acts = by_event.get(event)
        if not acts:
            problems.append(u"%s: the element has no %s actions." % (where, event))
            continue
        if not isinstance(index, int) or isinstance(index, bool) or index < 0 or index >= len(acts):
            problems.append(u"%s: index out of range (%s has %d action(s): 0..%d)." % (where, event, len(acts), len(acts) - 1))
            continue
        found = acts[index]
        if found[u"type"] != want:
            problems.append(u"%s: type '%s' does not match the action found there: '%s' (%s)." % (where, want, found[u"type"], found[u"text"]))
            continue
        plan.setdefault(event, []).append(index)
        removed.append((event, index, found[u"type"], found[u"text"]))
    if problems:
        raise ValueError(u"\n".join(problems))
    for event in plan:
        plan[event].sort()
    removed.sort(key=lambda x: (x[0], x[1]))
    return plan, removed


def vu_expected_events(events, plan):
    """Events after removing plan from events (no empty event left):
    [(event, [(type, text), ...])]. Plain Python (unit-tested)."""
    out = []
    for ev in events:
        drop = plan.get(ev[u"event"], [])
        keep = [(a[u"type"], a[u"text"]) for a in ev[u"actions"] if a[u"index"] not in drop]
        if keep:
            out.append((ev[u"event"], keep))
    return out


def vu_remove_changes(removed):
    """Change list entries of the removed actions (field action.<event>[i],
    old = type: text, removed flag), with a warning for a type addActions
    cannot create."""
    out = []
    for event, index, typ, text in removed:
        warning = None
        if typ not in VU_CREATABLE_ACTIONS:
            warning = u"type %s cannot be created by addActions; only the backup brings it back" % typ
        out.append((u"action.%s[%d]" % (event, index), u"%s: %s" % (typ, text), None, warning, True))
    return out


def vu_remove_actions(visu, elem, plan, label):
    """Remove the planned actions (vu_remove_plan) through the object manager
    (the scripting element has no remove method), commit, and compare the
    events read back with the expectation. Returns the fresh element."""
    before = vu_input_events(elem)
    expected = vu_expected_events(before, plan)
    uid = elem.ReadOnlyElement.Identification
    om = vu_object_manager()
    handle, guid = _vu_handle_guid(visu)
    mo = om.GetObjectToModify(handle, guid)
    done = False
    try:
        for el in mo.Object.VisualElemList:
            if el.Identification != uid:
                continue
            for ev in el.InputEvents:
                drop = plan.get(_to_unicode(ev.EventName))
                if not drop:
                    continue
                keep = [a for i, a in enumerate(ev.Actions) if i not in drop]
                arr = System.Array.CreateInstance(ev.Actions.GetType().GetElementType(), len(keep))
                for i, a in enumerate(keep):
                    arr.SetValue(a, i)
                # el.SetInputActions is an explicit interface member, not
                # reachable from IronPython; InputConfiguration has it.
                el.InputConfiguration.SetInputActions(ev, arr)
            done = True
            break
    finally:
        om.SetObject(mo, done, None)
    if not done:
        raise RuntimeError("%s: element not found in the modifiable visualization" % label)
    elem = vu_refetch(visu, elem)
    vu_commit_actions(elem)
    got = [(ev[u"event"], [(a[u"type"], a[u"text"]) for a in ev[u"actions"]]) for ev in vu_input_events(elem)]
    if got != expected:
        raise RuntimeError("%s: actions read back differ from the plan after the removal: %r" % (label, got))
    return elem


# --- templates (element types without a VisualElementType value) ------------

def vu_template_copy(project, visu, type_name, template_file, template_name=None):
    """Copy a template element into visu: the one with element name
    template_name, or without it the first one with TypeName type_name.

    Named templates (TPL_...) hold toolbox defaults only and are copied as they
    are: their literals (scale limits, formats) sit in expression properties
    and must survive. The others are sanitized.

    The bundled template export is imported under a temporary name and GUID,
    the element is copied with add_element_copy and the temporary
    visualization is removed again.
    """
    import re, os
    if not os.path.exists(template_file):
        raise RuntimeError("Template file missing: %s" % template_file)
    txt = System.IO.File.ReadAllText(template_file, System.Text.Encoding.UTF8)
    m = re.search(r'<Single Name="Guid" Type="System.Guid">([0-9a-fA-F-]{36})</Single>', txt)
    if not m:
        raise RuntimeError("Template file has no object GUID.")
    tmp_name = u"__mcp_tpl_%s" % System.Guid.NewGuid().ToString("N")[:8]
    txt = txt.replace(m.group(1), System.Guid.NewGuid().ToString())
    txt = re.sub(r'(<Single Name="Name" Type="string">)VIS_Templates(</Single>)', r'\g<1>' + tmp_name + r'\g<2>', txt, 1)
    tmp_path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), tmp_name + ".export")
    System.IO.File.WriteAllText(tmp_path, txt, System.Text.UTF8Encoding(False))
    app = None
    p = visu
    while p is not None:
        if getattr(p, "is_application", False):
            app = p
            break
        p = p.parent
    if app is None:
        raise RuntimeError("Visualization '%s' is not below an application." % visu.get_name())
    try:
        app.import_native(tmp_path)
        tpl = [c for c in app.get_children(False) if c.get_name() == tmp_name]
        if not tpl:
            raise RuntimeError("Template import failed.")
        tpl = tpl[0]
        try:
            src = [e for e in vu_elements(tpl) if e.ReadOnlyElement.TypeName == type_name
                   and (not template_name or _to_unicode(e.get_property("Element name")) == template_name)]
            if not src:
                raise ValueError("Template element '%s' is not in the template file." % (template_name or type_name))
            copy = visu.visual_element_list.add_element_copy(src[0])
        finally:
            tpl.remove()
    finally:
        try:
            System.IO.File.Delete(tmp_path)
        except Exception:
            pass
    if not template_name:
        vu_sanitize_template_copy(copy)
    return copy


# Variable references of template elements that are not expression nodes.
VU_TEMPLATE_CLEAR = (u"Data array",)


def vu_sanitize_template_copy(copy):
    """Template values must not leak into copies: clear expression-valued
    properties and the variable references in VU_TEMPLATE_CLEAR."""
    for path, is_expr in vu_property_nodes(copy):
        if not is_expr and path not in VU_TEMPLATE_CLEAR:
            continue
        try:
            v = copy.get_property(path)
        except Exception:
            continue
        if isinstance(v, basestring) and v:
            copy.set_property(path, u"")


# --- interface (native export/import) ----------------------------------------

_VU_BLOB_RE = r'(<Single Name="TextBlobForSerialisation" Type="string">)(.*?)(</Single>)'


def _vu_xml_unescape(s):
    return s.replace(u"&lt;", u"<").replace(u"&gt;", u">").replace(u"&quot;", u'"').replace(u"&apos;", u"'").replace(u"&amp;", u"&")


def _vu_xml_escape(s):
    return s.replace(u"&", u"&amp;").replace(u"<", u"&lt;").replace(u">", u"&gt;")


def vu_export_text(visu):
    tmp = System.IO.Path.Combine(System.IO.Path.GetTempPath(), u"__mcp_visu_%s.export" % System.Guid.NewGuid().ToString("N"))
    try:
        visu.export_native(tmp, True)
        return System.IO.File.ReadAllText(tmp, System.Text.Encoding.UTF8)
    finally:
        try:
            System.IO.File.Delete(tmp)
        except Exception:
            pass


def vu_read_interface(visu, text=None):
    import re
    if text is None:
        text = vu_export_text(visu)
    hits = re.findall(_VU_BLOB_RE, text, re.S)
    if len(hits) != 1:
        raise RuntimeError("Interface declaration not found unambiguously in the export (%d hit(s))." % len(hits))
    return _vu_xml_unescape(_to_unicode(hits[0][1]))


def vu_normalize_decl(decl):
    d = _to_unicode(decl).replace(u"\r\n", u"\n").replace(u"\n", u"\r\n")
    if not d.endswith(u"\r\n"):
        d += u"\r\n"
    return d


def vu_write_interface(project, visu, decl):
    """Replace the interface declaration via native export/import (GUID and
    elements are kept). Returns the new visualization object."""
    import re
    text = vu_export_text(visu)
    m = list(re.finditer(_VU_BLOB_RE, text, re.S))
    if len(m) != 1:
        raise RuntimeError("Interface declaration not found unambiguously in the export.")
    m = m[0]
    new_text = text[:m.start(2)] + _vu_xml_escape(vu_normalize_decl(decl)) + text[m.end(2):]
    tmp = System.IO.Path.Combine(System.IO.Path.GetTempPath(), u"__mcp_visu_%s.export" % System.Guid.NewGuid().ToString("N"))
    System.IO.File.WriteAllText(tmp, new_text, System.Text.UTF8Encoding(False))
    guid = visu.guid
    parent = visu.parent
    errors = []

    import scriptengine as _se

    class Handler(_se.NativeImportHandler):
        def conflict(self, name, existingObject, newguid):
            return _se.NativeImportResolve.replace

        def progress(self, name, pastedObject, exception):
            if exception:
                errors.append(_to_unicode(exception))

        def skipped(self, name):
            errors.append(u"skipped %s" % (name,))

    try:
        res = parent.import_native(tmp, None, Handler())
    finally:
        try:
            System.IO.File.Delete(tmp)
        except Exception:
            pass
    if errors:
        raise RuntimeError("Interface import reported: %s" % "; ".join(errors))
    new = [c for c in parent.get_children(False) if c.guid == guid]
    if not new:
        raise RuntimeError("Visualization lost after interface import (result %s); restore the backup." % res)
    return new[0]


# --- backup / restore --------------------------------------------------------

def vu_restore(project, visu_guid, parent, backup_path):
    """Put the visualization back from its native backup (replace import)."""
    import scriptengine as _se
    errors = []

    class Handler(_se.NativeImportHandler):
        def conflict(self, name, existingObject, newguid):
            return _se.NativeImportResolve.replace

        def progress(self, name, pastedObject, exception):
            if exception:
                errors.append(_to_unicode(exception))

        def skipped(self, name):
            errors.append(u"skipped %s" % (name,))

    parent.import_native(backup_path, None, Handler())
    if errors:
        raise RuntimeError("restore reported: %s" % "; ".join(errors))
    if not [c for c in parent.get_children(False) if c.guid == visu_guid]:
        raise RuntimeError("visualization missing after restore")


def vu_guarded(project, visu, backup_path, fn):
    """Run fn(); on failure restore the visualization from backup_path and
    re-raise with a note whether the rollback worked."""
    guid = visu.guid
    parent = visu.parent
    try:
        return fn()
    except Exception as e:
        try:
            vu_restore(project, guid, parent, backup_path)
            note = "all changes of this call were rolled back from the backup"
        except Exception as re_err:
            note = "ROLLBACK FAILED (%s); restore manually from %s" % (re_err, backup_path)
        raise RuntimeError("%s (%s)" % (e, note))


def vu_backup(project, visu):
    """Native export of the visualization next to the project file."""
    import os
    proj = _to_unicode(project.path)
    d = os.path.join(os.path.dirname(proj), os.path.splitext(os.path.basename(proj))[0] + u".visu-backup")
    if not os.path.isdir(d):
        os.makedirs(d)
    stamp = System.DateTime.Now.ToString("yyyyMMdd-HHmmss-fff")
    path = os.path.join(d, u"%s-%s.export" % (visu.get_name(), stamp))
    visu.export_native(path, True)
    return path


# --- interface detection -----------------------------------------------------

import re as _vu_re
_VU_RE_BLOCK_COMMENT = _vu_re.compile(r"\(\*.*?\*\)", _vu_re.S)
_VU_RE_LINE_COMMENT = _vu_re.compile(r"//[^\r\n]*")
_VU_RE_PRAGMA = _vu_re.compile(r"\{[^}]*\}")
_VU_RE_SECTION_KW = _vu_re.compile(r"\b(?:END_VAR|VAR\w*)\b", _vu_re.I)


def vu_has_interface(decl):
    """True if an interface declaration declares at least one variable.
    Comments and pragmas may contain ':' -> strip them first; then drop the
    VAR_* / END_VAR keywords so single-line declarations
    ("VAR_IN_OUT x : INT; END_VAR") are recognised as well."""
    s = _VU_RE_BLOCK_COMMENT.sub(" ", decl or u"")
    s = _VU_RE_LINE_COMMENT.sub(" ", s)
    s = _VU_RE_PRAGMA.sub(" ", s)
    s = _VU_RE_SECTION_KW.sub(" ", s)
    return ":" in s


# --- start visualization (WebVisu / TargetVisu) ------------------------------
#
# The Visualization Manager children WebVisu and TargetVisu hold the start
# visualization in ViewSettings.StartVisu (a visualization name). There is no
# scripting API for it; it is written through the CODESYS object manager:
# GetObjectToModify(handle, guid) -> Object.ViewSettings.StartVisu -> SetObject
# (found by reflection, SP20 P5). A native replace import works for WebVisu
# but is skipped for TargetVisu. CODESYS sets StartVisu to the first
# visualization created in an application (the one that creates the
# Visualization Manager), even if it has an interface - a start
# visualization with an interface is a compile error ("... is not
# instantiated"), an empty one only warning C373.

VU_CLIENT_TYPES = {
    u"0fdbf158-1ae0-47d9-9269-cd84be308e9d": u"WebVisu",
    u"bc63f5fa-d286-4786-994e-7b27e4f97bd5": u"TargetVisu",
}


def vu_application_of(obj):
    cur = obj
    while cur is not None:
        if getattr(cur, "is_application", False):
            return cur
        try:
            cur = cur.parent
        except Exception:
            return None
    return None


def vu_clients(app):
    """{'WebVisu': obj, 'TargetVisu': obj} below the application's
    Visualization Manager (missing keys = not present)."""
    out = {}
    if app is None:
        return out
    for vm in app.get_children(False):
        if vu_type_of(vm) != VU_VM_TYPE:
            continue
        for c in vm.get_children(False):
            kind = VU_CLIENT_TYPES.get(vu_type_of(c))
            if kind:
                out[kind] = c
    return out


def vu_object_manager():
    if "om" not in _vu_cache:
        from System.Reflection import BindingFlags
        t = _vu_assembly("VisualObject.plugin").GetType("_3S.CoDeSys.VisualObject.APEnvironment")
        if t is None:
            raise RuntimeError("CODESYS object manager not reachable (VisualObject.plugin APEnvironment missing).")
        flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
        _vu_cache["om"] = t.GetProperty("ObjectMgr", flags).GetValue(None, None)
    return _vu_cache["om"]


def _vu_handle_guid(obj):
    import clr
    from System.Reflection import BindingFlags
    flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
    base = clr.GetClrType(type(obj)).GetField("BASE_OBJECT", flags).GetValue(obj)
    return base.handle, base.guid


def vu_get_start(client):
    handle, guid = _vu_handle_guid(client)
    return _to_unicode(vu_object_manager().GetObjectToRead(handle, guid).Object.ViewSettings.StartVisu or u"")


def vu_set_start(client, name):
    om = vu_object_manager()
    handle, guid = _vu_handle_guid(client)
    mo = om.GetObjectToModify(handle, guid)
    try:
        mo.Object.ViewSettings.StartVisu = name
    except Exception:
        om.SetObject(mo, False, None)
        raise
    om.SetObject(mo, True, None)
    return vu_get_start(client)


def vu_start_map(app):
    """{'WebVisu': name, 'TargetVisu': name} for the application."""
    return dict([(k, vu_get_start(c)) for k, c in vu_clients(app).items()])
