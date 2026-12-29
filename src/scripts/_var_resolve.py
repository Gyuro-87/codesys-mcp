# _var_resolve.py - resolve an IEC variable path against the compiler model
# (0.24.0, dev/SPEC_RELIABILITY.md step 2, probes V1-V3).
#
# read_value / read_values cannot read a whole array or structure (V1) and
# one bad element fails a whole read_values batch without naming it (V3), so
# arrays are expanded here into element paths, with the bounds checked first.
# Types and bounds come from the compile context of the application
# (LanguageModelMgr.GetCompileContext(appGuid), V2): GetSignature(name) ->
# variable (by name, case-insensitive) -> CompiledType (ArrayType: Dimensions
# with LowerBorderInt / UpperBorderInt(scope) -> (value, valid), Base;
# UserdefType: str(type) -> GetSignature(name) for its members; its Name is
# a VariableExpression, not a string).
# Library types (TON, ...) are not found by GetSignature(name): such a value
# cannot be expanded and the caller is told to read its members by name.
#
# Exports: vr_split, vr_resolve, vr_plan, VR_MAX_VALUES. No CODESYS call
# changes anything; the module is usable without a PLC login.

import re
import itertools

VR_MAX_VALUES = 200

_VR_TOKEN = re.compile(r"\s*(?:([A-Za-z_][A-Za-z0-9_]*)|\[([^\]]*)\]|(\.))")


def vr_split(path):
    """'GVL.a[1].b' -> [('name','GVL'), ('name','a'), ('index','1'), ('name','b')]."""
    toks = []
    pos = 0
    path = path.strip()
    while pos < len(path):
        m = _VR_TOKEN.match(path, pos)
        if not m or m.end() == pos:
            raise ValueError(u"Cannot parse the variable path at '%s'." % path[pos:])
        if m.group(1):
            toks.append(('name', m.group(1)))
        elif m.group(2) is not None:
            toks.append(('index', m.group(2).strip()))
        pos = m.end()
    return toks


def _join(toks):
    out = u''
    for kind, s in toks:
        if kind == 'name':
            out += (u'.' if out else u'') + s
        else:
            out += u'[' + s + u']'
    return out


def _is_array(t):
    return t is not None and str(t.Class) == 'Array'


def _dims(t, scope):
    """[(lo, hi)] of an array type; None for a dimension whose bound is unknown."""
    out = []
    for d in t.Dimensions:
        lo = d.LowerBorderInt(scope)
        hi = d.UpperBorderInt(scope)
        if isinstance(lo, tuple):
            lo = lo[0] if lo[1] else None
        if isinstance(hi, tuple):
            hi = hi[0] if hi[1] else None
        out.append((None, None) if lo is None or hi is None else (int(lo), int(hi)))
    return out


def _bounds_text(dims):
    return u'[%s]' % u', '.join(
        (u'?' if lo is None else u'%d..%d' % (lo, hi)) for lo, hi in dims)


def vr_typename(t, scope):
    """Type text with resolved bounds: 'ARRAY [2..6] OF REAL'."""
    if _is_array(t):
        return u'ARRAY %s OF %s' % (_bounds_text(_dims(t, scope)), vr_typename(t.Base, scope))
    return _to_unicode(str(t))


def _signature(cc, name):
    try:
        return cc.GetSignature(name)
    except Exception:
        return None


def _var_of(sig, name):
    try:
        v = sig[name]
    except Exception:
        v = None
    if v is not None:
        return v
    low = name.lower()
    for v in sig.AllVariables:
        if unicode(v.OrgName).lower() == low:
            return v
    return None


def vr_members(cc, t):
    """[(name, type)] of a structure / function block of the project.
    None: not such a type (elementary, enumeration, alias).
    'unknown': a user type whose members the model does not give (library types)."""
    if t is None or str(t.Class) != 'Userdef':
        return None
    tname = _to_unicode(str(t))  # t.Name is a VariableExpression, str(t) the name
    sig = _signature(cc, tname)
    if sig is None:
        return 'unknown'
    if str(sig.POUType) not in ('Type', 'FunctionBlock'):
        return None
    mem = [(_to_unicode(v.OrgName), v.CompiledType) for v in sig.AllVariables]
    if not mem:
        return None
    own = tname.upper()
    if all(unicode(str(mt)).upper() == own for _, mt in mem):
        return None  # enumeration: its values have its own type
    return mem


def _parse_comp(c):
    """'3' -> (3, 3), '-2..4' -> (-2, 4), 'N_LOW' -> None (not checkable)."""
    try:
        if '..' in c:
            a, b = c.split('..', 1)
            return (int(a.strip()), int(b.strip()))
        n = int(c.strip())
        return (n, n)
    except ValueError:
        return None


def vr_resolve(cc, scope, path):
    """Resolve a path; the last index may be a range ('GVL.a[3..7]', 'GVL.m[1..2, 0..1]').
    Returns None when the compiler model does not know the path (the caller reads
    it as before), else a dict: base (path without the range), type, ranges
    (list of (lo, hi) of the last index, or None). Raises ValueError for indexes
    outside the bounds and for a reversed range, with the real bounds."""
    toks = vr_split(path)
    rng_at = [i for i, (k, s) in enumerate(toks) if k == 'index' and '..' in s]
    if rng_at and rng_at != [len(toks) - 1]:
        raise ValueError(u"A range ('a..b') is allowed only in the last index of the path.")
    if len(toks) == 1 and toks[0][0] == 'name' and cc is not None and not rng_at:
        return _resolve_pou(cc, toks[0][1])
    if len(toks) < 2 or toks[0][0] != 'name' or toks[1][0] != 'name' or cc is None:
        if rng_at:
            raise ValueError(u"Cannot find '%s' in the compiler model, so its bounds are unknown; read single elements." % path)
        return None
    sig = _signature(cc, toks[0][1])
    v = _var_of(sig, toks[1][1]) if sig is not None else None
    if v is None:
        if rng_at:
            raise ValueError(u"Cannot find '%s' in the compiler model, so its bounds are unknown; read single elements (after a code change: connect or compile first)." % path)
        return None
    t = v.CompiledType
    done = toks[:2]
    ranges = None
    for i in range(2, len(toks)):
        kind, s = toks[i]
        here = _join(done)
        if kind == 'name':
            mem = vr_members(cc, t)
            if not isinstance(mem, list):
                if rng_at:
                    raise ValueError(u"Cannot resolve '%s' in the compiler model; read single elements." % path)
                return None
            hit = [mt for n, mt in mem if n.lower() == s.lower()]
            if not hit:
                raise ValueError(u"'%s' has no member '%s'. Members: %s." % (here, s, u', '.join(n for n, _ in mem)))
            t = hit[0]
            done = done + [toks[i]]
            continue
        if not _is_array(t):
            raise ValueError(u"'%s' is not an array (type %s)." % (here, vr_typename(t, scope)))
        dims = _dims(t, scope)
        comps = [c for c in s.split(',')]
        if len(comps) != len(dims):
            raise ValueError(u"'%s' has %d dimension(s) %s; the index [%s] gives %d." % (here, len(dims), _bounds_text(dims), s, len(comps)))
        parsed = [_parse_comp(c) for c in comps]
        is_range = (i == len(toks) - 1 and bool(rng_at))
        for (lo, hi), p, c in zip(dims, parsed, comps):
            if p is None:
                if is_range:
                    raise ValueError(u"Range bounds must be integers: '%s'." % c.strip())
                continue
            if p[0] > p[1]:
                raise ValueError(u"The range %s of '%s' is reversed; write the lower index first. Bounds: %s. Nothing was read." % (c.strip(), here, _bounds_text(dims)))
            if lo is not None and (p[0] < lo or p[1] > hi):
                raise ValueError(u"'%s' has the bounds %s; %s is outside them. Nothing was read." % (here, _bounds_text(dims), c.strip()))
        if is_range:
            ranges = [p for p in parsed]
            return {'base': here, 'type': t, 'ranges': ranges}
        t = t.Base
        done = done + [toks[i]]
    return {'base': _join(done), 'type': t, 'ranges': None}


# Variables of a program / GVL that are not read as a whole: no storage the
# monitoring can address (VAR_TEMP, constants, VAR_EXTERNAL references) or
# generated by the compiler (persistent list header '__...').
_VR_SKIP_FLAGS = (('Temp', u'VAR_TEMP'), ('Constant', u'constant'), ('ReplacedConstant', u'constant'),
                  ('External', u'VAR_EXTERNAL'), ('Implicit', u'implicit'))


def _skip_reason(v):
    name = _to_unicode(v.OrgName)
    if name.startswith(u'__'):
        return u'implicit'
    flags = [f.strip() for f in str(v.Flags).split(',')]
    for f, why in _VR_SKIP_FLAGS:
        if f in flags:
            return why
    return None


def _resolve_pou(cc, name):
    """A program or global variable list given by its name alone ('PLC_PRG', 'GVL'):
    its readable variables, expanded like a structure."""
    sig = _signature(cc, name)
    if sig is None:
        raise ValueError(u"'%s' is not a program or global variable list of the compiled application "
                         u"(unknown name, or not used by the code; a variable needs its full path, e.g. 'PLC_PRG.x'). "
                         u"Nothing was read." % name)
    kind = str(sig.POUType)
    if kind not in ('Program', 'VarGlobal'):
        raise ValueError(u"'%s' is a %s, not a program or global variable list; read an instance or a variable path. "
                         u"Nothing was read." % (name, kind))
    members = []
    skipped = []
    for v in sig.AllVariables:
        why = _skip_reason(v)
        if why:
            if why != u'implicit':
                skipped.append((_to_unicode(v.OrgName), why))
            continue
        members.append((_to_unicode(v.OrgName), v.CompiledType))
    label = u'PROGRAM' if kind == 'Program' else u'VAR_GLOBAL list'
    return {'base': _to_unicode(sig.OrgName) if hasattr(sig, 'OrgName') else name, 'type': None, 'ranges': None,
            'pou': members, 'skipped': skipped, 'label': label}


def _plan_pou(cc, scope, res, limit):
    leaves = []
    skipped = list(res['skipped'])
    total = 0
    for n, t in res['pou']:
        path = res['base'] + u'.' + n
        part = []
        try:
            _leaves(cc, scope, path, t, None, VR_MAX_VALUES * 50, part)
        except ValueError:
            skipped.append((n, u'type %s: read its members by name' % _to_unicode(str(t))))
            continue
        total += len(part)
        room = limit - len(leaves)
        if room > 0:
            leaves.extend(part[:room])
    header = u'%s: %d value(s) of %s %s' % (res['base'], total, res['label'], res['base'])
    if skipped:
        header += u'; not read: %s' % u', '.join(u'%s (%s)' % s for s in skipped)
    return {'leaves': leaves, 'total': total, 'header': header}


def _count(cc, scope, t):
    """Number of elementary values under a type; None when unknown."""
    if _is_array(t):
        n = 1
        for lo, hi in _dims(t, scope):
            if lo is None:
                return None
            n *= hi - lo + 1
        sub = _count(cc, scope, t.Base)
        return None if sub is None else n * sub
    mem = vr_members(cc, t)
    if mem == 'unknown':
        return None
    if mem:
        total = 0
        for _, mt in mem:
            sub = _count(cc, scope, mt)
            if sub is None:
                return None
            total += sub
        return total
    return 1


def _idx(tup):
    return u'[%s]' % u','.join(unicode(i) for i in tup)


def _leaves(cc, scope, path, t, ranges, limit, out):
    if len(out) >= limit:
        return
    if _is_array(t):
        dims = ranges or _dims(t, scope)
        if any(lo is None for lo, _ in dims):
            raise ValueError(u"The bounds of '%s' are unknown in the compiler model; read single elements." % path)
        for tup in itertools.product(*[range(lo, hi + 1) for lo, hi in dims]):
            _leaves(cc, scope, path + _idx(tup), t.Base, None, limit, out)
            if len(out) >= limit:
                return
        return
    mem = vr_members(cc, t)
    if mem == 'unknown':
        raise ValueError(u"'%s' is of type %s, whose members are not known here (library type); read its members by name." % (path, _to_unicode(str(t))))
    if mem:
        for n, mt in mem:
            _leaves(cc, scope, path + u'.' + n, mt, None, limit, out)
            if len(out) >= limit:
                return
        return
    out.append((path, vr_typename(t, scope)))


def vr_plan(cc, scope, res, limit=VR_MAX_VALUES):
    """Element paths to read for a resolved path. None: elementary value (read as
    before). Else dict: leaves [(path, type)] (at most limit), total (None if
    unknown), header ('GVL.aInt[3..7]: 5 values of ARRAY [0..9] OF INT')."""
    if res.get('pou') is not None:
        return _plan_pou(cc, scope, res, limit)
    t = res['type']
    ranges = res['ranges']
    if ranges is None and not _is_array(t) and vr_members(cc, t) is None:
        return None
    leaves = []
    _leaves(cc, scope, res['base'], t, ranges, limit, leaves)
    if ranges is not None:
        n = 1
        for lo, hi in ranges:
            n *= hi - lo + 1
        sub = _count(cc, scope, t.Base)
        total = None if sub is None else n * sub
        shown = res['base'] + u'[%s]' % u', '.join(u'%d..%d' % r if r[0] != r[1] else u'%d' % r[0] for r in ranges)
    else:
        total = _count(cc, scope, t)
        shown = res['base']
    header = u'%s: %s value(s) of %s' % (shown, u'?' if total is None else total, vr_typename(t, scope))
    return {'leaves': leaves, 'total': total, 'header': header}
