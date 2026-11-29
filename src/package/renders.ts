import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { generatorName } from '../generators/stem.js';
import type { BuildOutcome } from '../graph/build.js';
import { formatLabel } from '../labels.js';
import type { LoadedProject } from '../model/project.js';
import { yamlText } from './write.js';

// After a build, each song package's generated parts record the key of
// the render they place, and the package carries that render as
// renders/<key>.wav, so the Field app plays it by its key without
// field-cli (song-packages.md §9.7). A rule's key is its action key,
// which the remote names it by too; a chosen variant is a committed file
// with no action, so its key is its hash. A part this build didn't reach
// keeps its key and its render, and a render no part names goes.
export function bounceRenders(project: LoadedProject, outcomes: BuildOutcome[]): void {
  const byLabel = new Map(outcomes.map((o) => [o.label, o]));
  for (const song of project.songs) {
    if (song.package === undefined) continue;
    const dir = join(project.root, song.dir);
    const named = new Set<string>();
    for (const track of song.tracks) {
      for (const entry of track.data.inputs) {
        if (entry.supercollider === undefined && entry.generative === undefined && entry.notes === undefined) continue;
        const name = generatorName(entry, track.data.name);
        const partPath = join(dir, 'tracks', track.data.name, 'parts', `${name}.yaml`);
        if (!existsSync(partPath)) continue;
        const part = (parseDocument(readFileSync(partPath, 'utf8')).toJS() ?? {}) as Record<string, unknown>;
        const outcome = byLabel.get(formatLabel({ pkg: `${song.pkg}/gen`, name }));
        const key = outcome?.outputPath !== undefined ? (outcome.key ?? outcome.sha256) : undefined;
        if (key === undefined) {
          if (typeof part['render'] === 'string') named.add(part['render']);
          continue;
        }
        named.add(key);
        const render = join(dir, 'renders', `${key}.wav`);
        if (!existsSync(render)) {
          mkdirSync(join(dir, 'renders'), { recursive: true });
          const tmp = `${render}.tmp-${process.pid}`;
          copyFileSync(outcome!.outputPath!, tmp);
          renameSync(tmp, render);
        }
        if (part['render'] !== key) {
          const { render: _old, ...rest } = part;
          writeFileSync(partPath, yamlText({ render: key, ...rest }));
        }
      }
    }
    const renders = join(dir, 'renders');
    if (!existsSync(renders)) continue;
    for (const file of readdirSync(renders)) {
      if (file.endsWith('.wav') && !named.has(file.slice(0, -'.wav'.length))) rmSync(join(renders, file), { force: true });
    }
  }
}
