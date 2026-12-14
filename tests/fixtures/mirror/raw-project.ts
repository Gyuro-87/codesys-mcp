/** Raw collector data of the mirror tests (neutral sample project). */
import { RawMirror, RawMirrorObject } from '../../../src/mirror/format';

const APP = ['Device', 'Plc Logic', 'Application'];
const G = (n: number): string => `${String(n).padStart(8, '0')}-0000-0000-0000-000000000000`;

/** PLCopenXML export of a CFC program with one element at x. */
export function cfcXml(x: number, time: string): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<project xmlns="http://www.plcopen.org/xml/tc6_0200">',
    `  <fileHeader companyName="" creationDateTime="${time}" />`,
    '  <types>',
    '    <pous>',
    '      <pou name="CFC_Mixer" pouType="program">',
    '        <interface />',
    '        <body>',
    '          <ST>',
    '            <xhtml xmlns="http://www.w3.org/1999/xhtml" />',
    '          </ST>',
    '          <CFC>',
    '            <inVariable localId="0">',
    `              <position x="${x}" y="20" />`,
    '            </inVariable>',
    '          </CFC>',
    '        </body>',
    '      </pou>',
    '    </pous>',
    '  </types>',
    '</project>',
  ].join('\r\n');
}

function obj(kind: string, guid: number, segments: string[], over: Partial<RawMirrorObject> = {}): RawMirrorObject {
  return { segments, guid: G(guid), typeGuid: `type-${kind}`, kind, inScope: true, ...over };
}

const st = (declaration: string | undefined, implementation?: string): Partial<RawMirrorObject> => ({
  ...(declaration === undefined ? {} : { declaration }),
  ...(implementation === undefined ? {} : { implementation, language: 'ST' }),
});

export function button(text: string, uid = 'u2', index = 1): Record<string, unknown> {
  return {
    uid, index, id: index, typeName: 'VisuFbElemButton', elementName: 'x', shape: null, name: 'btnStart',
    x: 10, y: 10, width: 100, height: 30, properties: { 'Texts.Text': text },
  };
}

/** State "before"; a fresh copy on every call. */
export function rawProject(): RawMirror {
  return {
    project: 'Demo.project',
    scopePath: null,
    objects: [
      obj('device', 1, ['Device']),
      obj('plcLogic', 2, ['Device', 'Plc Logic']),
      obj('application', 3, APP),
      obj('libraryManager', 4, [...APP, 'Library Manager'], {
        libraries: [{
          library_manager: APP.join('/'), name: '#Standard', namespace: 'Standard', placeholder: true,
          resolution: 'Standard, 3.5.18.0 (System)',
        }],
      }),
      obj('taskConfiguration', 5, [...APP, 'Task Configuration'], {
        tasks: { tasks: [{ name: 'MainTask', kind: 'Cyclic', interval: 't#20ms', priority: '1', event: null, pous: ['PLC_PRG'] }] },
      }),
      obj('pou', 6, [...APP, 'PLC_PRG'],
        st('PROGRAM PLC_PRG\r\nVAR\r\n\tfbPump : FB_Pump;\r\nEND_VAR\r\n', 'fbPump(bStart := GVL.bEnable);\r\n\r\n\r\n')),
      obj('gvl', 7, [...APP, 'GVL'],
        st('VAR_GLOBAL\r\n\t// árvíztűrő tükörfúrógép\r\n\tbEnable : BOOL;\r\nEND_VAR')),
      obj('dut', 8, [...APP, 'ST_Recipe'], st('TYPE ST_Recipe :\nSTRUCT\n\trSetpoint : REAL;\nEND_STRUCT\nEND_TYPE\n')),
      obj('pou', 9, [...APP, 'FB_Pump'],
        st('FUNCTION_BLOCK FB_Pump\nVAR_INPUT\n\tbStart : BOOL;\nEND_VAR\n', 'IF bStart THEN\n\tA_Reset();\nEND_IF\n')),
      obj('method', 10, [...APP, 'FB_Pump', 'M_Start'], st('METHOD M_Start : BOOL\n', 'M_Start := TRUE;\n')),
      obj('property', 11, [...APP, 'FB_Pump', 'Speed'], st('PROPERTY Speed : REAL\n')),
      obj('propertyAccessor', 12, [...APP, 'FB_Pump', 'Speed', 'Get'], st('VAR\nEND_VAR\n', 'Speed := 1.0;\n')),
      obj('action', 13, [...APP, 'FB_Pump', 'A_Reset'], st(undefined, '')),
      obj('folder', 14, [...APP, 'Utils']),
      obj('pou', 15, [...APP, 'Utils', 'F_Scale'], st('FUNCTION F_Scale : REAL\n', 'F_Scale := 1.0;\n')),
      obj('pou', 16, [...APP, 'CFC_Mixer'], {
        declaration: 'PROGRAM CFC_Mixer\n', language: 'CFC', xml: cfcXml(10, '2026-01-01T00:00:00'),
      }),
      obj('pou', 17, [...APP, 'IL_Old'], { declaration: 'PROGRAM IL_Old\n', language: 'IL' }),
      obj('textList', 18, [...APP, 'TL_Status'], {
        textlist: {
          name: 'TL_Status', path: 'x', isGlobal: false, languages: ['en'],
          rows: [{ id: '0', text: 'Aus', translations: { en: 'Off' } }],
        },
      }),
      obj('visualization', 19, [...APP, 'VIS_Main'], {
        visualization: {
          path: `${APP.join('/')}/VIS_Main`, name: 'VIS_Main', guid: G(19), interface: '',
          elements: [button('Start', 'u2', 0)],
        } as never,
      }),
      obj('unsupported', 20, [...APP, 'Recipe Manager']),
    ],
  };
}

export function find(raw: RawMirror, name: string): RawMirrorObject {
  const o = raw.objects.find((x) => x.segments[x.segments.length - 1] === name);
  if (!o) throw new Error(`no object ${name}`);
  return o;
}
