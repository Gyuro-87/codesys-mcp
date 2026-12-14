import sys, scriptengine as script_engine, traceback

# import_plcopen_xml. Facts behind the code (probe P5, dev/SPEC_SOURCE_MIRROR.md):
# without a reporter a conflict silently creates a copy; Replace moves the
# object to the import target, so it is moved back; members of a replaced
# object get new GUIDs; an IL body is never in the file, so an object with IL
# must not be replaced.

PAYLOAD_B64 = "{PAYLOAD_B64}"  # {file, target, names, conflict, folders, dryRun}


class _Reporter(script_engine.ImportReporter):
    def __init__(self, mode, allowed):
        self.mode, self.allowed = mode, allowed
        self.errors, self.warnings, self.skips, self.replacements = [], [], [], []

    def error(self, message):
        self.errors.append(_to_unicode(message))

    def warning(self, message):
        self.warnings.append(_to_unicode(message))

    def resolve_conflict(self, obj):
        if self.mode == u'rename':
            return script_engine.ConflictResolve.Copy
        # Only objects with a backup may be replaced.
        if self.mode == u'replace' and _to_unicode(str(obj.guid)) in self.allowed:
            return script_engine.ConflictResolve.Replace
        return script_engine.ConflictResolve.Skip

    def added(self, obj):
        pass

    def replaced(self, obj):
        self.replacements.append(_to_unicode(str(obj.guid)))

    def skipped(self, name):
        self.skips.append(_to_unicode(name))

    @property
    def aborting(self):
        return False


def _blocked(entry, index):
    """Why an existing object must not be replaced, or None."""
    if entry[u'kind'] not in (u'pou', u'interface', u'gvl', u'persistentGvl', u'dut'):
        return u"PLCopenXML cannot hold this kind of object (%s)" % entry[u'kind']
    for e in index:
        if e is entry or e[u'path'].startswith(entry[u'path'] + u'/'):
            if e[u'kind'] in (u'pou', u'method', u'action', u'transition', u'propertyAccessor') \
                    and mc_language(e[u'obj']) == u'IL':
                return u"%s has an IL body, which PLCopenXML loses" % e[u'path']
    return None


try:
    primary_project = require_project_open(PROJECT_FILE_PATH)
    p = pt_decode_payload(PAYLOAD_B64)
    target = find_object_by_path_robust(primary_project, p[u'target'], "import target")
    if target is None:
        raise ValueError("Target not found: %s" % p[u'target'])
    index = mc_index(primary_project)
    by_guid = dict([(e[u'guid'], e) for e in index])
    t = by_guid.get(_to_unicode(str(target.guid)))
    if t is None or t[u'kind'] not in (u'application', u'folder'):
        raise ValueError("'%s' is not an application or folder." % p[u'target'])
    mode = p[u'conflict']

    # CODESYS looks for conflicts in the whole application, not only in the target.
    root = t
    while root[u'kind'] != u'application' and root[u'parent'] is not None:
        root = root[u'parent']
    wanted = set([n.lower() for n in p[u'names']])
    conflicts = []
    for e in index:
        if e[u'parent'] is None or not e[u'path'].startswith(root[u'path'] + u'/'):
            continue
        if e[u'parent'][u'kind'] not in (u'application', u'folder') or e[u'kind'] == u'folder':
            continue
        name = _to_unicode(e[u'obj'].get_name())
        if name.lower() in wanted:
            conflicts.append({u'entry': e, u'name': name, u'blocked': _blocked(e, index)})
    result = {
        u'dryRun': bool(p.get(u'dryRun')), u'target': t[u'path'],
        u'conflicts': [{u'name': c[u'name'], u'path': c[u'entry'][u'path'], u'blocked': c[u'blocked']} for c in conflicts],
        u'added': [], u'replaced': [], u'skipped': [], u'warnings': [], u'backups': [],
    }
    if result[u'dryRun']:
        emit_result(result)
        print("SCRIPT_SUCCESS: Dry run.")
        sys.exit(0)

    backups = {}  # guid -> (parent object, name, file)
    if mode == u'replace':
        for c in conflicts:
            if c[u'blocked'] is None:
                e = c[u'entry']
                backups[e[u'guid']] = (e[u'parent'][u'obj'], c[u'name'], bk_backup(primary_project, e[u'obj']))
    reporter = _Reporter(mode, backups)

    def _new_tops():
        """Objects that were not there before and belong to no replaced object."""
        out = []
        for e in mc_index(primary_project):
            par = e[u'parent']
            if e[u'guid'] in by_guid or par is None:
                continue
            if par[u'guid'] in by_guid and mc_top(e)[u'guid'] not in backups:
                out.append(e)
        return out

    try:
        target.import_xml(reporter, p[u'file'], bool(p.get(u'folders')))
        if reporter.errors:
            raise RuntimeError(u"import_xml reported: %s" % u"; ".join(reporter.errors))
        if not p.get(u'folders'):
            now = dict([(e[u'guid'], e) for e in mc_index(primary_project)])
            for guid in reporter.replacements:
                old, cur = by_guid.get(guid), now.get(guid)
                if old is None or cur is None or cur[u'parent'] is None:
                    continue
                if cur[u'parent'][u'guid'] != old[u'parent'][u'guid']:
                    cur[u'obj'].move(old[u'parent'][u'obj'])
        tops = _new_tops()
        if tops or reporter.replacements:
            primary_project.save()
    except Exception as e:
        print("DEBUG: import failed: %s" % traceback.format_exc())
        failed = []
        try:
            for top in _new_tops():
                top[u'obj'].remove()
        except Exception as x:
            failed.append(u"remove the imported objects manually (%s)" % _to_unicode(str(x)))
        for guid in backups:
            parent, name, path = backups[guid]
            try:
                # A replaced object may sit at the import target instead of its folder.
                for cur in mc_index(primary_project):
                    if cur[u'guid'] == guid:
                        cur[u'obj'].remove()
                        break
                bk_restore(parent, name, path)
            except Exception as x:
                failed.append(u"restore %s manually from %s (%s)" % (name, path, _to_unicode(str(x))))
        note = (u"ROLLBACK INCOMPLETE: " + u"; ".join(failed)) if failed else u"everything rolled back"
        raise RuntimeError(u"%s (%s; nothing saved)" % (_to_unicode(str(e)), note))

    paths = dict([(e[u'guid'], e[u'path']) for e in mc_index(primary_project)])
    why = dict([(c[u'name'].lower(), c[u'blocked']) for c in conflicts if c[u'blocked']])
    result[u'added'] = [e[u'path'] + (u' (folder with its contents)' if e[u'kind'] == u'folder' else u'') for e in tops]
    result[u'replaced'] = [paths.get(g, g) for g in reporter.replacements]
    for n in reporter.skips:
        reason = why.get(n.lower()) if mode == u'replace' else u'already exists'
        result[u'skipped'].append(u'%s: %s' % (n, reason or u'conflict without a backup'))
    result[u'warnings'] = reporter.warnings
    result[u'backups'] = [backups[g][2] for g in backups]
    emit_result(result)
    print("SCRIPT_SUCCESS: %d added, %d replaced." % (len(tops), len(reporter.replacements)))
    sys.exit(0)
except Exception as e:
    print("Error: %s\n%s" % (e, traceback.format_exc()))
    print("SCRIPT_ERROR: %s" % e)
    sys.exit(1)
