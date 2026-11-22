# CODESYS Structured Text: what differs from textbook IEC 61131-3

Short reference for generating and checking ST code in CODESYS V3.5 (SP20). It lists what language models
most often get wrong; it is not a full language description.

## Object layout

- A POU is one object with two parts: the **declaration** (header + VAR blocks) and the **implementation**
  (statements). Never put statements in the declaration or VAR blocks in the implementation.
- There is no `END_PROGRAM`, `END_FUNCTION_BLOCK`, `END_FUNCTION`, `END_METHOD` or `END_PROPERTY` in the
  CODESYS editor texts. The header line plus VAR blocks form the whole declaration.
- Methods, properties and actions are separate child objects of the POU, each with its own texts.
  A property has `Get` / `Set` accessor children; an accessor's declaration holds only VAR blocks (often empty),
  its implementation assigns or reads the property name (`P := _value;` in Get, `_value := P;` in Set).
- An action has no declaration; it uses the variables of its POU.
- GVL: `VAR_GLOBAL ... END_VAR` (optionally `{attribute 'qualified_only'}` above it, then access as `GVL.x`).
- DUT: `TYPE ST_X : STRUCT ... END_STRUCT END_TYPE`, `TYPE E_X : (A, B := 5, C) INT; END_TYPE`
  (the base type after the list is optional), alias `TYPE T_X : INT; END_TYPE`.

## Headers

```
PROGRAM PLC_PRG
FUNCTION_BLOCK FB_Pump EXTENDS FB_Base IMPLEMENTS I_Pump, I_Diag
FUNCTION_BLOCK ABSTRACT FB_Base
FUNCTION F_Scale : REAL
METHOD PUBLIC Start : BOOL
METHOD ABSTRACT Run
PROPERTY PUBLIC Speed : REAL
INTERFACE I_Pump EXTENDS I_Base
```

Access modifiers: `PUBLIC` (default), `PRIVATE`, `PROTECTED`, `INTERNAL`; also `ABSTRACT`, `FINAL`.
A FUNCTION always has a return type; a METHOD may have none.

## Variable sections

`VAR_INPUT`, `VAR_OUTPUT`, `VAR_IN_OUT`, `VAR`, `VAR_TEMP`, `VAR_STAT` (static, shared by all calls),
`VAR_INST` (methods only: kept per instance between calls), `VAR CONSTANT`, `VAR_GLOBAL`, `VAR_EXTERNAL`
(not needed in CODESYS). Methods and functions have no persistent `VAR`: their locals are re-initialised on
every call.

## Object orientation

- `THIS^` is the current instance, `SUPER^` the base class; call the base implementation with
  `SUPER^.Method()`.
- Method call: `fbPump.Start()`; with outputs: `fbPump.Start(xForce := TRUE, xDone => xOk)`.
- Interface variables hold references to instances: `itfPump : I_Pump; itfPump := fbPump;`
  and are compared with `itfPump <> 0`.
- `__QUERYINTERFACE(itf, itfOther)` and `__QUERYPOINTER` for safe casts.
- Dynamic allocation only with the attribute `{attribute 'enable_dynamic_creation'}` on the FB and the
  `__NEW` / `__DELETE` operators; avoid on PLCs unless required.

## References and pointers

- `POINTER TO T`: `p := ADR(x); p^ := 5;` (dereference with `^`). Check `p <> 0` before use.
- `REFERENCE TO T`: assign with `REF=` (`r REF= x;`), then use `r` like the variable itself.
  Test with `__ISVALIDREF(r)`. Prefer references over pointers.
- `ADR`, `SIZEOF`, `BITADR` are operators, not functions from a library.

## Literals

- Typed: `INT#5`, `REAL#1.5`, `16#FF`, `2#1010_1010`, `UDINT#16#FFFF_FFFF`.
- Time: `T#20MS`, `T#1H2M3S`, `TIME#5S`, `LTIME#1US`; date/time: `D#2026-01-31`, `TOD#12:30:00`,
  `DT#2026-01-31-12:30:00`.
- Strings: single quotes `'text'`, escapes with `$`: `$N` newline, `$R` CR, `$T` tab, `$'` quote, `$$` dollar,
  `$41` hex char. `WSTRING` uses double quotes `"text"`. `STRING` defaults to 80 characters;
  `STRING(255)` for longer.
- `TRUE` / `FALSE`, not `1` / `0`, for BOOL.

## Statements

- Assignment `:=`; set/reset assignment `x S= y;` / `x R= y;`; output assignment in calls `=>`.
- `IF ... THEN ... ELSIF ... ELSE ... END_IF`, `CASE n OF 1: ...; 2, 3: ...; 10..20: ...; ELSE ... END_CASE`,
  `FOR i := 0 TO 9 BY 1 DO ... END_FOR`, `WHILE ... DO ... END_WHILE`, `REPEAT ... UNTIL ... END_REPEAT`, `EXIT`, `CONTINUE`, `RETURN`, `JMP label`.
- Every statement ends with `;`. `END_IF`, `END_CASE`, ... also take `;` by convention.
- FB instance call: `fbTimer(IN := xStart, PT := T#5S); xDone := fbTimer.Q;`.
- No short-circuit evaluation by default: in `IF p <> 0 AND p^ > 5` both sides are evaluated. Use `AND_THEN` /
  `OR_ELSE` for short-circuit.
- Integer division truncates; mixing types needs explicit conversion (`INT_TO_REAL(i)`, `TO_REAL(i)`).
- Arrays: `ARRAY[0..9] OF INT`, multi-dimensional `ARRAY[1..3, 1..4] OF REAL`, initialiser `[1, 2, 3(0)]`
  (`3(0)` = three zeros). Indexing out of range is not checked at runtime unless the `CheckBounds` POU is
  added.

## Pragmas and attributes (common ones)

`{attribute 'qualified_only'}` (GVL, enum: force `GVL.x` / `E_X.A`), `{attribute 'strict'}` (enum: no integer
mixing), `{attribute 'hide'}`, `{attribute 'call_after_init'}`, `{attribute 'no_check'}`,
`{attribute 'monitoring' := 'call'}` (properties: show the value online), `{warning 'text'}`.
Pragmas sit on their own line above the element they affect.

## Libraries

Standard function blocks (`TON`, `TOF`, `TP`, `R_TRIG`, `F_TRIG`, `CTU`, `CTD`, `SR`, `RS`) come from the
`Standard` library; string functions (`LEN`, `LEFT`, `CONCAT`, `FIND`, ...) also from `Standard`. Anything else
needs the library in the Library Manager (`list_project_libraries`, `add_library`). Namespaced access:
`Standard.TON`, `Util.BLINK`.

## Frequent compiler errors and their usual cause

| Message pattern | Usual cause |
|---|---|
| `Identifier 'x' not defined` | missing declaration, missing library, or a GVL with `qualified_only` used without prefix |
| `Cannot convert type 'A' to type 'B'` | missing explicit conversion (`TO_INT`, `REAL_TO_INT`, ...) |
| `Unexpected token ...` / `Expecting ;` | missing `;`, `END_IF`, `END_VAR`, or `:=` written as `=` |
| `'x' is no input of 'FB'` | wrong parameter name in an FB call, or `:=` used for an output (use `=>`) |
| `Function 'F' requires exactly N inputs` | a FUNCTION call needs all inputs without default |
| `No POU is defined for task 'T'` (C373) | task without program calls; add one with `configure_task` |
| `... is not instantiated` | an FB / program type used where an instance is required |
