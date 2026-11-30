import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { type Document, isMap, isNode, isScalar, isSeq, parseDocument, Scalar, visit, type YAMLMap } from 'yaml';
import { generatorName, mintsGenerator } from '../generators/stem.js';
import type { LoadedFile, LoadedSong } from '../model/project.js';
import { flicksOf, framesOf } from '../package/flicks.js';
import { LANE_WINDOW, partGrid, yamlNames, type InputOrigin } from '../package/read.js';
import { generatedPlacement } from '../package/write.js';
import { inputEntrySchema, type InputEntry, type Track } from '../schema/index.js';
import { MeterMap, musicalPosition, TempoMap } from '../time/tempo.js';
import { applyMove, applySplit, applyStretch, type EditOutcome } from './ui-edits.js';

// `field ui`'s clip edits on a song package (song-packages.md §9.14). A
// clip there is one of three files: a lane holding field-cli's window on
// its child, a generated part holding its entry, or an audio part placing
// a comp. Each edit runs ui-edits.ts's own arithmetic on the clip as a
// one-entry track file would hold it, then writes the result back into
// the file it came from, in that file's units, and a split writes its
// second half as a file of its own. A clip that isn't exactly one file is
// refused, naming why, rather than guessed at.

export type ClipGesture =
  | { op: 'move'; delta: number }
  | { op: 'split'; offset: number }
  | { op: 'stretch'; edge: 'start' | 'end'; offset: number };

// The files to write, by absolute path, each with its whole new text.
export type ClipOutcome = { ok: true; files: Map<string, string> } | { ok: false; message: string; refresh?: boolean };

export interface PackageClip {
  songDir: string; // absolute
  song: LoadedSong;
  owner: LoadedFile<Track>;
  index: number;
  origin: InputOrigin | undefined;
  // The owner's tempo and meter at the session's rate, which the view
  // measured the gesture by.
  clock: { tempo: TempoMap; meter: MeterMap };
  rate: number; // the session's
}

const refuse = (message: string): ClipOutcome => ({ ok: false, message: `not written: ${message}` });

export function editPackageClip(clip: PackageClip, gesture: ClipGesture): ClipOutcome {
  const entry = clip.owner.data.inputs[clip.index];
  if (entry === undefined) return { ok: false, message: `no input ${clip.index} — refreshed`, refresh: true };
  const { origin } = clip;
  if (origin === undefined) {
    return refuse(
      entry.track !== undefined
        ? `${entry.track} plays on the output with no lane file of its own, which the UI doesn't write yet`
        : `input ${clip.index} has no file of its own in the song package`,
    );
  }
  if (origin.kind === 'none') return refuse(`${origin.file} ${origin.why}, and the UI edits a part only where it plays as one clip`);

  // The edges that read the source again, a split's cut and a front trim,
  // refuse what they refuse in a track file: a loop, which tiles from its
  // window's start, and a source at another rate, whose samples the
  // session's don't count.
  const front = gesture.op === 'split' || (gesture.op === 'stretch' && gesture.edge === 'start');
  const verb = gesture.op === 'split' ? 'split' : 'trimmed';
  if (front && entry.loop !== undefined) {
    return gesture.op === 'split'
      ? { ok: false, message: 'a looped clip cannot be split — remove the loop first' }
      : { ok: false, message: 'a looped clip cannot be trimmed at the front — remove the loop first' };
  }
  const placed = entry.track !== undefined ? clip.song.tracks.find((t) => t.data.name === entry.track) : undefined;
  if (front && placed?.data.rate !== undefined && placed.data.rate !== clip.rate) {
    return { ok: false, message: `a cross-rate track cannot be ${verb} yet` };
  }
  // A part's frames are its own track's, as a generated entry's samples
  // and its render's are, which the view's samples count only at the
  // session's rate.
  if ((origin.kind === 'part' || origin.kind === 'generated') && clip.owner.data.rate !== undefined && clip.owner.data.rate !== clip.rate) {
    return { ok: false, message: "a cross-rate track's clips cannot be moved, split, or trimmed yet" };
  }
  if (origin.kind === 'lane') return editLane(clip, entry, origin.file, gesture);
  if (origin.kind === 'generated') return editGenerated(clip, entry, origin.file, gesture);
  return editPart(clip, origin, gesture);
}

// The gesture on one entry of a track file's text.
function run(raw: string, parsed: InputEntry, gesture: ClipGesture, { tempo, meter }: PackageClip['clock']): EditOutcome {
  if (gesture.op === 'move') return applyMove(raw, 0, parsed, gesture.delta, tempo, meter);
  if (gesture.op === 'split') return applySplit(raw, 0, parsed, gesture.offset, tempo, meter);
  return applyStretch(raw, 0, parsed, gesture.edge, gesture.offset, tempo, meter);
}

// A one-entry track file holding `entry`, each of its keys the node it
// was spelled as, so the edit keeps a musical array an array.
function trackText(entry: YAMLMap): string {
  const doc = parseDocument('inputs: []');
  doc.addIn(['inputs'], entry);
  return doc.toString();
}

// The entries an edit's text holds, as nodes.
function editedEntries(text: string): YAMLMap[] {
  const items = (parseDocument(text).get('inputs', true) as { items: unknown[] }).items;
  return items.filter((item): item is YAMLMap => isMap(item));
}

// A key set from a node of another document: a scalar over a scalar takes
// only its value, so a comment on the line stays, and anything else takes
// the node, a list of scalars on one line as the app writes it.
function setFrom(doc: Document, key: string, node: unknown): void {
  const old = doc.get(key, true);
  if (isScalar(old) && isScalar(node)) {
    old.value = node.value;
    return;
  }
  if (isSeq(node) && node.items.every(isScalar)) node.flow = true;
  doc.set(key, isNode(node) ? node.clone() : node);
}

function setValue(doc: Document, key: string, value: unknown): void {
  const old = doc.get(key, true);
  if (isScalar(old) && (value === null || typeof value !== 'object')) old.value = value;
  else {
    const node = doc.createNode(value);
    if (isSeq(node)) node.flow = true;
    doc.set(key, node);
  }
}

// A package file's text, as edit.ts writes one, with a list of scalars on
// one line unpadded, `[9, 2]`, as the app writes it.
function fileText(doc: Document): string {
  const copy = doc.clone();
  const lists = new Map<string, string>();
  visit(copy, {
    Seq(_, seq) {
      if (seq.flow !== true || seq.items.length === 0 || !seq.items.every(isScalar)) return undefined;
      const token = `list-${randomUUID()}`;
      lists.set(token, `[${seq.items.map((item) => String((item as Scalar).value)).join(', ')}]`);
      const scalar = new Scalar(token);
      if (seq.comment != null) scalar.comment = seq.comment;
      return scalar;
    },
  });
  let text = copy.toString({ lineWidth: 0 });
  for (const [token, list] of lists) text = text.replace(token, list);
  return text;
}

// A lane: field-cli's window on its child, in the lane file's own keys,
// beside the app's level and pan. A split's second half is a lane file of
// its own, `<child>.<n>.yaml`, saying `track: <child>`, with the first's
// level, pan, and place.
function editLane(clip: PackageClip, entry: InputEntry, file: string, gesture: ClipGesture): ClipOutcome {
  const path = join(clip.songDir, file);
  const lane = parseDocument(readFileSync(path, 'utf8'));
  const original = lane.clone();
  const item = parseDocument(`track: ${entry.track}`).contents as YAMLMap;
  for (const key of LANE_WINDOW) {
    const node = lane.get(key, true);
    if (node !== undefined) item.set(key, isNode(node) ? node.clone() : node);
  }
  const result = run(trackText(item), entry, gesture, clip.clock);
  if (!result.ok) return result;
  const [first, second] = editedEntries(result.text);
  const window = (doc: Document, from: YAMLMap) => {
    for (const key of LANE_WINDOW) {
      const node = from.get(key, true);
      if (node === undefined) doc.delete(key);
      else setFrom(doc, key, node);
    }
  };
  window(lane, first!);
  const files = new Map([[path, fileText(lane)]]);
  if (second !== undefined) {
    window(original, second);
    original.delete('track');
    (original.contents as YAMLMap).items.unshift(original.createPair('track', entry.track));
    const folder = dirname(path);
    let n = 2;
    while (existsSync(join(folder, `${entry.track}.${n}.yaml`))) n++;
    files.set(join(folder, `${entry.track}.${n}.yaml`), fileText(original));
  }
  return { ok: true, files };
}

// A generated part: its entry, edited as a track file's, and the place
// the Field app plays its render, from the edited entry, as a build keeps
// it in step. A split's second half is a part of its own holding the rest
// of the entry under an id of its own, since each generator entry needs a
// name for its render. A generation or a recording goes by its name, and
// its second half would have no takes, so neither splits.
function editGenerated(clip: PackageClip, entry: InputEntry, file: string, gesture: ClipGesture): ClipOutcome {
  if (gesture.op === 'split' && (entry.generative !== undefined || entry.record !== undefined)) {
    return refuse(
      `${file} holds a ${entry.generative !== undefined ? 'generative:' : 'record:'} entry, whose takes go by its name, ` +
        'so its second half would have none',
    );
  }
  const path = join(clip.songDir, file);
  const part = parseDocument(readFileSync(path, 'utf8'));
  const original = part.clone();
  const node = part.get('entry', true);
  if (!isMap(node)) return { ok: false, message: `no input ${clip.index} — refreshed`, refresh: true };
  const result = run(trackText(node.clone() as YAMLMap), entry, gesture, clip.clock);
  if (!result.ok) return result;
  const [first, second] = editedEntries(result.text);
  const place = (doc: Document, edited: YAMLMap): ClipOutcome | undefined => {
    const parsed = tickEntry(edited, clip.clock.meter);
    if (parsed === undefined) return refuse(`${file}'s edited entry doesn't resolve`);
    doc.set('entry', edited);
    const rate = clip.owner.data.rate ?? clip.song.song?.data.rate ?? clip.rate;
    const time = clip.song.time;
    const tempo = new TempoMap(clip.owner.data.time?.tempo ?? time?.tempo ?? [{ at: 0, bpm: 120 }], rate);
    const meter = new MeterMap(clip.owner.data.time?.meter ?? time?.meter ?? [{ at: 0, numerator: 4, denominator: 4 }]);
    const placement = generatedPlacement(parsed, tempo, meter, rate, clip.owner.data.time === undefined);
    for (const key of ['anchor', 'bar', 'at', 'duration']) {
      if (placement[key] === undefined) doc.delete(key);
      else setValue(doc, key, placement[key]);
    }
    return undefined;
  };
  const refused = place(part, first!);
  if (refused !== undefined) return refused;
  const files = new Map([[path, fileText(part)]]);
  if (second !== undefined) {
    const ids = new Set(clip.owner.data.inputs.flatMap((e) => (e.id !== undefined ? [e.id] : [])));
    const tracks = new Set(clip.song.tracks.map((t) => t.data.name));
    const base = entry.id ?? 'part';
    let n = 2;
    while (ids.has(`${base}-${n}`) || tracks.has(`${clip.owner.data.name}-${base}-${n}`)) n++;
    second.delete('id');
    second.items.unshift(original.createPair('id', `${base}-${n}`));
    const placedAgain = place(original, second);
    if (placedAgain !== undefined) return placedAgain;
    original.delete('relocated');
    const name = generatorName({ ...entry, id: `${base}-${n}` }, clip.owner.data.name);
    files.set(join(dirname(path), `${freshPartId(clip.songDir, name)}.yaml`), fileText(original));
  }
  return { ok: true, files };
}

// An entry as the model holds it, its musical arrays in ticks, for the
// writer's placement of its render.
function tickEntry(node: YAMLMap, meter: MeterMap): InputEntry | undefined {
  const parsed = inputEntrySchema.safeParse(node.toJSON());
  if (!parsed.success || !mintsGenerator(parsed.data as InputEntry)) return undefined;
  const e = parsed.data;
  try {
    const at = Array.isArray(e.at) ? meter.positionTicks(e.at[0]!, e.at[1], e.at[2]) : e.at;
    const duration = Array.isArray(e.duration) ? meter.spanTicks(at, e.duration) : e.duration;
    return { ...e, at, duration, loop: undefined };
  } catch {
    return undefined;
  }
}

// An audio part: its window on the song in flicks, where it reads its
// comp from, and its fades in samples. The arithmetic runs on it as an
// absolute entry in frames at its track's rate, from where the reader
// placed it, and each changed edge is written back in flicks, so the part
// reads back at the frame the edit put it on. A part placed by its bar
// lands on the nearest tick, and its `bar` is set from where it lands,
// with `at` kept in step, as song-packages.md §9.8 places such a part.
function editPart(clip: PackageClip, origin: Extract<InputOrigin, { kind: 'part' }>, gesture: ClipGesture): ClipOutcome {
  const path = join(clip.songDir, origin.file);
  const part = parseDocument(readFileSync(path, 'utf8'));
  const original = part.clone();
  const data = (part.toJS() ?? {}) as Record<string, unknown>;
  const rate = clip.rate;
  const grid = partGrid(clip.songDir, clip.song.time!);
  const int = (v: unknown) => (Number.isSafeInteger(v) ? (v as number) : 0);
  const fadeIn = Math.max(0, int(data['fade_in']));
  const fadeOut = Math.max(0, int(data['fade_out']));
  const start = origin.at + origin.slip;

  // A bar, as the grid counts it, and back to flicks on the song.
  const barAt = (frames: number): number[] =>
    musicalPosition(grid.meter, Math.round(grid.tempo.samplesToTicks(flicksOf(Math.max(0, frames), rate))));
  const barFlicks = (bar: number[]) => Math.round(grid.tempo.ticksToSamples(grid.meter.positionTicks(bar[0]!, bar[1] ?? 1, bar[2] ?? 1)));
  // Where an edge measured from the window's start lands, on a bar part's
  // grid, measured the same way.
  const snap = (offset: number) => (origin.bar ? framesOf(barFlicks(barAt(start + offset - origin.slip)), rate) + origin.slip - start : offset);
  const snapped: ClipGesture =
    gesture.op === 'move'
      ? { op: 'move', delta: snap(gesture.delta) }
      : gesture.op === 'split'
        ? { op: 'split', offset: snap(gesture.offset) }
        : gesture.edge === 'start'
          ? { ...gesture, offset: snap(gesture.offset) }
          : gesture;

  const window = {
    audio: 'part',
    anchor: 'absolute',
    at: start,
    ...(origin.duration !== undefined ? { duration: origin.duration } : {}),
    source_offset: origin.sourceOffset,
    fade_in: fadeIn,
    fade_out: fadeOut,
  };
  const parsed = inputEntrySchema.safeParse(window);
  if (!parsed.success) return refuse(`${origin.file} reads its comp from before the comp starts`);
  const item = parseDocument(JSON.stringify(window)).contents as YAMLMap;
  const result = run(trackText(item), parsed.data as InputEntry, snapped, clip.clock);
  if (!result.ok) return result;
  const [first, second] = editedEntries(result.text).map((node) => node.toJSON() as Record<string, number | undefined>);

  // Where the reader places the part now, in flicks on the song.
  const bar = Array.isArray(data['bar']) ? (data['bar'] as number[]) : undefined;
  const onSong = origin.bar && bar !== undefined ? barFlicks(bar) : int(data['at']) - grid.sourceStart;
  // Where a half is placed, as flicks on the song, from its start to its
  // end, open where it has no length.
  const place = (doc: Document, edited: Record<string, number | undefined>): { from: number; end: number } => {
    const at = (edited['at'] ?? 0) - origin.slip;
    let from = onSong;
    if (at !== origin.at) {
      if (origin.bar) {
        const landed = barAt(at);
        from = barFlicks(landed);
        setValue(doc, 'bar', landed);
      } else {
        from = flicksOf(at, rate);
      }
      if (from + grid.sourceStart === 0) doc.delete('at');
      else setValue(doc, 'at', from + grid.sourceStart);
    }
    const duration = edited['duration'];
    const length = duration === undefined ? undefined : flicksOf(framesOf(from, rate) + duration, rate) - from;
    if (length === undefined) doc.delete('duration');
    else setValue(doc, 'duration', length);
    const read = edited['source_offset'] ?? 0;
    if (read !== origin.sourceOffset) {
      if (read === 0) doc.delete('source_offset');
      else setValue(doc, 'source_offset', flicksOf(read, rate));
    }
    for (const [key, was] of [['fade_in', fadeIn], ['fade_out', fadeOut]] as const) {
      const fade = edited[key] ?? 0;
      if (fade === was) continue;
      if (fade === 0) doc.delete(key);
      else setValue(doc, key, fade);
    }
    return { from, end: length === undefined ? Infinity : from + length };
  };
  // The ranges where the part is chosen over the parts raised above it
  // follow its window, on its source like its `at`: a move moves them, a
  // split gives each half those inside its own window, and a trim keeps
  // those inside what's left. A range the first half kept past the cut
  // would choose it where it no longer plays, so the parts above it would
  // play there instead of the second half.
  // The ranges are where the part plays, its slip and all, so each half's
  // are cut to its window moved by the slip, which no edit changes.
  const ss = grid.sourceStart + int(data['slip']);
  const placed = place(part, first!);
  if (gesture.op === 'move') setOver(part, placed.from - onSong, -Infinity, Infinity);
  else setOver(part, 0, placed.from + ss, placed.end + ss);
  const files = new Map([[path, fileText(part)]]);
  if (second !== undefined) {
    // A part of its own, placing the same comp, raised where the first is,
    // so it plays over and under what the first does.
    const half = place(original, second);
    setOver(original, 0, half.from + ss, half.end + ss);
    original.delete('relocated');
    files.set(join(dirname(path), `${freshPartId(clip.songDir, basename(path, '.yaml'))}.yaml`), fileText(original));
  }
  return { ok: true, files };
}

// A part's `over` ranges, each on its source in flicks, moved by `shift`
// and cut to [lo, hi), each value set on its own node so the file keeps
// its spelling, and a range left empty dropped.
function setOver(doc: Document, shift: number, lo: number, hi: number): void {
  const seq = doc.get('over', true);
  if (!isSeq(seq)) return;
  seq.items = seq.items.filter((item) => {
    if (!isMap(item)) return true;
    const from = item.get('from', true);
    const to = item.get('to', true);
    if (!isScalar(from) || !isScalar(to) || !Number.isSafeInteger(from.value) || !Number.isSafeInteger(to.value)) return true;
    const a = Math.max(lo, (from.value as number) + shift);
    const b = Math.min(hi, (to.value as number) + shift);
    if (a >= b) return false;
    from.value = a;
    to.value = b;
    return true;
  });
  if (seq.items.length === 0) doc.delete('over');
}

// A part id no part, comp, or erasure in the song holds: part ids are one
// namespace across a song's tracks, an erasure names the id it erases, and
// field-cli names a comp for its part.
function freshPartId(songDir: string, base: string): string {
  const taken = new Set(yamlNames(join(songDir, 'comps')));
  const tracks = join(songDir, 'tracks');
  for (const track of existsSync(tracks) ? readdirSync(tracks, { withFileTypes: true }) : []) {
    if (track.isDirectory()) for (const id of yamlNames(join(tracks, track.name, 'parts'))) taken.add(id);
  }
  for (const id of yamlNames(join(songDir, 'part-deletions'))) {
    const erased = (parseDocument(readFileSync(join(songDir, 'part-deletions', `${id}.yaml`), 'utf8')).toJS() ?? {}) as Record<string, unknown>;
    if (typeof erased['part'] === 'string') taken.add(erased['part']);
  }
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
