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
# FULL = False (default): only the named templates (element name TPL_<Type>)
# are written; every other entry of the existing catalog stays as it is,
# including the paths added by hand (CLAUDE.md pitfall 25). The template
# export is refreshed from VIS_Templates in the same run. If the project has no
# VIS_Templates yet, the bundled one is imported and the script stops.
# FULL = True: all types are walked again; hand-added paths are lost.
#
# Output: the repository this file is in, or REPO below. The project is not saved.

import json, os, re, System
import scriptengine as se

FULL = False
REPO = r"C:\Tools\Codesys-MCP"
if "__file__" in globals():
    REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_PATH = os.path.join(REPO, "src", "visu-catalog.json")
TEMPLATE_FILE = os.path.join(REPO, "src", "scripts", "assets", "visu_templates.export")
NAMED_PREFIX = u"TPL_"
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
    # The tree walk yields 'Value range.Integral value' (fails get_property,
    # so it is dropped) and 'Variable' (the main variable) for these.
    "VisuFbElemSpinControl": [
        "Value range.Minimum value",
        "Value range.Maximum value",
        "Interval",
    ],
    "VisuFbElemSlider": ["Page size"],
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
# Same as _VU_NET_FLOATS in src/scripts/_visu_utils.py (scale limits are System.Single).
NET_FLOATS = (float, System.Single, System.Double)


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
    if isinstance(value, NET_FLOATS):
        return "number", None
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
    if isinstance(value, NET_FLOATS):
        return float(value)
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
                    if k not in ("expression", "complex") or (k == "expression" and v):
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
        if k == "bool" or (k == "expression" and v):
            entry["default"] = plain(v)  # e.g. spin box Interval = '1'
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


# A variable reference (GVL.x, PLC_PRG.a[1]) in a named template would leak into
# every copy.
VARIABLE = re.compile(r"^\s*[A-Za-z_]\w*(\[[^\]]*\])?(\.[A-Za-z_]\w*(\[[^\]]*\])?)+\s*$")


def element_name(elem):
    return unicode(elem.get_property("Element name"))


def template_visu():
    hits = [c for c in app.get_children(False) if c.get_name() == TEMPLATE_VISU]
    return hits[0] if hits else None


def generate_named(tmp, tpl):
    out = []
    for e in tpl.visual_element_list:
        name = element_name(e)
        if not name.startswith(NAMED_PREFIX):
            continue
        c = tmp.visual_element_list.add_element_copy(e)
        props = collect(c)
        leaks = [p["path"] for p in props if p["expression"] and VARIABLE.match(unicode(p.get("default") or u""))]
        if leaks:
            raise RuntimeError("%s refers to a variable in: %s. Clear it in the IDE." % (name, ", ".join(leaks)))
        out.append({
            "type": name[len(NAMED_PREFIX):],
            "typeName": e.ReadOnlyElement.TypeName,
            "elementName": e.ReadOnlyElement.ElementName,
            "source": "template",
            "templateName": name,
            "properties": props,
        })
    return out


def write_catalog(data):
    text = json.dumps(data, ensure_ascii=False, indent=1, sort_keys=True)
    System.IO.File.WriteAllText(OUT_PATH, text, System.Text.UTF8Encoding(False))
    print("wrote %s: %d types" % (OUT_PATH, len(data["types"])))


def update_named():
    tpl = template_visu()
    if tpl is None:
        app.import_native(TEMPLATE_FILE)
        if template_visu() is None:
            raise RuntimeError("Import of %s failed." % TEMPLATE_FILE)
        print("%s imported. Add the TPL_ elements to it, then run this script again." % TEMPLATE_VISU)
        return
    data = json.loads(System.IO.File.ReadAllText(OUT_PATH, System.Text.Encoding.UTF8))
    present = set([unicode(e.ReadOnlyElement.TypeName) for e in tpl.visual_element_list])
    lost = [t["type"] for t in data["types"] if t["source"] == "template" and not t.get("templateName")
            and t["typeName"] not in present]
    if lost:
        raise RuntimeError("%s has no element for: %s. Import the bundled template first." % (TEMPLATE_VISU, ", ".join(lost)))
    tmp = app.create_visualobject(TEMP_VISU)
    try:
        named = generate_named(tmp, tpl)
    finally:
        tmp.remove()
    if not named:
        raise RuntimeError("%s has no element named %s..." % (TEMPLATE_VISU, NAMED_PREFIX))
    dropped = [t["type"] for t in data["types"] if t.get("templateName")
               and t["templateName"] not in [n["templateName"] for n in named]]
    if dropped:
        raise RuntimeError("%s lacks the known templates: %s." % (TEMPLATE_VISU, ", ".join(dropped)))
    # New file name: an existing target would open a modal question (pitfall 27).
    export = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "visu_templates_%s.export" % System.Guid.NewGuid().ToString("N"))
    tpl.export_native(export, True)
    System.IO.File.Copy(export, TEMPLATE_FILE, True)
    System.IO.File.Delete(export)
    data["types"] = [t for t in data["types"] if not t.get("templateName")] + named
    write_catalog(data)
    for t in named:
        print("  %s: %s / %s, %d properties" % (t["type"], t["typeName"], t["elementName"], len(t["properties"])))


def generate_all():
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
                if element_name(e).startswith(NAMED_PREFIX):
                    continue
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
            types.extend(generate_named(tmp, tpl[0]))
    finally:
        tmp.remove()
    write_catalog({
        "generatedWith": "CODESYS %s" % se.system.version if hasattr(se.system, "version") else "CODESYS",
        "types": types,
    })


if FULL:
    generate_all()
else:
    update_named()
