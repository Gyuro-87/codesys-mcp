# _app_select.py - which application (and device) a call is for
# (0.24.0, dev/SPEC_RELIABILITY.md step 2, probe V5, T7-T9).
#
# An application is named by its device-relative label 'Device/App2' (the
# nearest device above it, then the application name) or by its bare name
# when that is unique. The IDE's active application is never set: setting it
# switches it in the user's IDE (V5), and create_online_application / login /
# read / logout work on any application without it.
#
# Without APPLICATION_NAME: the only application of the project; with
# several, an error that names them (online tools), or the active one
# (compile_project, as_select(project, default_active=True)).
#
# Exports: APPLICATION_NAME, as_requested, as_applications, as_select,
# as_device. as_select caches its answer for the script run.

APPLICATION_NAME = "{APPLICATION_NAME}"

_AS_CACHE = {}


def as_requested():
    """The requested name; u'' when the caller did not pass one."""
    n = APPLICATION_NAME
    if n == '{' + 'APPLICATION_NAME' + '}':  # placeholder not filled
        return u''
    return _to_unicode(n).strip()


def as_device_of(obj):
    """Nearest device above obj (an object with set_gateway_and_address)."""
    cur = getattr(obj, 'parent', None)
    while cur is not None:
        if hasattr(cur, 'set_gateway_and_address'):
            return cur
        cur = getattr(cur, 'parent', None)
    return None


def as_applications(project):
    """[(label, application)] in project order; label 'Device/Application'."""
    out = []
    for c in project.get_children(True):
        try:
            if not getattr(c, 'is_application', False):
                continue
        except Exception:
            continue
        dev = as_device_of(c)
        name = _to_unicode(c.get_name())
        label = (_to_unicode(dev.get_name()) + u'/' + name) if dev is not None else name
        out.append((label, c))
    return out


def _as_refuse(msg):
    """The whole answer of the tool (server: APP_ERROR line); nothing was done."""
    print("APP_ERROR: %s" % msg)
    raise ValueError(msg)


def _as_list(apps):
    return u', '.join(l for l, _ in apps)


def as_select(project, default_active=False):
    """The application of this call; raises ValueError naming the choices.
    None only for a project without applications (a library)."""
    key = (id(project), default_active)
    if key in _AS_CACHE:
        return _AS_CACHE[key]
    apps = as_applications(project)
    want = as_requested()
    app = None
    if want:
        low = want.lower().replace(u'\\', u'/').strip(u'/')
        hit = [a for l, a in apps if l.lower() == low]
        if not hit:
            hit = [a for l, a in apps if l.split(u'/')[-1].lower() == low]
            if len(hit) > 1:
                _as_refuse(u"applicationName '%s' is ambiguous: %s. Give the device too, e.g. '%s'."
                                 % (want, _as_list([(l, a) for l, a in apps if l.split(u'/')[-1].lower() == low]),
                                    [l for l, a in apps if l.split(u'/')[-1].lower() == low][0]))
        if not hit:
            _as_refuse(u"No application '%s' in the project. Applications: %s." % (want, _as_list(apps) or u'none'))
        app = hit[0]
    elif len(apps) == 1:
        app = apps[0][1]
    elif len(apps) > 1:
        active = None
        try:
            active = project.active_application
        except Exception:
            active = None
        if default_active and active is not None:
            app = active
        else:
            _as_refuse(u"The project has %d applications: %s. Pass applicationName (e.g. '%s'); the IDE's active application is not used."
                             % (len(apps), _as_list(apps), apps[0][0]))
    if app is not None:
        print("DEBUG: application: %s" % [l for l, a in apps if a.guid == app.guid][:1])
    _AS_CACHE[key] = app
    return app


def as_device(project):
    """Device of the selected application; else the first device of the project.
    Raises the ValueError of as_select (several applications, no name)."""
    picked = [a for (pid, _d), a in _AS_CACHE.items() if pid == id(project) and a is not None]
    app = picked[0] if picked else as_select(project)
    dev = as_device_of(app) if app is not None else None
    if dev is not None:
        return dev
    for c in project.get_children(True):
        if hasattr(c, 'set_gateway_and_address'):
            return c
    return None
