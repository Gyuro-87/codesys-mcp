/** export_plcopen_xml / import_plcopen_xml: file inspection and reply texts. */

import { listBlock } from './import';

export interface XmlObject {
  name: string;
  kind: string;
}

const NAMED: Record<string, string> = {
  pou: 'POU', dataType: 'DUT', union: 'DUT', globalVars: 'GVL', Interface: 'interface',
};

/** Objects of a PLCopenXML document (not their members). Throws if it is no PLCopenXML. */
export function listXmlObjects(xml: string): XmlObject[] {
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([^\s/>]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  const stack: string[] = [];
  const out: XmlObject[] = [];
  let root: string | undefined;
  for (let m = token.exec(xml); m; m = token.exec(xml)) {
    if (m[2] === undefined) continue;
    const local = m[2].replace(/^[^:]*:/, '');
    if (m[1]) { stack.pop(); continue; }
    if (root === undefined) {
      root = local;
      if (local !== 'project' || !/plcopen\.org\/xml\/tc6/i.test(m[3])) throw new Error('not a PLCopenXML (TC6) file.');
    }
    const name = /\sname\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(m[3]);
    // <pou> and friends do not nest, so anything inside one is a member.
    if (NAMED[local] && name && !stack.some((s) => NAMED[s])) {
      out.push({ name: unescapeXml(name[1] ?? name[2]), kind: NAMED[local] });
    }
    if (!m[4]) stack.push(local);
  }
  if (root === undefined) throw new Error('not a PLCopenXML (TC6) file.');
  return out;
}

function unescapeXml(s: string): string {
  return s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e] as string);
}

export interface ExportXmlResult {
  xml: string;
  exported: string[];
  nonExportable: string[];
  warnings: string[];
}

export function formatXmlExport(file: string, r: ExportXmlResult): string {
  return [
    `PLCopenXML written: ${file} (${r.exported.length} object(s), ${Math.ceil(Buffer.byteLength(r.xml, 'utf8') / 1024)} KB).`,
    ...listBlock('Exported:', r.exported),
    ...listBlock('Not exportable to PLCopenXML (left out):', r.nonExportable),
    ...listBlock('WARNINGS:', r.warnings),
  ].join('\n');
}

export type ConflictMode = 'skip' | 'replace' | 'rename';

export interface ImportXmlResult {
  dryRun: boolean;
  target: string;
  /** Existing objects with a name from the file; blocked = never replaced, with the reason. */
  conflicts: Array<{ name: string; path: string; blocked: string | null }>;
  added: string[];
  replaced: string[];
  skipped: string[];
  warnings: string[];
  backups: string[];
}

export function formatXmlImport(file: string, objects: XmlObject[], mode: ConflictMode, r: ImportXmlResult): string {
  const out = [`PLCopenXML import: ${file} -> ${r.target} (conflict=${mode})`];
  if (r.dryRun) {
    const hits = new Map(r.conflicts.map((c) => [c.name.toLowerCase(), c]));
    out.push('DRY RUN (nothing written; pass dryRun=false to apply).', '', `${objects.length} object(s) in the file:`);
    for (const o of objects.slice(0, 200)) {
      const c = hits.get(o.name.toLowerCase());
      let what = 'new';
      if (c) {
        if (mode === 'replace') what = c.blocked ? `exists at ${c.path}, SKIPPED: ${c.blocked}` : `REPLACES ${c.path}`;
        else what = mode === 'skip' ? `exists at ${c.path}, skipped` : `exists at ${c.path}, imported under a new name`;
      }
      out.push(`- ${o.name} [${o.kind}]: ${what}`);
    }
    if (objects.length > 200) out.push(`+${objects.length - 200} more`);
  } else {
    out.push(r.added.length || r.replaced.length ? 'Written, project saved.' : 'Nothing changed.');
    out.push(...listBlock('Added:', r.added), ...listBlock('Replaced:', r.replaced), ...listBlock('Skipped:', r.skipped));
  }
  out.push(...listBlock('WARNINGS:', r.warnings), ...listBlock('Backups (native export):', r.backups));
  return out.join('\n');
}
