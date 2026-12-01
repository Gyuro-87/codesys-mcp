# Generates src/visu-catalog.json: the element types the visu tools support
# and the property paths each type accepts (as used by get_property /
# set_property of the CODESYS visualization scripting API).
#
# Run INSIDE CODESYS (Tools > Scripting > Execute Script File, or through the
# watcher) with a throwaway project open that contains a visualization named
# VIS_Templates holding the template elements (text field, check box, ...).
# The script creates a temporary visualization, adds one element of every
# built-in type, walks the property tree, verifies each path with
# get_property and deletes the temporary visualization again.
#
# Output path: set OUT_PATH below.

import json, System
import scriptengine as se

OUT_PATH = r"C:\Tools\Codesys-MCP\src\visu-catalog.json"
TEMPLATE_VISU = "VIS_Templates"
TEMP_VISU = "VIS__CatalogGen"

# Input configuration is not part of the description tree; these paths are
# probed explicitly.
INPUT_PATHS = [
    "Input configuration.Tap.Variable",
    "Input configuration.Tap.Tap FALSE",
    "Input configuration.Toggle.Variable",
]

TEMPLATE_NAMES = {
    "VisuFbElemTextfield": "TextField",
    "VisuFbCheckbox": "CheckBox",
    "VisuFbComboBoxArray": "ComboBox",
    "VisuFbComboBoxInteger": "ComboBoxInteger",
    "VisuFbWebBrowser": "WebBrowser",
}

# Same as VU_TYPE_EXTRA_PATHS in src/scripts/_visu_utils.py: expression
# properties the tree walk cannot name (no display text on the group node).
TYPE_EXTRA_PATHS = {
    "VisuFbWebBrowser": [
        "Control variables.URL",
        "Control variables.Show",
        "Control variables.Back",
        "Control variables.Forward",
    ],
}


def extra_paths(elem):
    return INPUT_PATHS + TYPE_EXTRA_PATHS.get(unicode(elem.ReadOnlyElement.TypeName), [])

pr = se.projects.primary
app = [o for o in pr.get_children(True) if getattr(o, "is_application", False)][0]
sasm = [a for a in System.AppDomain.CurrentDomain.GetAssemblies() if a.GetName().Name == "ScriptDriverVisualization.plugin"][0]
VET = sasm.GetType("_3S.CoDeSys.ScriptDriverVisualization.VisualObject.VisualElementType")
easm = [a for a in System.AppDomain.CurrentDomain.GetAssemblies() if a.GetName().Name == "VisualElem.plugin"][0]
LP = easm.GetType("_3S.CoDeSys.VisualElem.LocalizedProperties").GetProperty("Singleton").GetValue(None, None)


NET_INTS = (System.Byte, System.SByte, System.Int16, System.UInt16, System.Int32,
            System.UInt32, System.Int64, System.UInt64)


def kind_of(node, value):
    try:
        ev = node.EnumValues
        if ev is not None and len(ev) > 0:
            return "enum", [unicode(x) for x in ev]
    except Exception:
        pass
    if isinstance(value, (bool, System.Boolean)):
        return "bool", None
    if isinstance(value, (int, long) + NET_INTS):
        return "int", None
    if isinstance(value, basestring):
        return "string", None
    if value is None:
        return "expression", None
    return "complex", None


def plain(value):
    if value is None or isinstance(value, (bool, System.Boolean)):
        return value
    if isinstance(value, (int, long) + NET_INTS):
        return int(value)
    if isinstance(value, basestring):
        return unicode(value)
    return unicode(value)


def collect(elem):
    props = []
    seen = set()

    def walk(n, parts):
        try:
            nm = LP.GetName(n)
        except Exception:
            nm = None
        vis = bool(nm) and bool(n.DisplayTextId)
        p2 = parts + [nm] if vis else parts
        cc = n.ChildCount
        if cc == 0 and vis:
            path = u".".join(p2)
            # 'Type of element' always reads back empty; the shape is fixed at creation.
            if path not in seen and path != u"Type of element":
                try:
                    v = elem.get_property(path)
                    k, ev = kind_of(n, v)
                    expr = bool(getattr(n, "AcceptsExpression", False))
                    if expr and k in ("expression", "string"):
                        k = "expression"
                    entry = {"path": path, "kind": k, "expression": expr}
                    if k != "expression" and k != "complex":
                        entry["default"] = plain(v)
                    if ev:
                        entry["enumValues"] = ev
                    props.append(entry)
                    seen.add(path)
                except Exception:
                    pass
        for k in range(cc):
            walk(n[k], p2)

    nodes = elem.ReadOnlyElement.DescriptionTree.TypeNodes
    for k in range(len(nodes)):
        walk(nodes[k], [])
    for path in extra_paths(elem):
        try:
            v = elem.get_property(path)
        except Exception:
            continue
        if path in seen:
            continue
        k = "bool" if isinstance(v, bool) else "expression"
        entry = {"path": path, "kind": k, "expression": k == "expression"}
        if k == "bool":
            entry["default"] = v
        props.append(entry)
        seen.add(path)
    return props


# Same as vu_sanitize_template_copy in src/scripts/_visu_utils.py.
TEMPLATE_CLEAR = (u"Data array",)


def sanitize(elem):
    lp = LP

    def walk(n, parts):
        try:
            nm = lp.GetName(n)
        except Exception:
            nm = None
        vis = bool(nm) and bool(n.DisplayTextId)
        p2 = parts + [nm] if vis else parts
        if n.ChildCount == 0 and vis:
            path = u".".join(p2)
            if bool(getattr(n, "AcceptsExpression", False)) or path in TEMPLATE_CLEAR:
                try:
                    v = elem.get_property(path)
                    if isinstance(v, basestring) and v:
                        elem.set_property(path, u"")
                except Exception:
                    pass
        for k in range(n.ChildCount):
            walk(n[k], p2)

    nodes = elem.ReadOnlyElement.DescriptionTree.TypeNodes
    for k in range(len(nodes)):
        walk(nodes[k], [])
    for path in extra_paths(elem):
        try:
            v = elem.get_property(path)
            if isinstance(v, basestring) and v:
                elem.set_property(path, u"")
        except Exception:
            pass


types = []
tmp = app.create_visualobject(TEMP_VISU)
try:
    names = System.Enum.GetNames(VET)
    for n in names:
        e = tmp.visual_element_list.add_element(System.Enum.Parse(VET, n))
        types.append({
            "type": n,
            "typeName": e.ReadOnlyElement.TypeName,
            "elementName": e.ReadOnlyElement.ElementName,
            "source": "builtin",
            "properties": collect(e),
        })
    tpl = [c for c in app.get_children(False) if c.get_name() == TEMPLATE_VISU]
    if tpl:
        for e in tpl[0].visual_element_list:
            tn = e.ReadOnlyElement.TypeName
            name = TEMPLATE_NAMES.get(tn, tn.replace("VisuFbElem", "").replace("VisuFb", ""))
            if any(t["type"] == name for t in types):
                continue
            c = tmp.visual_element_list.add_element_copy(e)
            sanitize(c)
            types.append({
                "type": name,
                "typeName": tn,
                "elementName": c.ReadOnlyElement.ElementName,
                "source": "template",
                "properties": collect(c),
            })
finally:
    tmp.remove()

out = {
    "generatedWith": "CODESYS %s" % se.system.version if hasattr(se.system, "version") else "CODESYS",
    "types": types,
}
text = json.dumps(out, ensure_ascii=False, indent=1, sort_keys=True)
System.IO.File.WriteAllText(OUT_PATH, text, System.Text.UTF8Encoding(False))
print("wrote %s: %d types" % (OUT_PATH, len(types)))
