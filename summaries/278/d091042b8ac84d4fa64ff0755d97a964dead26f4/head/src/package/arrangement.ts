// What a track of a song package plays, as the windows of audio that
// Field places. A track plays its parts; a part places a comp on a
// source, and a comp places audio and other parts in its own time. Where
// parts or a comp's children overlap, one plays: the part raised last on
// the track, and in a comp the child listed last, unless a pick names
// another or silence. This lowers the tree to pieces of files in song
// frames, resolves what plays in each stretch of frames, and turns each
// run of one take into a placement, with the app's short fade at each
// seam.

export interface Loop {
  every: number; // the child's units: file frames for audio, comp frames for a comp
  duration?: number | undefined;
  phase: number;
  fade: number;
}

// One placement, in frames at the track's rate except where noted.
export interface Placement {
  id: string; // what a pick names: the audio id, or a nested part's id
  at: number;
  duration?: number | undefined;
  slip: number;
  gainDb: number;
  muted: boolean;
  loop?: Loop | undefined;
  // Where the window starts in the child: file frames of the audio, or
  // frames of the comp's own time.
  sourceOffset: number;
  child: { audio: string } | { comp: string };
}

export interface Pick {
  from: number;
  to: number;
  id?: string | undefined;
}

export interface Comp {
  children: Placement[]; // lowest first
  picks: Pick[];
}

export interface Audio {
  frames: number; // the file's length, at the track's rate
  isImport: boolean;
}

interface Span {
  lo: number;
  hi: number;
}

const clip = (a: Span, b: Span): Span => ({ lo: Math.max(a.lo, b.lo), hi: Math.min(a.hi, b.hi) });
const empty = (s: Span) => s.hi <= s.lo;

// A piece of one file that may sound at song frames [lo, hi), reading file
// frame f − shift at song frame f.
interface PieceNode {
  kind: 'piece';
  id: string;
  part: string; // the track's part it plays under
  lo: number;
  hi: number;
  audio: string;
  shift: number;
  gainDb: number;
  muted: boolean;
  loop?: string | undefined; // the looped placement it repeats under
}

// A loop's gap: silence that hides what lies under it.
interface SilenceNode {
  kind: 'silence';
  id: string;
  part: string; // the track's part it hides under
  lo: number;
  hi: number;
}

interface CompNode {
  kind: 'comp';
  id: string;
  lo: number;
  hi: number;
  children: Node[];
  picks: Pick[]; // in song frames
}

type Node = PieceNode | SilenceNode | CompNode;

export interface Lowering {
  comps: ReadonlyMap<string, Comp>;
  audio: ReadonlyMap<string, Audio>;
  // A comp or audio the tree names that isn't there, which the app waits
  // for, playing nothing of the part that reaches it.
  missing: Set<string>;
  // Placements whose loop repeats past what the app plays, which plays
  // only their first repetitions here.
  capped: Set<string>;
  // Where each looped placement's repetitions begin and end, in song
  // frames, by the placement: with the loop's fade, which a seam there
  // crossfades for, or, for a loop with no fade, as a seam its repetitions
  // join at with none. A seam follows a loop only where that loop plays on
  // one side of it, so a loop another part hides changes nothing heard.
  loopSeams?: Map<number, Map<string, number>>;
  loopJoins?: Map<number, Set<string>>;
  loops?: number; // looped placements expanded so far, which number each
  // Where a part was chosen to play and plays nothing, in song frames, by
  // the track's part that chose it: a muted part, or a loop's gap. What it
  // hides stays hidden, which a caller resolving more than one lowering
  // needs to know.
  silent?: { part: string; lo: number; hi: number }[];
}

// The most repetitions one placement plays, as the app counts them; past
// it the app takes the part for a broken one.
export const MAX_REPETITIONS = 4096;

// The end of a comp's content in its own frames: the furthest end of its
// children's windows, before their slips.
function extent(comp: Comp, low: Lowering, seen: Set<string>): number {
  let end = 0;
  for (const p of comp.children) {
    const duration = windowLength(p, low, seen);
    if (duration !== undefined) end = Math.max(end, p.at + duration);
  }
  return end;
}

// A placement's length in frames: its own duration, or what it reaches of
// its audio or its comp, or undefined where that isn't in the song.
export function windowLength(p: Placement, low: Lowering, seen: Set<string> = new Set()): number | undefined {
  if (p.duration !== undefined) return p.duration;
  if ('audio' in p.child) return low.audio.get(p.child.audio)?.frames;
  const comp = low.comps.get(p.child.comp);
  if (comp === undefined || seen.has(p.child.comp)) return undefined;
  return Math.max(0, extent(comp, low, new Set([...seen, p.child.comp])) - p.sourceOffset);
}

// Every repetition of a placement: where it starts past `at`, and how many
// frames of it play before its slot's gap.
function repetitions(p: Placement, duration: number, low: Lowering): { start: number; length: number; slot: number }[] {
  if (p.loop === undefined) return [{ start: 0, length: duration, slot: duration }];
  const { every, phase } = p.loop;
  const wanted = Math.ceil((duration + phase) / every);
  if (wanted > MAX_REPETITIONS) low.capped.add(p.id);
  const count = Math.min(MAX_REPETITIONS, wanted);
  const reps = [];
  for (let k = 0; k < count; k++) {
    const start = k * every - phase;
    const slot = Math.min(every, duration - start);
    reps.push({ start, length: Math.min(p.loop.duration ?? every, slot), slot });
  }
  return reps;
}

// A stretch of song time a part's source plays in: source frame x plays
// at song frame x + shift, for song frames [lo, hi).
export interface SongSpan {
  shift: number;
  lo: number;
  hi: number;
}

// A part as one span plays it: moved by the span's shift and cut to it
// before any slip. A start cut advances where the window reads its comp,
// or a looped part's phase, and a part the span doesn't play is gone.
function inSpan(p: Placement, span: SongSpan, low: Lowering): Placement | undefined {
  const at = p.at + span.shift;
  const duration = windowLength(p, low);
  if (duration === undefined) return { ...p, at };
  const lo = Math.max(span.lo, at);
  const hi = Math.min(span.hi, at + duration);
  if (hi <= lo) return undefined;
  const cut = lo - at;
  if (cut === 0 && hi === at + duration) return { ...p, at };
  return {
    ...p,
    at: lo,
    duration: hi - lo,
    ...(p.loop !== undefined
      ? { loop: { ...p.loop, phase: (p.loop.phase + cut) % p.loop.every } }
      : { sourceOffset: p.sourceOffset + cut }),
  };
}

function expand(
  p: Placement,
  part: string,
  shift: number,
  visible: Span,
  gainDb: number,
  muted: boolean,
  low: Lowering,
  path: Set<string>,
  loop?: string,
): Node[] {
  const duration = windowLength(p, low);
  // Each looped placement as the tree expands it is a loop of its own, even
  // where two comps place one take at one frame, so one's seams never
  // stand for the other's.
  const under = p.loop !== undefined ? `${p.id}#${(low.loops = (low.loops ?? 0) + 1)}` : loop;
  if (duration === undefined) {
    low.missing.add('audio' in p.child ? p.child.audio : p.child.comp);
    return [];
  }
  const window: Span = { lo: shift + p.at, hi: shift + p.at + duration };
  const nodes: Node[] = [];
  for (const rep of repetitions(p, duration, low)) {
    const from = shift + p.at + rep.start;
    // A loop's edges, each repetition's start, end, and slot end, where the
    // listener hears them, as the app marks them.
    if (p.loop !== undefined) {
      const slotEnd = Math.min(window.hi, from + p.loop.every);
      for (const edge of [Math.max(window.lo, from), Math.min(window.hi, from + rep.length), slotEnd]) {
        if ((edge >= visible.lo && edge < visible.hi) || edge === visible.hi) {
          const at = edge + p.slip;
          if (p.loop.fade > 0) low.loopSeams?.set(at, new Map(low.loopSeams.get(at)).set(under!, p.loop.fade));
          else low.loopJoins?.set(at, new Set(low.loopJoins.get(at)).add(under!));
        }
      }
    }
    const sits = clip(clip({ lo: from, hi: from + rep.length }, visible), window);
    const seen = clip({ lo: sits.lo + p.slip, hi: sits.hi + p.slip }, { lo: 0, hi: Infinity });
    const gap = clip(clip({ lo: from + rep.length, hi: from + rep.slot }, visible), window);
    if (!empty(gap)) {
      const heard = clip({ lo: gap.lo + p.slip, hi: gap.hi + p.slip }, { lo: 0, hi: Infinity });
      if (!empty(heard)) nodes.push({ kind: 'silence', id: p.id, part, ...heard });
    }
    if (empty(seen)) continue;
    const childShift = from + p.slip - p.sourceOffset;
    const level = gainDb + p.gainDb;
    if ('audio' in p.child) {
      if (!low.audio.has(p.child.audio)) {
        low.missing.add(p.child.audio);
        continue;
      }
      nodes.push({ kind: 'piece', id: p.id, part, ...seen, audio: p.child.audio, shift: childShift, gainDb: level, muted: muted || p.muted, loop: under });
      continue;
    }
    const comp = low.comps.get(p.child.comp);
    if (comp === undefined || path.has(p.child.comp)) {
      low.missing.add(p.child.comp);
      continue;
    }
    const inner = new Set([...path, p.child.comp]);
    nodes.push({
      kind: 'comp',
      id: p.id,
      ...seen,
      children: comp.children.flatMap((c) => expand(c, part, childShift, seen, level, muted || p.muted, low, inner, under)),
      picks: comp.picks.map((pick) => ({ ...pick, from: pick.from + childShift, to: pick.to + childShift })),
    });
  }
  return nodes;
}

type Heard = PieceNode | SilenceNode | 'silence' | undefined;

function covers(node: Node, f: number): Heard {
  if (f < node.lo || f >= node.hi) return undefined;
  if (node.kind === 'piece') return node;
  if (node.kind === 'silence') return node;
  return resolve(node, f);
}

function resolve(comp: CompNode, f: number): Heard {
  const pick = comp.picks.find((p) => p.from <= f && f < p.to);
  if (pick !== undefined) {
    if (pick.id === undefined) {
      return comp.children.some((c) => covers(c, f) !== undefined) ? 'silence' : undefined;
    }
    for (let i = comp.children.length - 1; i >= 0; i--) {
      const child = comp.children[i]!;
      if (child.id !== pick.id) continue;
      const heard = covers(child, f);
      if (heard !== undefined) return heard;
    }
  }
  for (let i = comp.children.length - 1; i >= 0; i--) {
    const heard = covers(comp.children[i]!, f);
    if (heard !== undefined) return heard;
  }
  return undefined;
}

function edges(node: Node, into: Set<number>): void {
  into.add(node.lo);
  into.add(node.hi);
  if (node.kind !== 'comp') return;
  for (const p of node.picks) {
    into.add(p.from);
    into.add(p.to);
  }
  for (const c of node.children) edges(c, into);
}

// One run of one take: the frames it plays, and the piece it plays from.
interface Run {
  lo: number;
  hi: number;
  piece?: PieceNode | undefined;
}

// Whether one file plays on across a seam at one alignment and level, which
// the app plays as one take, with no fade.
const playsOn = (a: PieceNode | undefined, b: PieceNode | undefined): boolean =>
  a !== undefined && b !== undefined && a.audio === b.audio && a.shift === b.shift && a.gainDb === b.gainDb && a.muted === b.muted;

// Whether two runs are one window: one take playing on under one part. A
// run that plays on into another part's stays a window of its own, so each
// part's own fades reach only the audio it plays.
const sameTake = (a: PieceNode | undefined, b: PieceNode | undefined): boolean =>
  a === b || (playsOn(a, b) && a!.part === b!.part);

// A window of one file that a track places: song frames [at, at +
// duration), reading the file from `fileOffset`, with linear fades.
export interface Window {
  audio: string;
  part: string; // the track's part it plays under
  at: number;
  duration: number;
  fileOffset: number;
  gainDb: number;
  fadeIn: number;
  fadeOut: number;
}

// The track's root: its parts, lowest first, each placing its comp at
// its own `at` in song frames, and the picks its parts' `over` ranges
// make. `fadeFrames` is the app's default seam fade, 5 ms at the rate.
// `spansOf` says where each part's source plays in the song: once from
// its start in a song of one segment, and once for each stretch that plays
// it in a song of several. Each part's window is cut to each span before
// its slip moves it, as the app lowers a part: the slip then moves the
// window's audio as it would any part's.
export function playedWindows(
  parts: Placement[],
  rootPicks: Pick[],
  low: Lowering,
  fadeFrames: number,
  spansOf: (p: Placement) => SongSpan[] = () => [{ shift: 0, lo: 0, hi: Infinity }],
): Window[] {
  const root: CompNode = {
    kind: 'comp',
    id: '',
    lo: 0,
    hi: Infinity,
    children: parts
      .flatMap((p) => spansOf(p).map((span) => inSpan(p, span, low)))
      .filter((p): p is Placement => p !== undefined)
      .flatMap((p) => expand(p, p.id, 0, { lo: 0, hi: Infinity }, 0, false, low, new Set())),
    picks: rootPicks,
  };
  const cuts = new Set<number>([0]);
  for (const c of root.children) edges(c, cuts);
  for (const p of rootPicks) {
    cuts.add(p.from);
    cuts.add(p.to);
  }
  const points = [...cuts].filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);

  const runs: Run[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const lo = points[i]!;
    const hi = points[i + 1]!;
    const heard = resolve(root, lo);
    const piece = typeof heard === 'object' && heard.kind === 'piece' && !heard.muted ? heard : undefined;
    if (typeof heard === 'object' && piece === undefined) low.silent?.push({ part: heard.part, lo, hi });
    const last = runs[runs.length - 1];
    if (last !== undefined && last.hi === lo && sameTake(last.piece, piece)) last.hi = hi;
    else runs.push({ lo, hi, piece });
  }

  const fadeOf = (r: Run) => Math.ceil(Math.min(fadeFrames, (r.hi - r.lo) / 2));
  const windows = new Map<Run, Window>();
  for (const r of runs) {
    if (r.piece === undefined) continue;
    windows.set(r, {
      audio: r.piece.audio,
      part: r.piece.part,
      at: r.lo,
      duration: r.hi - r.lo,
      fileOffset: r.lo - r.piece.shift,
      gainDb: r.piece.gainDb,
      fadeIn: 0,
      fadeOut: 0,
    });
  }
  // The fade of a loop that plays on one side of a seam and marks it.
  const loopFadeAt = (at: number, ...pieces: (PieceNode | undefined)[]): number | undefined => {
    const seams = low.loopSeams?.get(at);
    for (const piece of pieces) if (piece?.loop !== undefined && seams?.has(piece.loop)) return seams.get(piece.loop);
    return undefined;
  };
  // An import never fades out where its own audio ends, so a lone import
  // plays its file sample for sample.
  const endsOwnImport = (r: Run) => {
    const audio = low.audio.get(r.piece!.audio)!;
    return audio.isImport && r.hi - r.piece!.shift >= audio.frames;
  };
  for (let i = 0; i < runs.length; i++) {
    const a = runs[i]!;
    const b = runs[i + 1];
    const wa = windows.get(a);
    const wb = b !== undefined ? windows.get(b) : undefined;
    if (b === undefined || b.lo !== a.hi) {
      if (wa !== undefined && (!endsOwnImport(a) || a.piece!.loop !== undefined)) wa.fadeOut = fadeOf(a);
      if (wb !== undefined && b!.lo > 0) wb.fadeIn = fadeOf(b!);
      continue;
    }
    // One file playing on into another part's run: no seam to fade.
    if (playsOn(a.piece, b.piece)) continue;
    if (wa !== undefined && wb !== undefined) {
      // A loop's own seam with a fade crossfades for the fade, or as much
      // of it as half the next run and the rest of A's file allow, A
      // reading on into its file.
      const loopFade = loopFadeAt(a.hi, a.piece, b.piece);
      if (loopFade !== undefined) {
        const rest = low.audio.get(a.piece!.audio)!.frames - (a.hi - a.piece!.shift);
        const n = Math.min(loopFade, Math.floor((b.hi - b.lo) / 2), rest);
        if (n > 0) {
          wa.duration += n;
          wa.fadeOut = n;
          wb.fadeIn = n;
          continue;
        }
      }
      // A loop with no fade joins its repetitions as one take.
      const joins = low.loopJoins?.get(a.hi);
      if (a.piece!.loop !== undefined && a.piece!.loop === b.piece!.loop && joins?.has(a.piece!.loop)) continue;
    }
    if (wa !== undefined && wb !== undefined) {
      // The crossfade lies inside B's run where A has audio past the seam,
      // else inside A's where B has audio before it, each side reading on
      // into its own take.
      if (a.piece!.hi > a.hi) {
        const n = Math.min(fadeOf(b), a.piece!.hi - a.hi);
        wa.duration += n;
        wa.fadeOut = n;
        wb.fadeIn = n;
        continue;
      }
      if (b.piece!.lo < b.lo) {
        const n = Math.min(fadeOf(a), b.lo - b.piece!.lo);
        wb.at -= n;
        wb.fileOffset -= n;
        wb.duration += n;
        wb.fadeIn = n;
        wa.fadeOut = n;
        continue;
      }
    }
    // A loop's repetition fades out into the silence after it, at its
    // loop's edge or where its sound runs out inside its slot, even where
    // an import's audio ends, so a short sound looped never clicks off.
    if (wa !== undefined && (!endsOwnImport(a) || a.piece!.loop !== undefined)) wa.fadeOut = fadeOf(a);
    if (wb !== undefined) wb.fadeIn = fadeOf(b);
  }
  // Two fades meet in a run too short for both, whose halves round up.
  for (const w of windows.values()) {
    if (w.fadeIn + w.fadeOut > w.duration) w.fadeOut = Math.max(0, w.duration - w.fadeIn);
  }
  return [...windows.values()];
}
