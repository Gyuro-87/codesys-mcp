import { describe, it, expect } from 'vitest';
import { formatLibraryList, LibraryReference } from '../../src/libraries';

const app = 'Device/Plc Logic/Application';
const std: LibraryReference = {
  library_manager: app, name: '#Standard', namespace: 'Standard', resolution: 'Standard, 3.5.18.0 (System)',
  placeholder: true, placeholder_name: 'Standard', redirected: true, optional: false,
  title: 'Standard', version: '3.5.18.0', company: 'System',
};

describe('formatLibraryList', () => {
  it('groups references by Library Manager owner', () => {
    const visu: LibraryReference = { ...std, library_manager: '(project)', name: '#System_VisuElems', namespace: 'VisuElems',
      placeholder_name: 'System_VisuElems', redirected: false, title: 'VisuElems', version: '4.7.0.0' };
    const text = formatLibraryList(2, [std, visu]);
    expect(text).toContain('2 library reference(s) in 2 Library Manager(s).');
    expect(text).toContain(`Library Manager in ${app} (1):\n- Standard 3.5.18.0 (System) - placeholder Standard, namespace Standard, redirected`);
    expect(text).toContain('Library Manager in (project) (1):\n- VisuElems 4.7.0.0 (System)');
  });

  it('falls back to the raw resolution when it could not be split', () => {
    const odd: LibraryReference = { library_manager: app, name: 'MyLib', resolution: 'something odd' };
    expect(formatLibraryList(1, [odd])).toContain('- MyLib [something odd]');
  });

  it('tells a missing Library Manager apart from an empty one', () => {
    expect(formatLibraryList(0, [])).toBe('No Library Manager found in the project.');
    expect(formatLibraryList(1, [])).toContain('no library references');
  });
});

describe('add_library script', () => {
  it('targets the active application by default and accepts libraryManagerPath', async () => {
    const path = await import('path');
    const { ScriptManager } = await import('../../src/script-manager');
    const sm = new ScriptManager(path.join(__dirname, '..', '..', 'src', 'scripts'));
    const src = sm.loadTemplate('add_library');
    const helper = sm.loadTemplate('_libman_utils');
    expect(helper).toContain("getattr(primary_project, 'active_application', None)");
    expect(helper).toContain("target.lower() == '(project)'");
    expect(src).toContain('lm_resolve(primary_project, LIBRARY_MANAGER_PATH)');
    expect(src).toContain('lib_manager.add_library(LIBRARY_NAME)');
    expect(src).not.toContain('find("Library Manager"');
  });
});
