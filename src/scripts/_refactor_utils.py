# Rename through the CODESYS refactoring service, without its dialog.
#
# Found by reflection on SP20 P5 (probes 11-16, see CHANGELOG 0.13.0):
# - Refactoring.plugin APEnvironment.RefactoringService (IRefactoringService):
#   Factories.CreateRenameLanguageModelProvidingObjectOperation(handle, guid,
#   reason, newName) for POUs / GVLs / DUTs, Factories.CreateRenameVariableOperation(
#   ownerObjectGuid, variable, reason, newName); operation.FindCrossReferences(ref)
#   gives the affected signatures (dry run); PerformRefactoring(operation, ui).
# - The service performs the change in a snapshot copy of the project and hands
#   source and destination handles to the UI. The changes reach the real
#   project only through the refactoring dialog's apply step. RefactoringUI
#   below wraps the real RefactoringDialog without showing it and runs the
#   dialog's own no-preview branch (as ShowDialog does when the option
#   "preview refactoring changes" is off): DialogResult = OK,
#   ApplicationIdleLoadView (tree diff view, SetAllAccepted(Content)),
#   OnFormClosed (Finish(True)), then _exceptionDuringApply.
# - clr.AddReference(refactoring.dll) is refused by the script sandbox
#   ("Access to module ... not permitted"): the types come from the loaded
#   assembly through clr.GetPythonType.


def _rf_asm(name):
    import System
    for a in System.AppDomain.CurrentDomain.GetAssemblies():
        if a.GetName().Name == name:
            return a
    raise RuntimeError("CODESYS refactoring not reachable (%s not loaded)." % name)


def _rf_static(name):
    from System.Reflection import BindingFlags
    t = _rf_asm('Refactoring.plugin').GetType('_3S.CoDeSys.Refactoring.APEnvironment')
    return t.GetProperty(name, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static).GetValue(None, None)


def rf_service():
    return _rf_static('RefactoringService')


def rf_handle_guid(obj):
    import clr
    from System.Reflection import BindingFlags
    base = clr.GetClrType(type(obj)).GetField(
        'BASE_OBJECT', BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance).GetValue(obj)
    return base.handle, base.guid


def rf_path(handle, guid):
    import System
    om = _rf_static('ObjectMgr')
    parts = []
    g = guid
    for _ in range(40):
        try:
            mo = om.GetObjectToRead(handle, g)
        except Exception:
            break
        parts.insert(0, _to_unicode(mo.Name))
        g = mo.ParentObjectGuid
        if g == System.Guid.Empty:
            break
    return u'/'.join(parts) or _to_unicode(guid)


def rf_preview(op, handle):
    """Paths of the objects the operation would change."""
    import clr
    coll_t = clr.GetPythonType(_rf_asm('Refactoring').GetType('_3S.CoDeSys.Refactoring.ICrossRefCollection'))
    ref = clr.Reference[coll_t]()
    op.FindCrossReferences(ref)
    if ref.Value is None:
        return []
    return sorted([rf_path(handle, g) for g in list(ref.Value.AffectedSignatureGuids)])


def _rf_ui_class():
    import System, clr
    from System.Reflection import BindingFlags
    fi = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
    ui_t = _rf_asm('Refactoring').GetType('_3S.CoDeSys.Refactoring.IRefactoringUI')
    dlg_t = _rf_asm('Refactoring.plugin').GetType('_3S.CoDeSys.Refactoring.RefactoringDialog')
    dr_t = ui_t.GetMethod('ShowDialog').ReturnType

    def priv(name):
        for m in dlg_t.GetMethods(fi):
            if m.Name == name:
                return m
        raise RuntimeError("RefactoringDialog.%s not found (other CODESYS version?)" % name)

    class RefactoringUI(clr.GetPythonType(ui_t)):
        def __init__(self):
            self.modified = []
            self.failed = []
            self.applied = False
            self.apply_error = None
            self.warning = None
            self.dlg = System.Activator.CreateInstance(dlg_t)

        def Initialize(self, nSource, nDest, operation, modifiedObjects, failedObjects):
            self.source = nSource
            self.modified = [g for g in list(modifiedObjects or [])]
            if failedObjects is not None:
                self.failed = [(k, _to_unicode(failedObjects[k])) for k in failedObjects.Keys]
            self.dlg.Initialize(nSource, nDest, operation, modifiedObjects, failedObjects)

        def ShowDialog(self, owner):
            if self.failed:
                # Same as pressing Cancel: nothing reaches the real project.
                return System.Enum.Parse(dr_t, 'Cancel')
            d = self.dlg
            dr = d.GetType().GetProperty('DialogResult')
            dr.SetValue(d, System.Enum.Parse(dr.PropertyType, 'OK'), None)
            priv('ApplicationIdleLoadView').Invoke(d, System.Array[object]([None, None]))
            closed = priv('OnFormClosed')
            args_t = closed.GetParameters()[0].ParameterType
            reason_t = args_t.GetConstructors()[0].GetParameters()[0].ParameterType
            args = System.Activator.CreateInstance(args_t, System.Array[object]([System.Enum.ToObject(reason_t, 5)]))
            closed.Invoke(d, System.Array[object]([args]))
            exc = dlg_t.GetField('_exceptionDuringApply', fi).GetValue(d)
            if exc is not None:
                self.apply_error = _to_unicode(exc)
            else:
                self.applied = True
            try:
                d.Dispose()
            except Exception:
                pass
            return System.Enum.Parse(dr_t, 'OK')

        def Refresh(self, nDest):
            pass

        def NextTask(self, stTask, nItemsTotal, stItemsUnit):
            pass

        def get_Aborting(self):
            return False

        def TaskProgress(self, stItem, nInc):
            pass

        def TaskFinished(self):
            pass

        def get_Warning(self):
            return self.warning

        def set_Warning(self, value):
            self.warning = value

    return RefactoringUI


def rf_perform(op, handle):
    """Run the operation; returns {modified: [paths], failed: [...], warning}. Raises if nothing was applied."""
    ui = _rf_ui_class()()
    ok = rf_service().PerformRefactoring(op, ui)
    failed = [u'%s: %s' % (rf_path(handle, g), msg) for g, msg in ui.failed]
    if failed:
        raise RuntimeError("CODESYS refactoring could not update: %s. Nothing changed." % u"; ".join(failed))
    if ui.apply_error:
        raise RuntimeError("Applying the refactoring failed: %s" % ui.apply_error)
    if not ok or not ui.applied:
        raise RuntimeError("CODESYS refactoring did not complete (result %s). Nothing changed." % ok)
    return {u'modified': sorted([rf_path(handle, g) for g in ui.modified]),
            u'warning': _to_unicode(ui.warning) if ui.warning else None}
