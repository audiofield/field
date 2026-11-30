import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMap, isNode, isScalar, parseDocument, type Document, type Pair, type YAMLMap } from 'yaml';
import { generatorName } from '../generators/stem.js';
import type { BuildOutcome } from '../graph/build.js';
import { formatLabel, sharedAssetName } from '../labels.js';
import type { LoadedProject } from '../model/project.js';
import type { InputEntry } from '../schema/index.js';
import { MeterMap, TempoMap } from '../time/tempo.js';
import { plainTime, playsCarried, yamlNames } from './read.js';
import { flicksOf } from './flicks.js';
import { documentText, generatedPlacement, sharedLength, sharedPlacement } from './write.js';

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined);
const map = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

// After a build, each song package's generated parts record the key of
// the render they place, and the package carries that render as
// renders/<key>.wav, so the Field app plays it by its key without
// field-cli (song-packages.md §9.7). A rule's key is its action key,
// which the remote names it by too; a chosen variant is a committed file
// with no action, so its key is its hash. A part placing a shared asset
// carries that asset's committed file the same way, keyed by its hash
// (song-packages.md §9.17). A part this build didn't reach keeps its key
// and its render, and a render no part names goes.
//
// Returns each path the bounce wrote, created, or removed, so `field
// build --watch` can tell its own writes from an edit.
export function bounceRenders(project: LoadedProject, outcomes: BuildOutcome[]): Touched[] {
  const touched: Touched[] = [];
  const byLabel = new Map(outcomes.map((o) => [o.label, o]));
  const sharedAssets = new Map((project.shared?.data.assets ?? []).map((a) => [a.name, a]));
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
        const doc = parseDocument(text);
        if (!isMap(doc.contents)) continue;
        const part = (doc.toJS() ?? {}) as Record<string, unknown>;
        const raw = part['entry'];
        // A render this build didn't make, such as the one a part carries
        // for notes field-cli can't render, stays as the part names it.
        if (part['comp'] !== undefined || raw === null || typeof raw !== 'object' || playsCarried(track.data.instrument, part)) {
          if (typeof part['render'] === 'string') named.add(part['render']);
          continue;
        }
        const kept = typeof part['render'] === 'string' ? part['render'] : undefined;
        const audio = (raw as Record<string, unknown>)['audio'];
        const shared = typeof audio === 'string' ? sharedAssetName(audio) : undefined;
        let entry: InputEntry | undefined;
        let key: string | undefined;
        let bytes: string | undefined;
        if (shared !== undefined) {
          // A shared asset's render is its committed file, keyed by its
          // hash as a chosen variant is, which every build can carry. Its
          // entry is the one the reader read from this part.
          const asset = sharedAssets.get(shared);
          key = asset?.sha256 ?? kept;
          if (asset !== undefined && /\.wav$/i.test(asset.file)) bytes = join(project.root, 'shared', asset.file);
          const file = `tracks/${track.data.name}/parts/${partName}.yaml`;
          const origins = song.package.origins?.get(track.data.name)?.inputs ?? [];
          const at = origins.findIndex((o) => o?.file === file);
          entry = at !== -1 ? track.data.inputs[at] : undefined;
        } else {
          const id = (raw as Record<string, unknown>)['id'];
          const name = typeof id === 'string' ? `${track.data.name}-${id}` : track.data.name;
          entry = entries.get(name);
          const outcome = byLabel.get(formatLabel({ pkg: `${song.pkg}/gen`, name }));
          key = outcome?.outputPath !== undefined ? (outcome.key ?? outcome.sha256) : kept;
          bytes = outcome?.outputPath;
        }
        if (key !== undefined) named.add(key);
        if (bytes !== undefined && key !== undefined) {
          const render = join(dir, 'renders', `${key}.wav`);
          if (!existsSync(render)) {
            if (!existsSync(join(dir, 'renders'))) {
              mkdirSync(join(dir, 'renders'), { recursive: true });
              touched.push({ path: join(dir, 'renders') });
            }
            const tmp = `${render}.tmp-${process.pid}`;
            copyFileSync(bytes, tmp);
            renameSync(tmp, render);
            touched.push({ path: tmp }, { path: render });
          }
        }
        // The render's key, and the place the app plays it, as the song's
        // time now has the entry, set in the file as it stands, so its
        // other keys and its comments stay as they were.
        const placement = (e: InputEntry) =>
          (shared !== undefined ? sharedPlacement(project, e, tempoMap, meterMap, rate, track.data.time === undefined) : generatedPlacement(e, tempoMap, meterMap, rate, track.data.time === undefined));
        // A shared asset's part with no window of its own plays its file to
        // the end, which field-cli reads from the file itself. The length
        // written in the part is the Field app's, kept in step here with
        // the file the shared ledger pins now, in a song whose time was
        // edited as in one whose time wasn't.
        const own = raw as Record<string, unknown>;
        const sharedSpan =
          shared !== undefined && !plain && own['duration'] === undefined && map(own['loop'])['enabled'] !== true
            ? sharedLength(project, audio as string, (num(own['source_offset']) ?? 0) - (num(own['slip']) ?? 0), rate)
            : undefined;
        const owned = entry !== undefined && plain ? PLACED : sharedSpan !== undefined ? ['render', 'duration'] : ['render'];
        const want = {
          ...(key !== undefined ? { render: key } : {}),
          ...(entry !== undefined && plain ? placement(entry) : {}),
          ...(sharedSpan !== undefined ? { duration: flicksOf(sharedSpan, rate) } : {}),
        };
        setOwned(doc, doc.contents, owned, want);
        const next = documentText(doc);
        if (next !== text) {
          const before = statSync(partPath).ctimeMs;
          writeFileSync(partPath, next);
          touched.push({ path: partPath, before });
        }
      }
    }
    const renders = join(dir, 'renders');
    if (!existsSync(renders)) continue;
    for (const file of readdirSync(renders)) {
      if (file.endsWith('.wav') && !named.has(file.slice(0, -'.wav'.length))) {
        rmSync(join(renders, file), { force: true });
        touched.push({ path: join(renders, file) });
      }
    }
  }
  return touched;
}

// A path a bounce touched: absolute, with, for a file it rewrote, the
// time the file last changed before, as its inode's change time in
// milliseconds. A file edited after the build loaded it holds an edit the
// build didn't see, and the bounce keeps that edit, so the watch must
// build it rather than take the write for its own.
export interface Touched {
  path: string;
  before?: number;
}

// The keys a build keeps in a generated part, in the order a new one goes
// in at the top of the file.
const PLACED = ['render', 'anchor', 'bar', 'at', 'duration'];

// Each of `owned` set to its value in `want` or, where `want` has none,
// taken out, in the part's own map. A value that hasn't changed keeps its
// node, a scalar takes its new value in place, and a key the file lacks
// goes in after the owned keys before it, or first, under the comment
// that heads the file. So a build writes only what changed.
function setOwned(doc: Document, part: YAMLMap, owned: string[], want: Record<string, unknown>): void {
  const index = (key: string) => part.items.findIndex((pair) => isScalar(pair.key) && pair.key.value === key);
  // The comment above the file's first key heads the file, so it moves
  // to whichever key is first.
  const headTo = (pair: Pair, from: Pair | undefined) => {
    if (from === undefined || !isScalar(from.key) || !isScalar(pair.key) || !from.key.commentBefore) return;
    pair.key.commentBefore = from.key.commentBefore;
    delete from.key.commentBefore;
  };
  owned.forEach((key, k) => {
    const at = index(key);
    const value = want[key];
    if (value === undefined) {
      if (at === -1) return;
      if (at === 0 && part.items[1] !== undefined) headTo(part.items[1], part.items[0]);
      part.items.splice(at, 1);
      return;
    }
    if (at !== -1) {
      const pair = part.items[at]!;
      const node = pair.value;
      if (JSON.stringify(isNode(node) ? node.toJSON() : node) === JSON.stringify(value)) return;
      if (isScalar(node) && (value === null || typeof value !== 'object')) {
        node.value = value;
        return;
      }
      const next = doc.createNode(value);
      if (isNode(node) && node.comment) next.comment = node.comment;
      if (isNode(node) && node.commentBefore) next.commentBefore = node.commentBefore;
      pair.value = next;
      return;
    }
    const before = owned.slice(0, k).map(index).filter((i) => i !== -1);
    const to = before.length > 0 ? Math.max(...before) + 1 : 0;
    const pair = doc.createPair(key, value);
    if (to === 0) headTo(pair, part.items[0]);
    part.items.splice(to, 0, pair);
  });
}
