# Visualization native export format (SP20 P5)

Observed with `visu.export_native(path, True)` on CODESYS V3.5 SP20 Patch 5,
`VisualObject` 4.7. The visu tools only edit one field of this format (the
interface); everything else goes through the scripting API. Sample:
`dev/samples/VIS_Row.export` (a visualization with a two-variable interface
and one rectangle bound to `iVal`).

## Object

```xml
<ExportFile>
  <StructuredView Guid="{d9b2b2cc-...}">
  <Single Type="{3daac5e4-...}" Method="IArchivable">
    <List2 Name="EntryList">
      <Single Type="{6198ad31-...}">
        <Single Name="MetaObject" ...>
          <Single Name="Guid" Type="System.Guid">...object guid...</Single>
          <Single Name="ParentGuid" Type="System.Guid">...application guid...</Single>
          <Single Name="Name" Type="string">VIS_Row</Single>
          <Dictionary Name="Properties"> SizeX/SizeY, IsStartVisu, VisuSizeMode, ... </Dictionary>
          <Single Name="TypeGuid" Type="System.Guid">f18bec89-9fef-401d-9953-2f11739a6808</Single>
        </Single>
        <Single Name="Object" Type="{f18bec89-...}">
          <Single Name="UniqueIdGenerator" Type="string">27</Single>
          <Single Name="VisualElemList"> ... elements ... </Single>
          ...
          <Single Name="TextDocument" Type="{f3878285-...}">
            <Single Name="TextBlobForSerialisation" Type="string">VAR_IN_OUT
	iVal : INT;
END_VAR</Single>
          </Single>
          ...
```

- Type GUIDs: visualization `f18bec89-9fef-401d-9953-2f11739a6808`,
  Visualization Manager `4d3fdb8f-ab50-4c35-9d3a-d4bb9bb9a628`,
  `__VisualizationStyle` `8e687a04-7ca7-42d3-be06-fcbda676c5ef`,
  WebVisu `0fdbf158-1ae0-47d9-9269-cd84be308e9d`,
  TargetVisu `bc63f5fa-d286-4786-994e-7b27e4f97bd5`.
- The interface is the XML-escaped text of `TextBlobForSerialisation`
  (exactly one per visualization export). Initial values are ignored by the
  compiler ("Initial values are not supported in an interface").
- The start visualization is stored by name in the Visualization Manager
  (`StartVisu33`).

## Elements

Each element is an `IArchivable` with `VisualElementTypeName` (e.g.
`VisuFbElemSimple`, `VisuFbElemButton`, `VisuFbFrame`, `VisuFbElemTextfield`,
`VisuFbCheckbox`), `VisualElementIdentification` (GUID), `VisualElementId`
and a `VisualElemMemberList` of `{Id: long, Value}` pairs. **The member ids are
CRC hashes of the internal type-node path, not names** (e.g. `1649127785` =
`m_StaticPosition.iX` = editor path `Position.X`). The mapping is only
available through the live type-node tree (`ITypeNode.CRCIdNumber`), so the
format is not suitable for hand editing of element properties.

Rectangle, rounded rectangle and ellipse share `VisuFbElemSimple`; the shape
is the `m_StaticType` member (`VISU_ST_ROUNDRECT`, `VISU_ST_CIRCLE`, absent =
rectangle).

Frames keep their references by visualization name (`Assign33`) plus a
`VisualizationNode` per reference whose children are the interface
parameters with their assigned expressions.

## Round trip

`export_native(..., True)` -> `import_native` with a handler returning
`NativeImportResolve.replace` keeps the object GUID, the elements and frames
that reference the object. Exporting the same object again differs only in
`Timestamp`, `UniqueIdGenerator` and the order of some dictionary entries.
A **non-recursive** export + replace import drops the object's children
(verified on the Visualization Manager: WebVisu/TargetVisu gone, VisuElems
libraries no longer resolved).
