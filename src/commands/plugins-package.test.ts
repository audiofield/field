import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PluginInventory } from '../audio/plugins.js';
import { loadProject } from '../model/project.js';
import { writeCompactSong } from '../testing/compact-song.js';
import { check } from './check.js';
import { createSong } from './create.js';
import { init } from './init.js';
import { pinProject } from './plugins.js';

// Pinning a hosted insert in a song package (song-packages.md §9.16):
// the package keeps each insert in a file of its own, so the pin goes in
// that file. The inventory is synthetic, so no plugin need be installed.

let root: string;
let inserts: string;

const inventory: PluginInventory = {
  plugins: [
    {
      format: 'vst3',
      name: 'Field Fixture',
      identifier: '1beeb215',
      version: '1.0.0',
      manufacturer: 'Field',
      path: '/somewhere/Field Fixture.vst3',
      latency: 64,
      params: [{ id: '3165055', name: 'Gain', label: 'dB', discrete: false, steps: 0 }],
    },
  ],
  failed: [],
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-plugins-package-'));
  init({ dir: root, name: 'album' });
  createSong(root, 'opener');
  writeCompactSong(
    root,
    'opener',
    { tracks: { lead: ['inserts:', '  - effect: gain', '    gain_db: -3', '  - plugin: Field Fixture', '    params:', '      Gain: 4.5', 'inputs: []'] } },
    // An unpinned insert is an error until it's pinned.
    { allowErrors: true },
  );
  inserts = join(root, 'songs/opener.field/tracks/lead/inserts');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// The insert file that holds the plugin.
function pluginFile(): string {
  const file = readdirSync(inserts).find((f) => readFileSync(join(inserts, f), 'utf8').includes('plugin: Field Fixture'));
  return `songs/opener.field/tracks/lead/inserts/${file!}`;
}

describe('pinProject in a song package', () => {
  it("writes the identity, version, and latency into the insert's own file, and is idempotent", () => {
    const file = pluginFile();
    const before = readFileSync(join(root, file), 'utf8');
    expect(before).not.toContain('vst3:');

    const outcome = pinProject(loadProject(root), inventory);
    expect(outcome).toEqual({
      edits: [{ file, plugin: 'Field Fixture', format: 'vst3', identifier: '1beeb215', version: '1.0.0' }],
      problems: [],
    });
    const after = readFileSync(join(root, file), 'utf8');
    expect(after).toBe(`${before}vst3: 1beeb215\nversion: 1.0.0\nlatency: 64\n`);
    // The song reads the pin back from the file, and the other insert's
    // file is as it was.
    const lead = loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'lead')!.data;
    expect(lead.inserts[1]).toMatchObject({ plugin: 'Field Fixture', vst3: '1beeb215', version: '1.0.0', latency: 64, params: { Gain: 4.5 } });
    expect(readdirSync(inserts).filter((f) => readFileSync(join(inserts, f), 'utf8').includes('vst3:'))).toHaveLength(1);

    expect(pinProject(loadProject(root), inventory)).toEqual({ edits: [], problems: [] });
    expect(readFileSync(join(root, file), 'utf8')).toBe(after);
  });

  it('pins on the first field check once a scan exists, then checks the pinned file', async () => {
    mkdirSync(join(root, '.field'), { recursive: true });
    writeFileSync(join(root, '.field', 'plugins.json'), JSON.stringify(inventory));
    const result = await check(root);
    expect(result.pinned).toEqual([expect.objectContaining({ file: pluginFile(), identifier: '1beeb215' })]);
    expect(readFileSync(join(root, pluginFile()), 'utf8')).toContain('vst3: 1beeb215\n');
    expect(result.diagnostics.filter((d) => d.severity !== 'warning' && /pin/.test(d.message))).toEqual([]);
  });

  it('names the insert file a scan cannot resolve', () => {
    const outcome = pinProject(loadProject(root), { plugins: [], failed: [] });
    expect(outcome.edits).toEqual([]);
    expect(outcome.problems).toEqual([
      { file: pluginFile(), message: 'no scanned plugin is named "Field Fixture" — field plugins scan after installing it' },
    ]);
  });
});
