# Probes E1-E3 and A1 / A2 (read part) of dev/SPEC_VISU_ELEMENTS.md.
#
# Run INSIDE CODESYS (Tools > Scripting > Execute Script File) on the TEST
# project that holds VIS_Templates with the TPL_ elements. Works on a temporary
# visualization, removes it and does not save the project.
#
# Output: %TEMP%\visu-probe-elements.json (path is printed at the end).

import json, os, traceback
import System
import scriptengine as se

REPO = r"C:\Tools\Codesys-MCP"
if "__file__" in globals():
    REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
for helper in ("_text_utils", "find_object_by_path", "_visu_utils"):
    source = System.IO.File.ReadAllText(os.path.join(REPO, "src", "scripts", helper + ".py"))
    exec(compile(source.replace("\r\n", "\n"), helper, "exec"), globals())

TEMP_VISU = "VIS__Probe"
# Last path segment of the scale / range properties written by probe E2
# (a substring match on "scale" also hit colors, flags and formats).
LIMIT_WORDS = (u"scale start", u"scale end", u"main scale", u"subscale", u"minimum", u"maximum", u"interval", u"limit")
report = {"elements": {}, "actions": {}, "errors": []}


def text(v):
    return None if v is None else u"%s: %s" % (type(v).__name__, _to_unicode(v))


def attempt(where, fn):
    try:
        return fn()
    except Exception as e:
        report["errors"].append(u"%s: %s" % (where, e))
        return u"FAILED: %s" % e


def write_read(elem, path, value):
    elem.set_property(path, value)
    return text(elem.get_property(path))


def probe_element(tmp, e):
    ro = e.ReadOnlyElement
    out = {"typeName": _to_unicode(ro.TypeName), "elementName": _to_unicode(ro.ElementName),
           "members": [], "paths": [], "unreadable": [], "expressions": {}, "writes": {}}
    for m in ro.MemberList:
        out["members"].append(u", ".join([u"%s=%s" % (p.Name, attempt(p.Name, lambda: p.GetValue(m, None)))
                                          for p in m.GetType().GetProperties() if p.GetIndexParameters().Length == 0]))
    c = tmp.visual_element_list.add_element_copy(e)
    for path, is_expr in vu_property_nodes(c):
        out["paths"].append(u"%s%s" % (path, u" [expr]" if is_expr else u""))
        try:
            value = c.get_property(path)
        except Exception:
            out["unreadable"].append(path)
            continue
        if is_expr:
            out["expressions"][path] = text(value)
        if any(path.lower().split(u".")[-1].startswith(w) for w in LIMIT_WORDS):
            res = {"initial": text(value), "acceptsExpression": is_expr}
            # Write the initial value back: an arbitrary constant can make
            # start >= end, which opens a modal dialog in the IDE. A variable
            # is written only where the node accepts an expression.
            try:
                num = float(_to_unicode(value))
            except Exception:
                res["skipped"] = u"initial value is not a number"
                out["writes"][path] = res
                continue
            # A text literal only goes to expression nodes: on a numeric node
            # "100.0" is parsed with the IDE culture (decimal comma on a
            # Hungarian system), becomes 0 and opens the start >= end dialog.
            tries = [("same", value)]
            if is_expr:
                tries += [("literal", _to_unicode(value)), ("variable", u"PLC_PRG.iProbe")]
            for key, new in tries:
                try:
                    res[key] = write_read(c, path, new)
                except Exception as ex:
                    res[key] = u"FAILED: %s" % ex
            out["writes"][path] = res
    return out


def describe(t):
    from System.Reflection import BindingFlags
    flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
    return {
        "type": _to_unicode(t.FullName),
        "interfaces": sorted([_to_unicode(i.FullName) for i in t.GetInterfaces()]),
        "properties": sorted([u"%s %s%s" % (p.PropertyType, p.Name, u" {set}" if p.CanWrite else u"") for p in t.GetProperties(flags)]),
        "methods": sorted(set([_to_unicode(m) for m in t.GetMethods(flags)])),
    }


def probe_actions(project, tmp):
    out = {}
    # A1: scripting plugin types that deal with elements or input actions
    for t in _vu_assembly("ScriptDriverVisualization.plugin").GetTypes():
        if u"InputAction" in t.Name or t.Name.endswith(u"VisualElement"):
            out["plugin:" + t.Name] = attempt("describe " + t.Name, lambda: describe(t))
    # A2, read part: the stored collections behind a button with two actions
    b = tmp.visual_element_list.add_element(vu_enum("VisualElementType", "Button"))
    for code in (u"PLC_PRG.iProbe := 1;", u"PLC_PRG.iProbe := 2;"):
        vu_add_action(project, tmp, b, {u"type": u"ExecuteST", u"code": code}, u"probe")
    out["listed"] = vu_input_events(vu_refetch(tmp, b))
    om = vu_object_manager()
    handle, guid = _vu_handle_guid(tmp)
    for el in om.GetObjectToRead(handle, guid).Object.VisualElemList:
        if el.Identification != b.ReadOnlyElement.Identification:
            continue
        out["element"] = describe(el.GetType())
        for p in el.GetType().GetProperties():
            if u"Input" not in p.Name and u"Action" not in p.Name:
                continue
            v = attempt("read " + p.Name, lambda: p.GetValue(el, None))
            if v is None or isinstance(v, basestring):
                out["value:" + p.Name] = v
                continue
            out["value:" + p.Name] = attempt("describe " + p.Name, lambda: describe(v.GetType()))
            try:
                for i, item in enumerate(v):
                    out["item:%s[%d]" % (p.Name, i)] = describe(item.GetType())
            except Exception:
                pass
    return out


project = se.projects.primary
templates = vu_find_visu_by_name(project, u"VIS_Templates")
app = [o for o in project.get_children(True) if getattr(o, "is_application", False)][0]
app.create_visualobject(TEMP_VISU)
tmp = [c for c in app.get_children(False) if c.get_name() == TEMP_VISU][0]
try:
    for e in vu_elements(templates):
        name = _to_unicode(e.get_property("Element name"))
        if name.startswith(u"TPL_"):
            report["elements"][name] = attempt(name, lambda: probe_element(tmp, e))
    report["actions"] = attempt("actions", lambda: probe_actions(project, tmp))
except Exception:
    report["errors"].append(_to_unicode(traceback.format_exc()))
finally:
    tmp.remove()

target = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "visu-probe-elements.json")
System.IO.File.WriteAllText(target, _to_unicode(json.dumps(report, ensure_ascii=False, indent=1, sort_keys=True)),
                            System.Text.UTF8Encoding(False))
print("wrote %s: %d element(s), %d error(s)" % (target, len(report["elements"]), len(report["errors"])))
