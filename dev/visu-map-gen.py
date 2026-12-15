# Generates the property map of the visualization elements for twincat-mcp:
# editor path -> internal type node path -> member id (CRC-32 of the node path).
#
# Run INSIDE CODESYS, without a project:
#   CODESYS.exe --profile="CODESYS V3.5 SP20 Patch 5" --noUI --runscript="<this file>"
# Environment variables: VISU_MAP_DIR = an existing empty folder. The script
# creates a throwaway project there and writes visu-map.json (the map),
# visu-map-rejected.json (entries whose CRC differs) and visu-map.log.

import json, os, sys, traceback, zlib
import System
import scriptengine as se

OUT = os.environ["VISU_MAP_DIR"]
TEMPLATES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "scripts", "assets", "visu_templates.export") \
    if "__file__" in globals() else os.environ.get("VISU_TEMPLATES", "")
TEMPLATES = os.environ.get("VISU_TEMPLATES", TEMPLATES)
BUILTIN = ["Rectangle", "RoundedRectangle", "Ellipse", "Line", "Button", "Lamp", "Frame"]
TEMPLATE = {"VisuFbElemTextfield": "TextField"}
NET_INTS = (System.Byte, System.SByte, System.Int16, System.UInt16, System.Int32,
            System.UInt32, System.Int64, System.UInt64)
log_lines = []


def log(text):
    log_lines.append(unicode(text))
    System.IO.File.WriteAllText(os.path.join(OUT, "visu-map.log"), u"\r\n".join(log_lines), System.Text.UTF8Encoding(False))


def write(name, data):
    text = json.dumps(data, ensure_ascii=False, indent=1, sort_keys=True)
    System.IO.File.WriteAllText(os.path.join(OUT, name), text, System.Text.UTF8Encoding(False))


def crc(text):
    return zlib.crc32(text.encode("utf-8")) & 0xFFFFFFFF


def plain(v):
    if v is None or isinstance(v, (bool, System.Boolean)):
        return v
    if isinstance(v, (int, long) + NET_INTS):
        return int(v)
    return unicode(v)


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


def collect(elem, names, rejected, type_name):
    """Every leaf of the type node tree. Leaves without a display text get no path."""
    props, seen = [], set()

    def walk(n, shown, nodes):
        try:
            nm = names.GetName(n)
        except Exception:
            nm = None
        visible = bool(nm) and bool(n.DisplayTextId)
        shown = shown + [unicode(nm)] if visible else shown
        nodes = nodes + [unicode(n.Name)]
        if n.ChildCount == 0:
            node, member = u".".join(nodes), int(n.CRCIdNumber) & 0xFFFFFFFF
            entry = {"node": node, "id": member}
            if visible:
                path = u".".join(shown)
                if path in seen:
                    rejected.append({"type": type_name, "path": path, "node": node, "id": member, "reason": "path not unique"})
                    path = None
                if path:
                    seen.add(path)
                    entry["path"] = path
                    try:
                        value = elem.get_property(path)
                        entry["kind"], values = kind_of(n, value)
                        if bool(getattr(n, "AcceptsExpression", False)) and entry["kind"] in ("expression", "string"):
                            entry["kind"] = "expression"
                        if values:
                            entry["enumValues"] = values
                        if entry["kind"] in ("int", "bool", "enum", "string"):
                            entry["default"] = plain(value)
                    except Exception:
                        entry["kind"] = "unknown"
            if crc(node) != member:
                entry.update({"type": type_name, "reason": "crc", "crc": crc(node)})
                rejected.append(entry)
            else:
                props.append(entry)
        for k in range(n.ChildCount):
            walk(n[k], shown, nodes)

    roots = elem.ReadOnlyElement.DescriptionTree.TypeNodes
    for k in range(len(roots)):
        walk(roots[k], [], [])
    return props


try:
    log("version %s" % getattr(se.system, "version", "?"))
    path = os.path.join(OUT, "VisuMap.project")
    project = se.projects.create(path, True)
    devices = [d for d in se.device_repository.get_all_devices() if d.device_id.type == 4096 and unicode(d.device_id.id) == u"0000 0004"]
    if not devices:
        raise RuntimeError("device 4096 / 0000 0004 (Control Win V3 x64) is not installed")
    newest = sorted(devices, key=lambda d: [int(x) for x in unicode(d.device_id.version).split(u".")])[-1].device_id
    log("device version %s" % newest.version)
    project.add("Device", newest.type, newest.id, newest.version)
    app = [o for o in project.get_children(True) if getattr(o, "is_application", False)][0]
    visu = app.create_visualobject("VIS_Map")
    assemblies = list(System.AppDomain.CurrentDomain.GetAssemblies())
    script = [a for a in assemblies if a.GetName().Name == "ScriptDriverVisualization.plugin"][0]
    kinds = script.GetType("_3S.CoDeSys.ScriptDriverVisualization.VisualObject.VisualElementType")
    plugin = [a for a in assemblies if a.GetName().Name == "VisualElem.plugin"][0]
    names = plugin.GetType("_3S.CoDeSys.VisualElem.LocalizedProperties").GetProperty("Singleton").GetValue(None, None)
    types, rejected = [], []

    def add(name, elem, source):
        ro = elem.ReadOnlyElement
        props = collect(elem, names, rejected, name)
        types.append({"type": name, "typeName": unicode(ro.TypeName), "source": source, "properties": props})
        log("%s %s: %d" % (name, ro.TypeName, len(props)))

    for name in BUILTIN:
        add(name, visu.visual_element_list.add_element(System.Enum.Parse(kinds, name)), "builtin")
    if TEMPLATES and os.path.exists(TEMPLATES):
        app.import_native(TEMPLATES)
        for o in app.get_children(False):
            if o.get_name() == "VIS_Templates":
                for e in o.visual_element_list:
                    tn = unicode(e.ReadOnlyElement.TypeName)
                    if tn in TEMPLATE:
                        add(TEMPLATE[tn], visu.visual_element_list.add_element_copy(e), "template")
    else:
        log("no template file: TextField is missing")
    write("visu-map.json", {"generatedWith": "CODESYS V3.5 SP20 Patch 5", "types": types})
    write("visu-map-rejected.json", rejected)
    visu.export_native(os.path.join(OUT, "VIS_Map.export"), True)
    log("DONE rejected=%d" % len(rejected))
except Exception as e:
    log("ERROR " + traceback.format_exc())
