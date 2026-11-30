import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { generatorName } from '../generators/stem.js';
import type { BuildOutcome } from '../graph/build.js';
import { formatLabel } from '../labels.js';
import type { LoadedProject } from '../model/project.js';
import { MeterMap, TempoMap } from '../time/tempo.js';
import { plainTime, yamlNames } from './read.js';
import { generatedPlacement, yamlText } from './write.js';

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
    if (song.package === undefined || song.time === undefined) continue;
    const dir = join(project.root, song.dir);
    const songRate = song.song?.data.rate ?? project.manifest?.data.sample_rate ?? 48000;
    // In a song whose time was edited, a part's `at` is its place on its
    // source, which the entry as loaded no longer says, so it stays.
    const plain = plainTime(dir);
    const named = new Set<string>();
    for (const track of song.tracks) {
      const folder = join(dir, 'tracks', track.data.name, 'parts');
      if (!existsSync(folder)) continue;
      const rate = track.data.rate ?? songRate;
      const tempoMap = new TempoMap(track.data.time?.tempo ?? song.time.tempo, rate);
      const meterMap = new MeterMap(track.data.time?.meter ?? song.time.meter);
      // The loaded entries, by the gen node each mints, which the parts
      // name by their entry's id.
      const entries = new Map(
        track.data.inputs
          .filter((e) => e.supercollider !== undefined || e.generative !== undefined || e.notes !== undefined || e.record !== undefined)
          .map((e) => [generatorName(e, track.data.name), e]),
      );
      // As the reader names parts, past dotfiles such as an editor's lock.
      for (const partName of yamlNames(folder)) {
        const partPath = join(folder, `${partName}.yaml`);
        const text = readFileSync(partPath, 'utf8');
        const part = (parseDocument(text).toJS() ?? {}) as Record<string, unknown>;
        const raw = part['entry'];
        if (part['comp'] !== undefined || raw === null || typeof raw !== 'object') {
          if (typeof part['render'] === 'string') named.add(part['render']);
          continue;
        }
        const id = (raw as Record<string, unknown>)['id'];
        const name = typeof id === 'string' ? `${track.data.name}-${id}` : track.data.name;
        const entry = entries.get(name);
        const outcome = byLabel.get(formatLabel({ pkg: `${song.pkg}/gen`, name }));
        const key = outcome?.outputPath !== undefined ? (outcome.key ?? outcome.sha256) : typeof part['render'] === 'string' ? part['render'] : undefined;
        if (key !== undefined) named.add(key);
        if (outcome?.outputPath !== undefined && key !== undefined) {
          const render = join(dir, 'renders', `${key}.wav`);
          if (!existsSync(render)) {
            mkdirSync(join(dir, 'renders'), { recursive: true });
            const tmp = `${render}.tmp-${process.pid}`;
            copyFileSync(outcome.outputPath, tmp);
            renameSync(tmp, render);
          }
        }
        // The render's key, and the place the app plays it, as the song's
        // time now has the entry.
        const { render: _render, anchor: _anchor, bar: _bar, at: _at, duration: _duration, ...rest } = part;
        const next = yamlText({
          ...(key !== undefined ? { render: key } : {}),
          ...(entry !== undefined && plain
            ? generatedPlacement(entry, tempoMap, meterMap, rate)
            : Object.fromEntries(Object.entries({ anchor: _anchor, bar: _bar, at: _at, duration: _duration }).filter(([, v]) => v !== undefined))),
          ...rest,
        });
        if (next !== text) writeFileSync(partPath, next);
      }
    }
    const renders = join(dir, 'renders');
    if (!existsSync(renders)) continue;
    for (const file of readdirSync(renders)) {
      if (file.endsWith('.wav') && !named.has(file.slice(0, -'.wav'.length))) rmSync(join(renders, file), { force: true });
    }
  }
}
