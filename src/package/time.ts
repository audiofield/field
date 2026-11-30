import { createHash } from 'node:crypto';

import { FLICKS_PER_SECOND } from './flicks.js';

// A song package's time, as the Field app orders it (docs/project-model.md
// "Song packages"). time/ holds one record a file: an addition puts a range
// of a source into the song, or, as a replacement, plays material other
// segments held in their place, and a removal takes a range out of a
// segment. The song is the stretches those records make, in order: each a
// range of a source that one segment plays whole at its tempo, meter, and
// speed. Positions are whole flicks, tempos and speeds exact fractions, and
// every quotient rounds once by the package's one rule, in bigints, so this
// computes exactly the numbers the app does.

export interface Fraction {
  numerator: bigint;
  denominator: bigint;
}

export interface Meter {
  numerator: number;
  denominator: number;
}

// [start, end) on a source; an end left out plays on to the source's extent.
export interface SourceRange {
  start: bigint;
  end?: bigint | undefined;
}

// Where `segment`'s `position` on its source begins, or with side 'upTo',
// where it ends.
export interface SegmentPosition {
  segment: string;
  position: bigint;
}

export type Side = 'from' | 'upTo';

export type Anchor = 'start' | SegmentPosition;

// What a replacement plays in place of `segment`: `range` of `source`, with
// the segments the material played in before it, oldest first, in `chain`.
export interface Entry {
  segment: string;
  source: string;
  range: SourceRange;
  chain: string[];
}

export interface Addition {
  type: 'addition';
  id: string;
  material: { source: string; range: SourceRange } | { replaces: Entry[] };
  at?: Anchor | undefined;
  tempo: Fraction; // quarter notes a minute, as heard
  meter: Meter;
  downbeat?: bigint | undefined; // a position on the source where a bar begins
  speed: Fraction;
  keepsPitch: boolean;
}

export interface Removed {
  segment: string;
  range: SourceRange;
  chain: string[];
}

export interface Removal {
  type: 'removal';
  id: string;
  removes: Removed[];
}

export type TimeRecord = Addition | Removal;

// One stretch of the song: a range of a source one segment plays whole.
export interface Stretch {
  segment: string;
  entry: number; // its place in the segment's replaces, 0 for a plain addition
  source: string;
  sourceStart: bigint;
  sourceEnd: bigint;
  songStart: bigint;
  songLength: bigint;
  tempo: Fraction;
  meter: Meter;
  downbeat: bigint;
  speed: Fraction;
  keepsPitch: boolean;
}

// MARK: Numbers

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;
const fits64 = (x: bigint) => x >= I64_MIN && x <= I64_MAX;
const fits128 = (x: bigint) => x >= I128_MIN && x <= I128_MAX;
const big = (a: bigint, b: bigint) => (a > b ? a : b);
const small = (a: bigint, b: bigint) => (a < b ? a : b);
const F = BigInt(FLICKS_PER_SECOND);

// The app multiplies in 128 bits and gives up where a step passes them, so
// these do too.
function product128(a: bigint, b: bigint): bigint | undefined {
  const p = a * b;
  return fits128(p) ? p : undefined;
}

function floorQuotient(n: bigint, d: bigint): bigint {
  const q = n / d;
  return n % d < 0n ? q - 1n : q;
}

function ceilingQuotient(n: bigint, d: bigint): bigint {
  const q = n / d;
  return n % d > 0n ? q + 1n : q;
}

// n / d to the nearest whole number, a half rounding up, as
// floor((2n + d) / 2d) with floor division, negatives included; undefined
// where d isn't positive or a step passes 128 bits.
export function roundedQuotient(n: bigint, d: bigint): bigint | undefined {
  if (d <= 0n) return undefined;
  const top = 2n * n + d;
  const bottom = 2n * d;
  if (!fits128(2n * n) || !fits128(top) || !fits128(bottom)) return undefined;
  return floorQuotient(top, bottom);
}

// value × ratio by the one rule, or undefined where 64 bits can't hold it.
function scaled(value: bigint, ratio: Fraction): bigint | undefined {
  const p = product128(value, ratio.numerator);
  const r = p === undefined ? undefined : roundedQuotient(p, ratio.denominator);
  return r !== undefined && fits64(r) ? r : undefined;
}

function gcd(a: bigint, b: bigint): bigint {
  let [x, y] = [a < 0n ? -a : a, b < 0n ? -b : b];
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

// A stored fraction's parts are each below 2³¹.
const FRACTION_LIMIT = 1n << 31n;

export const ONE: Fraction = { numerator: 1n, denominator: 1n };
export const DEFAULT_TEMPO: Fraction = { numerator: 120n, denominator: 1n };
export const FOUR_FOUR: Meter = { numerator: 4, denominator: 4 };

const isOne = (f: Fraction) => f.numerator === f.denominator;
const inverted = (f: Fraction): Fraction => ({ numerator: f.denominator, denominator: f.numerator });

// The exact product, as a placement's speed times its segment's, or
// undefined past 64 bits, which two stored fractions never reach.
export function fractionProduct(a: Fraction, b: Fraction): Fraction | undefined {
  const first = gcd(a.numerator, b.denominator);
  const second = gcd(b.numerator, a.denominator);
  const n = (a.numerator / first) * (b.numerator / second);
  const d = (a.denominator / second) * (b.denominator / first);
  return fits64(n) && fits64(d) ? { numerator: n, denominator: d } : undefined;
}

// The value a decimal or a p/q spells, exactly, read from its digits and
// never through a float; undefined where it isn't above zero or a part
// passes 128 bits.
function exactValue(text: string): [bigint, bigint] | undefined {
  const ratio = /^([0-9]+)\/([0-9]+)$/.exec(text);
  if (ratio !== null) {
    const [n, d] = [BigInt(ratio[1]!), BigInt(ratio[2]!)];
    return fits128(n) && fits128(d) && n > 0n && d > 0n ? [n, d] : undefined;
  }
  const m = /^\+?([0-9]*)(?:\.([0-9]*))?(?:[eE]([-+]?[0-9]+))?$/.exec(text);
  if (m === null) return undefined;
  const exponent = m[3] === undefined ? 0n : BigInt(m[3]);
  if (!fits64(exponent)) return undefined;
  const fraction = m[2] ?? '';
  const places = BigInt(fraction.length) - exponent;
  if (!fits64(places)) return undefined;
  let digits = (m[1]! + fraction).replace(/^0+/, '');
  let p = places;
  // Zeros at the end of what's past the point change nothing.
  while (p > 0n && digits.endsWith('0')) {
    digits = digits.slice(0, -1);
    p -= 1n;
  }
  if (digits === '' || p > 38n || p < -38n) return undefined;
  let n = BigInt(digits);
  if (!fits128(n)) return undefined;
  let d = 1n;
  for (let k = 0n; k < (p < 0n ? -p : p); k++) {
    if (p > 0n) d *= 10n;
    else {
      n *= 10n;
      if (!fits128(n)) return undefined;
    }
  }
  return [n, d];
}

// A tempo or speed as a file spells it, `1.3` or `10/13`; a value no
// fraction with parts under 2³¹ holds exactly reads as absent.
export function parseFraction(text: string): Fraction | undefined {
  const exact = exactValue(text);
  if (exact === undefined) return undefined;
  const divisor = gcd(exact[0], exact[1]);
  const [n, d] = [exact[0] / divisor, exact[1] / divisor];
  return n < FRACTION_LIMIT && d < FRACTION_LIMIT ? { numerator: n, denominator: d } : undefined;
}

// MARK: Ids

// Whether id `a` comes before `b` in the order the app takes as the order
// things were made: by the stamp and device as text, then a trailing -n as a
// number, with none counting as 1, then the whole id as text.
export function idBefore(a: string, b: string): boolean {
  const split = (id: string): [string, string] => {
    const m = /^(.*[0-9]{8}-[0-9]{6}-[^-]+)-0*([0-9]+)$/.exec(id);
    return m !== null ? [m[1]!, m[2]!] : [id, '1'];
  };
  const [ab, an] = split(a);
  const [bb, bn] = split(b);
  if (ab !== bb) return ab < bb;
  if (an.length !== bn.length) return an.length < bn.length;
  if (an !== bn) return an < bn;
  return a < b;
}

const idOrder = (a: string, b: string) => (idBefore(a, b) ? -1 : idBefore(b, a) ? 1 : 0);
const sortedIds = (ids: Iterable<string>) => [...ids].sort(idOrder);

// The first of `xs` that nothing after it beats, and the first that
// nothing beats, as the app's max and min pick among equals.
function maxBy<T>(xs: readonly T[], less: (a: T, b: T) => boolean): T | undefined {
  let result: T | undefined;
  xs.forEach((x, i) => {
    if (i === 0 || less(result as T, x)) result = x;
  });
  return result;
}

function minBy<T>(xs: readonly T[], less: (a: T, b: T) => boolean): T | undefined {
  let result: T | undefined;
  xs.forEach((x, i) => {
    if (i === 0 || less(x, result as T)) result = x;
  });
  return result;
}

function namesBefore(a: readonly string[], b: readonly string[]): boolean {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (idBefore(a[i]!, b[i]!)) return true;
    if (idBefore(b[i]!, a[i]!)) return false;
  }
  return a.length < b.length;
}

// MARK: Reading records

type Yaml = Record<string, unknown>;

const has = (data: Yaml, key: string) => Object.prototype.hasOwnProperty.call(data, key);
const asMap = (v: unknown): Yaml => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Yaml) : {});
const items = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

// Any scalar as text, as the app reads a name: a number written plain keeps
// its digits.
function text(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v);
  return undefined;
}

// A whole number of flicks. A YAML reader that keeps integers as bigints
// keeps every one exact; a plain number is exact up to 2⁵³.
function int64(v: unknown): bigint | undefined {
  if (typeof v === 'bigint') return fits64(v) ? v : undefined;
  if (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) < 2 ** 63) return BigInt(v);
  return undefined;
}

function integer(v: unknown): number | undefined {
  const n = int64(v);
  return n !== undefined && n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : undefined;
}

function fractionOf(v: unknown): Fraction | undefined {
  const t = typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' ? String(v) : undefined;
  return t === undefined ? undefined : parseFraction(t);
}

const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

// [start, end] or [start], neither before 0 and the end not before the
// start.
function rangeOf(v: unknown): SourceRange | undefined {
  const xs = items(v);
  if (xs.length < 1 || xs.length > 2) return undefined;
  const start = int64(xs[0]);
  if (start === undefined || start < 0n) return undefined;
  if (xs.length === 1) return { start };
  const end = int64(xs[1]);
  return end !== undefined && end >= start ? { start, end } : undefined;
}

function anchorOf(v: unknown): Anchor | undefined {
  if (v === undefined) return undefined;
  if (text(v) === 'start') return 'start';
  const m = asMap(v);
  const segment = text(m['segment']);
  const position = int64(m['position']);
  return segment !== undefined && position !== undefined && position >= 0n ? { segment, position } : undefined;
}

function meterOf(v: unknown): Meter | undefined {
  const m = asMap(v);
  const numerator = integer(m['numerator']);
  const denominator = integer(m['denominator']);
  return numerator !== undefined && denominator !== undefined && numerator > 0 && denominator > 0 ? { numerator, denominator } : undefined;
}

const chainOf = (v: unknown): string[] => items(v).flatMap((x) => text(x) ?? []);

function entryOf(v: unknown): Entry | undefined {
  const m = asMap(v);
  const segment = text(m['segment']);
  const source = text(m['source']);
  const range = rangeOf(m['range']);
  return segment !== undefined && source !== undefined && range !== undefined
    ? { segment, source, range, chain: chainOf(m['chain']) }
    : undefined;
}

function removedOf(v: unknown): Removed | undefined {
  const m = asMap(v);
  const segment = text(m['segment']);
  const range = rangeOf(m['range']);
  return segment !== undefined && range !== undefined ? { segment, range, chain: chainOf(m['chain']) } : undefined;
}

// An id that is a plain file name; anything else drops.
const isSafeId = (id: string) => id !== '' && !id.includes('/') && !id.includes('\\') && id !== '.' && id !== '..';

// One time/<id>.yaml, read as the app reads it, leniently: a bad value
// reads as its default, and a record without what its type needs reads as
// absent, undefined here. A type the app doesn't know could change what
// the song plays, so the app opens such a song read-only; that is the
// error.
export function parseTimeRecord(id: string, data: Record<string, unknown>): TimeRecord | { error: string } | undefined {
  if (!isSafeId(id)) return undefined;
  const type = has(data, 'type') ? (text(data['type']) ?? '') : 'addition';
  if (type === 'removal') {
    const removes = has(data, 'removes')
      ? items(data['removes']).flatMap((x) => removedOf(x) ?? [])
      : [removedOf(data)].flatMap((x) => x ?? []);
    return removes.length > 0 ? { type: 'removal', id, removes } : undefined;
  }
  if (type !== 'addition') return { error: `is of type ${JSON.stringify(type)}, which the Field app opens read-only` };
  let material: Addition['material'];
  const source = text(data['source']);
  const range = rangeOf(data['range']);
  if (Array.isArray(data['replaces'])) material = { replaces: data['replaces'].flatMap((x) => entryOf(x) ?? []) };
  else if (source !== undefined && range !== undefined) material = { source, range };
  else return undefined;
  const downbeat = int64(data['downbeat']);
  return {
    type: 'addition',
    id,
    material,
    at: anchorOf(data['at']),
    tempo: fractionOf(data['tempo']) ?? DEFAULT_TEMPO,
    meter: meterOf(data['meter']) ?? FOUR_FOUR,
    downbeat: downbeat !== undefined && downbeat >= 0n ? downbeat : undefined,
    speed: fractionOf(data['speed']) ?? ONE,
    keepsPitch: bool(data['keeps_pitch']) ?? true,
  };
}

// What a song with no time/ files plays: one addition `a` of source `s1`,
// from the start and on to its extent, at the song's tempo, in quarter
// notes, and meter.
export function defaultTime(tempo: Fraction = DEFAULT_TEMPO, meter: Meter = FOUR_FOUR): TimeRecord[] {
  return [
    {
      type: 'addition',
      id: 'a',
      material: { source: 's1', range: { start: 0n } },
      at: 'start',
      tempo,
      meter,
      speed: ONE,
      keepsPitch: true,
    },
  ];
}

// MARK: Stretches

// Where in the song `position`, on the stretch's range, plays.
export function songPositionOf(s: Stretch, position: bigint): bigint {
  const offset = scaled(position - s.sourceStart, inverted(s.speed)) ?? s.songLength;
  return s.songStart + small(offset, s.songLength);
}

// The position on the stretch's source that plays at `songPosition`.
export function sourcePositionOf(s: Stretch, songPosition: bigint): bigint {
  const offset = scaled(songPosition - s.songStart, s.speed) ?? s.sourceEnd - s.sourceStart;
  return small(s.sourceStart + offset, big(s.sourceEnd - 1n, s.sourceStart));
}

// MARK: Who plays each position

interface Time {
  additions: Map<string, Addition>;
  removals: Map<string, Removal>;
}

// A range one segment plays: a plain addition's, or one replacement entry's.
interface Pass {
  segment: string;
  entry: number;
  source: string;
  start: bigint;
  end: bigint;
  // The names it replaces, oldest first, ending in its entry's segment;
  // empty for a plain addition.
  path: string[];
}

// A range a name can be read over: a pass of its own, or, for a name only a
// chain or an entry's segment holds, that entry's range.
interface NameRange {
  source: string;
  start: bigint;
  end: bigint;
  pass: number | undefined;
}

const holds = (h: NameRange, position: bigint, side: Side) =>
  side === 'from' ? h.start <= position && position < h.end : h.start < position && position <= h.end;
const distance = (h: NameRange, position: bigint) => big(big(h.start - position, position - h.end), 0n);

interface TreeNode {
  name: string;
  pass: number | undefined;
  parent: number | undefined;
  children: number[];
  removed: boolean;
}

// A range of a source across which nothing changes. The passes covering it
// form trees: a root is a plain addition, or a name only a chain holds, and
// each replacement's entry hangs under what it replaces, so a link a chain
// names reads the same with its own record here or gone.
class Cell {
  readonly nodes: TreeNode[] = [];
  readonly nodeByPass = new Map<number, number>();

  constructor(
    readonly start: bigint,
    readonly end: bigint,
  ) {}

  add(name: string, pass: number | undefined, parent: number | undefined): number {
    this.nodes.push({ name, pass, parent, children: [], removed: false });
    const index = this.nodes.length - 1;
    if (parent !== undefined) this.nodes[parent]!.children.push(index);
    if (pass !== undefined) this.nodeByPass.set(pass, index);
    return index;
  }

  // What plays what `node` holds: a replacement always beats what it
  // replaces, so of those nothing here replaces, the highest id wins, and
  // of one replacement's entries the first; where none is here, the root.
  // Every name in a tree resolves to that head.
  head(node: number): number {
    const root = this.root(node);
    return this.winner(root, () => true) ?? root;
  }

  root(node: number): number {
    let root = node;
    for (let p = this.nodes[root]!.parent; p !== undefined; p = this.nodes[root]!.parent) root = p;
    return root;
  }

  winner(root: number, included: (node: number) => boolean): number | undefined {
    const accepted: number[] = [];
    const pending = [...this.nodes[root]!.children];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      pending.push(...this.nodes[node]!.children);
      if (this.nodes[node]!.pass !== undefined && included(node)) accepted.push(node);
    }
    const replaced = new Set<number>();
    for (const node of accepted) {
      for (let at = this.nodes[node]!.parent; at !== undefined && at !== root; at = this.nodes[at]!.parent) replaced.add(at);
    }
    return maxBy(
      accepted.filter((n) => !replaced.has(n)),
      (a, b) => {
        const [x, y] = [this.nodes[a]!, this.nodes[b]!];
        return x.name !== y.name ? idBefore(x.name, y.name) : (x.pass ?? 0) > (y.pass ?? 0);
      },
    );
  }

  // Id order, and of one name's nodes, the one made first.
  private idBefore(a: number, b: number): boolean {
    const [x, y] = [this.nodes[a]!.name, this.nodes[b]!.name];
    return x !== y ? idBefore(x, y) : a < b;
  }

  // The nodes under `root` in the order they're taken to arrive: in id
  // order, each after what it replaces.
  arrivalOrder(root: number): number[] {
    const order: number[] = [];
    const ready = [...this.nodes[root]!.children];
    while (ready.length > 0) {
      const next = minBy(
        ready.map((_, i) => i),
        (i, j) => this.idBefore(ready[i]!, ready[j]!),
      )!;
      const [node] = ready.splice(next, 1);
      order.push(node!);
      ready.push(...this.nodes[node!]!.children);
    }
    return order;
  }

  // The names from the tree's root down to `node`, itself included.
  path(node: number): string[] {
    const names = [this.nodes[node]!.name];
    for (let p = this.nodes[node]!.parent; p !== undefined; p = this.nodes[p]!.parent) names.unshift(this.nodes[p]!.name);
    return names;
  }
}

// Where a name falls: the pass that plays its material, and the position on
// that pass.
interface Place {
  pass: number;
  position: bigint;
  cellStart: bigint;
}

type Placing = { kind: 'start' } | { kind: 'inside'; pass: number; position: bigint } | { kind: 'loose' };

type Extent = (source: string) => bigint | undefined;

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

const compareBig = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

// Which segment plays each position of each source: the highest id among
// the replacements that name a position, through chains, with each removal
// marking what it names.
class Coverage {
  readonly passes: Pass[] = [];
  readonly passesBySegment = new Map<string, number[]>();
  private readonly nameRanges = new Map<string, NameRange[]>();
  private readonly cellsBySource = new Map<string, Cell[]>();

  constructor(time: Time, extent: Extent) {
    const add = (id: string, entry: number, source: string, range: SourceRange, path: string[]) => {
      const end = big(range.start, range.end ?? extent(source) ?? range.start);
      this.passes.push({ segment: id, entry, source, start: range.start, end, path });
      push(this.passesBySegment, id, this.passes.length - 1);
    };
    for (const id of sortedIds(time.additions.keys())) {
      const material = time.additions.get(id)!.material;
      if ('source' in material) add(id, 0, material.source, material.range, []);
      else material.replaces.forEach((e, i) => add(id, i, e.source, e.range, [...e.chain, e.segment]));
    }
    // A name's own passes come first, in list order, so a name that doesn't
    // say which pass means the first entry that plays the position.
    this.passes.forEach((p, i) => push(this.nameRanges, p.segment, { source: p.source, start: p.start, end: p.end, pass: i }));
    for (const p of this.passes) {
      for (const name of p.path) push(this.nameRanges, name, { source: p.source, start: p.start, end: p.end, pass: undefined });
    }
    this.buildCells(time);
    for (const id of sortedIds(time.removals.keys())) {
      for (const removed of time.removals.get(id)!.removes) this.apply(removed);
    }
  }

  private buildCells(time: Time) {
    const boundaries = new Map<string, Set<bigint>>();
    const onSource = new Map<string, number[]>();
    const mark = (source: string, position: bigint) => {
      const set = boundaries.get(source);
      if (set === undefined) boundaries.set(source, new Set([position]));
      else set.add(position);
    };
    this.passes.forEach((p, i) => {
      if (p.start >= p.end) return;
      mark(p.source, p.start);
      mark(p.source, p.end);
      push(onSource, p.source, i);
    });
    const markIn = (position: bigint, segment: string) => {
      for (const h of this.nameRanges.get(segment) ?? []) if (h.start < position && position < h.end) mark(h.source, position);
    };
    for (const a of time.additions.values()) if (a.at !== undefined && a.at !== 'start') markIn(a.at.position, a.at.segment);
    for (const r of time.removals.values()) {
      for (const removed of r.removes) {
        markIn(removed.range.start, removed.segment);
        if (removed.range.end !== undefined) markIn(removed.range.end, removed.segment);
      }
    }
    for (const [source, points] of boundaries) {
      const sorted = [...points].sort(compareBig);
      const covering = onSource.get(source) ?? [];
      const cells: Cell[] = [];
      for (let k = 0; k + 1 < sorted.length; k++) {
        const [start, end] = [sorted[k]!, sorted[k + 1]!];
        const here = covering.filter((i) => this.passes[i]!.start <= start && end <= this.passes[i]!.end);
        if (here.length > 0) cells.push(this.cell(start, end, here));
      }
      this.cellsBySource.set(source, cells);
    }
  }

  private cell(start: bigint, end: bigint, covering: number[]): Cell {
    const cell = new Cell(start, end);
    for (const i of covering) if (this.passes[i]!.path.length === 0) cell.add(this.passes[i]!.segment, i, undefined);
    // The highest id first, so a cycle of replacements breaks at its
    // highest id, and one replacement's entries in their list's order.
    const replacing = covering
      .filter((i) => this.passes[i]!.path.length > 0)
      .sort((x, y) => {
        const [a, b] = [this.passes[x]!, this.passes[y]!];
        return a.segment !== b.segment ? (idBefore(b.segment, a.segment) ? -1 : 1) : a.entry - b.entry;
      });
    const placing = new Set<number>();
    for (const i of replacing) this.place(i, covering, cell, placing);
    return cell;
  }

  // Hangs a replacement's entry under the node its path ends in, making a
  // node with no pass for each link that isn't here. What says where a name
  // sits goes first: the name's own entries, and for the name a path starts
  // from, each entry whose chain holds it below its root.
  private place(index: number, covering: number[], cell: Cell, placing: Set<number>) {
    if (cell.nodeByPass.has(index) || placing.has(index)) return;
    placing.add(index);
    let current: number | undefined;
    for (const name of this.passes[index]!.path) {
      for (const other of covering) {
        const o = this.passes[other]!;
        if (o.path.length === 0) continue;
        const holdsName = current === undefined && o.path.slice(1).includes(name);
        if (o.segment === name || holdsName) this.place(other, covering, cell, placing);
      }
      if (current !== undefined) {
        const parent = current;
        current = cell.nodes[parent]!.children.find((c) => cell.nodes[c]!.name === name) ?? cell.add(name, undefined, parent);
      } else {
        current = this.nodeNamed(name, cell) ?? cell.add(name, undefined, undefined);
      }
    }
    cell.add(this.passes[index]!.segment, index, current);
    placing.delete(index);
  }

  // The first entry of `name` in the cell, or where only chains hold it,
  // the one under the lowest root.
  private nodeNamed(name: string, cell: Cell): number | undefined {
    for (const pass of this.passesBySegment.get(name) ?? []) {
      const node = cell.nodeByPass.get(pass);
      if (node !== undefined) return node;
    }
    const named = cell.nodes.flatMap((n, i) => (n.name === name ? [i] : []));
    return minBy(named, (a, b) => namesBefore(cell.path(a), cell.path(b)));
  }

  private nodeAtPath(path: string[], cell: Cell): number | undefined {
    let current = path.length > 0 ? this.nodeNamed(path[0]!, cell) : undefined;
    for (const name of path.slice(1)) {
      if (current === undefined) return undefined;
      current = cell.nodes[current]!.children.find((c) => cell.nodes[c]!.name === name);
    }
    return current;
  }

  // Marks the node a removal names in each cell of its range, in the first
  // of the name's ranges that holds the cell. Where a replacement wins that
  // node, the replacement still plays.
  private apply(removed: Removed) {
    const taken = new Map<string, Set<bigint>>();
    for (const span of this.nameRanges.get(removed.segment) ?? []) {
      const lower = big(span.start, removed.range.start);
      const upper = removed.range.end === undefined ? span.end : small(span.end, removed.range.end);
      for (const cell of this.cellsBySource.get(span.source) ?? []) {
        if (!(lower <= cell.start && cell.end <= upper) || taken.get(span.source)?.has(cell.start)) continue;
        const node =
          removed.chain.length > 0
            ? this.nodeAtPath([...removed.chain, removed.segment], cell)
            : ((span.pass === undefined ? undefined : cell.nodeByPass.get(span.pass)) ?? this.nodeNamed(removed.segment, cell));
        if (node === undefined) continue;
        cell.nodes[node]!.removed = true;
        const set = taken.get(span.source);
        if (set === undefined) taken.set(span.source, new Set([cell.start]));
        else set.add(cell.start);
      }
    }
  }

  cellsOf(pass: Pass): Cell[] {
    const cells = this.cellsBySource.get(pass.source);
    const first = this.cellIndex(pass.source, pass.start);
    if (pass.start >= pass.end || cells === undefined || first === undefined) return [];
    let end = cells.findIndex((c, i) => i >= first && c.end > pass.end);
    if (end < 0) end = cells.length;
    return cells.slice(first, end);
  }

  private cellIndex(source: string, position: bigint): number | undefined {
    const cells = this.cellsBySource.get(source);
    if (cells === undefined) return undefined;
    let [low, high] = [0, cells.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (cells[middle]!.end <= position) low = middle + 1;
      else high = middle;
    }
    return low < cells.length && cells[low]!.start <= position ? low : undefined;
  }

  plays(pass: number, cell: Cell): boolean {
    const node = cell.nodeByPass.get(pass);
    return node !== undefined && cell.head(node) === node && !cell.nodes[node]!.removed;
  }

  // Where `name` falls, on `side` of its position, resolved through
  // replacements. A position past what its segment holds reads at the
  // nearest end of it.
  placeOf(name: SegmentPosition, side: Side): Place | undefined {
    const list = this.nameRanges.get(name.segment) ?? [];
    const span =
      list.find((h) => holds(h, name.position, side)) ?? minBy(list, (a, b) => distance(a, name.position) < distance(b, name.position));
    if (span === undefined) return undefined;
    const position = small(big(name.position, span.start), span.end);
    if (span.start >= span.end) {
      return span.pass === undefined ? undefined : { pass: span.pass, position: span.start, cellStart: span.start };
    }
    const readsFrom = side === 'from' ? position < span.end : position === span.start;
    return this.placeOn(span, name.segment, readsFrom ? position : position - 1n, position);
  }

  // Where an only: tag of `name` falls at a position on a source. It has to
  // hold that position: the very end of what it holds counts, and nothing
  // past it.
  placeNaming(name: string, source: string, position: bigint): Place | undefined {
    const list = (this.nameRanges.get(name) ?? []).filter((h) => h.source === source && h.start < h.end);
    const reaching = list.find((h) => holds(h, position, 'from'));
    if (reaching !== undefined) return this.placeOn(reaching, name, position, position);
    const ending = list.find((h) => h.end === position);
    return ending === undefined ? undefined : this.placeOn(ending, name, position - 1n, position);
  }

  private placeOn(span: NameRange, name: string, probe: bigint, position: bigint): Place | undefined {
    const index = this.cellIndex(span.source, probe);
    const cell = index === undefined ? undefined : this.cellsBySource.get(span.source)![index]!;
    if (cell === undefined) return undefined;
    const node = (span.pass === undefined ? undefined : cell.nodeByPass.get(span.pass)) ?? this.nodeNamed(name, cell);
    const pass = node === undefined ? undefined : cell.nodes[cell.head(node)]!.pass;
    return pass === undefined ? undefined : { pass, position, cellStart: cell.start };
  }

  // Where an addition plays in the song's order.
  placing(id: string, addition: Addition): Placing {
    if (addition.at === 'start') return { kind: 'start' };
    if (addition.at !== undefined) {
      const place = this.placeOf(addition.at, 'from');
      return place === undefined ? { kind: 'loose' } : { kind: 'inside', pass: place.pass, position: place.position };
    }
    const entries = this.passesBySegment.get(id) ?? [];
    const firstEntry = entries[0];
    if (firstEntry === undefined || this.passes[firstEntry]!.path.length === 0) return { kind: 'loose' };
    const first = entries.find((i) => this.passes[i]!.start < this.passes[i]!.end);
    if (first === undefined) {
      // Every range ends where it starts, as open ranges a shrinking extent
      // reached do, so no cell holds one: it stands where what its first
      // entry names stands, from the newest link back.
      const entry = this.passes[firstEntry]!;
      for (let link = entry.path.length - 1; link >= 0; link--) {
        const pass = this.passReaching(entry.path[link]!, entry.path.slice(0, link), entry.source, entry.start);
        if (pass !== undefined) return { kind: 'inside', pass, position: entry.start };
      }
      return { kind: 'loose' };
    }
    const p = this.passes[first]!;
    const index = this.cellIndex(p.source, p.start);
    const cell = index === undefined ? undefined : this.cellsBySource.get(p.source)![index]!;
    const node = cell?.nodeByPass.get(first);
    const place = cell === undefined || node === undefined ? undefined : this.playedBefore(node, cell, p.source);
    return place === undefined ? { kind: 'loose' } : { kind: 'inside', pass: place, position: p.start };
  }

  // The pass a replacement without an at plays in: what played its first
  // position before it, the newest replacement there of those that arrive
  // before it, so overlapping replacements keep the material in order, or
  // else what it replaces. Where that link's record is gone, the same
  // question is asked of the link.
  private playedBefore(node: number, cell: Cell, source: string): number | undefined {
    const parent = cell.nodes[node]!.parent;
    if (parent === undefined) return undefined;
    const root = cell.root(node);
    const arrival = cell.arrivalOrder(root);
    const at = arrival.indexOf(node);
    const before = new Set(at < 0 ? arrival : arrival.slice(0, at));
    const earlier = cell.winner(root, (n) => before.has(n));
    if (earlier !== undefined) return cell.nodes[earlier]!.pass;
    return (
      cell.nodes[parent]!.pass ??
      this.passReaching(cell.nodes[parent]!.name, cell.path(parent).slice(0, -1), source, cell.start) ??
      this.playedBefore(parent, cell, source)
    );
  }

  // The pass of segment `name` that would hold `position` on `source` were
  // its range longer: of its passes there that replace `lineage`, or of all
  // of them where none does, the one starting latest at or before it, else
  // the one starting earliest.
  private passReaching(name: string, lineage: string[], source: string, position: bigint): number | undefined {
    const onSource = (this.passesBySegment.get(name) ?? []).filter((i) => this.passes[i]!.source === source);
    const ofLineage = onSource.filter((i) => {
      const path = this.passes[i]!.path;
      return path.length === lineage.length && path.every((x, k) => x === lineage[k]);
    });
    const candidates = ofLineage.length === 0 ? onSource : ofLineage;
    const startOf = (i: number) => this.passes[i]!.start;
    return (
      maxBy(
        candidates.filter((i) => startOf(i) <= position),
        (a, b) => startOf(a) < startOf(b),
      ) ?? minBy(candidates, (a, b) => startOf(a) < startOf(b))
    );
  }

  // The first stretch of `event`, with its segment's settings. On a source
  // other than the segment's first, a position on the first means nothing,
  // so the start of the segment's first entry on that source is a downbeat.
  stretch(event: PlayEvent, time: Time): Stretch | undefined {
    const pass = this.passes[event.pass]!;
    const addition = time.additions.get(pass.segment);
    const ofSegment = (this.passesBySegment.get(pass.segment) ?? []).map((i) => this.passes[i]!);
    const first = ofSegment.find((p) => p.source === pass.source);
    if (addition === undefined || first === undefined) return undefined;
    return {
      segment: pass.segment,
      entry: pass.entry,
      source: pass.source,
      sourceStart: event.start,
      sourceEnd: event.end,
      songStart: 0n,
      songLength: 0n,
      tempo: addition.tempo,
      meter: addition.meter,
      downbeat: first.source === ofSegment[0]?.source ? (addition.downbeat ?? first.start) : first.start,
      speed: addition.speed,
      keepsPitch: addition.keepsPitch,
    };
  }

  endsAPass(stretch: Stretch, source: string, position: bigint): boolean {
    if (stretch.source !== source || stretch.sourceEnd !== position) return false;
    return (this.passesBySegment.get(stretch.segment) ?? []).some(
      (i) => this.passes[i]!.source === source && this.passes[i]!.end === position,
    );
  }
}

// One cell of a pass, in song order, played or marking its place.
interface PlayEvent {
  pass: number;
  start: bigint;
  end: bigint;
  plays: boolean;
  stretch: number | undefined;
  songStart: bigint;
}

// A depth-first playthrough of what each addition's passes hold: each segment
// plays its cells in order, and at each position, what's anchored there
// first, in id order.
class Playthrough {
  readonly events: PlayEvent[] = [];
  readonly visited = new Set<string>();
  private readonly children = new Map<number, { position: bigint; id: string }[]>();

  constructor(
    private readonly coverage: Coverage,
    placings: Map<string, Placing>,
  ) {
    for (const [id, a] of placings) if (a.kind === 'inside') push(this.children, a.pass, { position: a.position, id });
    for (const list of this.children.values()) {
      list.sort((x, y) => (x.position !== y.position ? compareBig(x.position, y.position) : idOrder(x.id, y.id)));
    }
  }

  emit(id: string) {
    if (this.visited.has(id)) return;
    this.visited.add(id);
    for (const pass of this.coverage.passesBySegment.get(id) ?? []) this.playthrough(pass);
  }

  private playthrough(index: number) {
    const pass = this.coverage.passes[index]!;
    const attached = this.children.get(index) ?? [];
    let k = 0;
    const event = (start: bigint, end: bigint, plays: boolean) =>
      this.events.push({ pass: index, start, end, plays, stretch: undefined, songStart: 0n });
    if (pass.start === pass.end) event(pass.start, pass.end, false);
    for (const cell of this.coverage.cellsOf(pass)) {
      while (k < attached.length && attached[k]!.position < cell.end) this.emit(attached[k++]!.id);
      event(cell.start, cell.end, this.coverage.plays(index, cell));
    }
    for (; k < attached.length; k++) this.emit(attached[k]!.id);
  }
}

// Breaks each anchor cycle at its highest id, which then plays at the end.
function breakAnchorCycles(placings: Map<string, Placing>, coverage: Coverage) {
  const settled = new Set<string>();
  for (const id of sortedIds(placings.keys())) {
    const path: string[] = [];
    let current = id;
    while (!settled.has(current)) {
      const start = path.indexOf(current);
      if (start >= 0) {
        const highest = maxBy(path.slice(start), idBefore);
        if (highest !== undefined) placings.set(highest, { kind: 'loose' });
        break;
      }
      path.push(current);
      const a = placings.get(current);
      if (a?.kind !== 'inside') break;
      current = coverage.passes[a.pass]!.segment;
    }
    for (const p of path) settled.add(p);
  }
}

// The song's stretches in order, with the maps between song time and
// positions on sources.
export class SongOrder {
  readonly stretches: Stretch[] = [];
  // The additions that play at the end of the song, in order: each whose
  // anchor names nothing here, and each anchor cycle's highest id.
  readonly atEnd: string[];
  private readonly coverage: Coverage;
  private readonly events: PlayEvent[];
  private readonly eventIndex = new Map<string, number>();
  // Where each source's own material starts: the earliest start of a plain
  // addition of it, which no removal moves.
  private readonly materialStarts = new Map<string, bigint>();

  constructor(time: Time, extent: Extent) {
    for (const addition of time.additions.values()) {
      if (!('source' in addition.material)) continue;
      const { source, range } = addition.material;
      const known = this.materialStarts.get(source);
      this.materialStarts.set(source, known === undefined ? range.start : small(known, range.start));
    }
    const coverage = new Coverage(time, extent);
    const placings = new Map<string, Placing>();
    for (const [id, addition] of time.additions) placings.set(id, coverage.placing(id, addition));
    breakAnchorCycles(placings, coverage);
    const playthrough = new Playthrough(coverage, placings);
    const ids = sortedIds(placings.keys());
    for (const id of ids) if (placings.get(id)!.kind === 'start') playthrough.emit(id);
    const loose = ids.filter((id) => placings.get(id)!.kind === 'loose');
    for (const id of loose) playthrough.emit(id);

    // Cells of one segment that meet on its source join into one stretch,
    // so each length rounds once.
    const events = playthrough.events;
    for (const e of events) {
      if (!e.plays) continue;
      const pass = coverage.passes[e.pass]!;
      const last = this.stretches[this.stretches.length - 1];
      if (last !== undefined && last.segment === pass.segment && last.source === pass.source && last.sourceEnd === e.start) {
        last.sourceEnd = e.end;
      } else {
        const stretch = coverage.stretch(e, time);
        if (stretch === undefined) continue;
        this.stretches.push(stretch);
      }
      e.stretch = this.stretches.length - 1;
    }
    let cursor = 0n;
    for (const s of this.stretches) {
      const length = scaled(s.sourceEnd - s.sourceStart, inverted(s.speed)) ?? 0n;
      const end = cursor + length;
      s.songStart = cursor;
      s.songLength = fits64(end) ? length : 0n;
      if (fits64(end)) cursor = end;
    }
    let position = 0n;
    for (const e of events) {
      if (e.stretch !== undefined) {
        e.songStart = songPositionOf(this.stretches[e.stretch]!, e.start);
        position = songPositionOf(this.stretches[e.stretch]!, e.end);
      } else {
        e.songStart = position;
      }
    }
    events.forEach((e, i) => {
      const key = `${e.pass}:${e.start}`;
      if (!this.eventIndex.has(key)) this.eventIndex.set(key, i);
    });
    this.coverage = coverage;
    this.events = events;
    this.atEnd = loose;
  }

  get length(): bigint {
    const last = this.stretches[this.stretches.length - 1];
    return last === undefined ? 0n : last.songStart + last.songLength;
  }

  // Where `bar`, as [bar, beat, tick] each from 1, begins on `source`, in
  // flicks, or undefined where the source's grid has no such bar, or its
  // meter no such beat or tick.
  sourceBarPosition(source: string, bar: number[]): bigint | undefined {
    return sourceBarPosition(sourceBarRuns(this.stretches, source, this.materialStarts.get(source)), bar);
  }

  stretchAt(songPosition: bigint): Stretch | undefined {
    return this.stretches.find((s) => s.songStart <= songPosition && songPosition < s.songStart + s.songLength);
  }

  sourcePositionAt(songPosition: bigint): { source: string; position: bigint } | undefined {
    const s = this.stretchAt(songPosition);
    return s === undefined ? undefined : { source: s.source, position: sourcePositionOf(s, songPosition) };
  }

  private eventOf(place: Place): PlayEvent | undefined {
    const i = this.eventIndex.get(`${place.pass}:${place.cellStart}`);
    return i === undefined ? undefined : this.events[i];
  }

  // Where in the song a name falls, as an anchor, a loop's or a skip's end
  // does, resolved through replacements. At a position a removal took, it
  // marks where the cut was. Undefined where its segment is gone.
  songPosition(name: SegmentPosition, side: Side = 'from'): bigint | undefined {
    const place = this.coverage.placeOf(name, side);
    const event = place === undefined ? undefined : this.eventOf(place);
    if (place === undefined || event === undefined) return undefined;
    return event.stretch !== undefined ? songPositionOf(this.stretches[event.stretch]!, place.position) : event.songStart;
  }

  // The segment, and which of its entries, that plays a name's material.
  resolved(name: SegmentPosition, side: Side = 'from'): { segment: string; entry: number } | undefined {
    const place = this.coverage.placeOf(name, side);
    if (place === undefined) return undefined;
    const pass = this.coverage.passes[place.pass]!;
    return { segment: pass.segment, entry: pass.entry };
  }

  // Everything between a loop's or a skip's ends, in song time, or
  // undefined where an end's segment is gone or the end isn't after the
  // start.
  span(start: SegmentPosition, end: SegmentPosition): { start: bigint; end: bigint } | undefined {
    const from = this.songPosition(start, 'from');
    const to = this.songPosition(end, 'upTo');
    return from !== undefined && to !== undefined && from < to ? { start: from, end: to } : undefined;
  }

  // Where each pass that plays `position` on `source` plays it, in song
  // order, as a marker shows. With `only`, each name means the pass it
  // resolves to there, and a name that's gone plays nowhere. A position at
  // the very end of what a segment plays shows there.
  songPositions(source: string, position: bigint, only?: readonly string[]): bigint[] {
    let found: bigint[];
    if (only !== undefined) {
      found = only.flatMap((name) => {
        const place = this.coverage.placeNaming(name, source, position);
        const event = place === undefined ? undefined : this.eventOf(place);
        return place === undefined || event?.stretch === undefined ? [] : [songPositionOf(this.stretches[event.stretch]!, place.position)];
      });
    } else {
      const playing = this.stretches.filter((s) => s.source === source && s.sourceStart <= position && position < s.sourceEnd);
      const shown = playing.length > 0 ? playing : this.stretches.filter((s) => this.coverage.endsAPass(s, source, position));
      found = shown.map((s) => songPositionOf(s, position));
    }
    return [...new Set(found)].sort(compareBig);
  }
}

// What the song plays, from its time/ records: `records` as parsed, or
// undefined for a package with no time/ files, which plays the default
// addition at `defaults`. `extent` gives each source's end, past every
// placement and marker on it, where a range with no end plays to.
export function songOrder(
  records: readonly TimeRecord[] | undefined,
  extent: Extent = () => undefined,
  defaults: { tempo?: Fraction | undefined; meter?: Meter | undefined } = {},
): SongOrder {
  const time: Time = { additions: new Map(), removals: new Map() };
  for (const r of records ?? defaultTime(defaults.tempo, defaults.meter)) {
    if (r.type === 'addition') time.additions.set(r.id, r);
    else time.removals.set(r.id, r);
  }
  return new SongOrder(time, extent);
}

// MARK: Bars

// The bar lines one stretch plays, numbered through the song. A bar begins
// at its segment's downbeat and every whole bar from there, both ways, so a
// line sits on the source and a join between two lines starts no bar.
interface BarLines {
  stretch: number;
  numerator: bigint; // flicks of source in a bar, as a reduced ratio
  denominator: bigint;
  firstLine: bigint;
  count: bigint;
  firstNumber: bigint;
}

// Flicks of source in one bar: a minute of flicks over the tempo as heard,
// times the quarters in a bar, times the speed.
function barLength(s: Stretch): [bigint, bigint] | undefined {
  const product = (factors: bigint[]) => factors.reduce<bigint | undefined>((r, f) => (r === undefined ? r : product128(r, f)), 1n);
  const top = product([F, 60n, 4n, BigInt(s.meter.numerator), s.tempo.denominator, s.speed.numerator]);
  const bottom = product([BigInt(s.meter.denominator), s.tempo.numerator, s.speed.denominator]);
  if (top === undefined || bottom === undefined || top <= 0n || bottom <= 0n) return undefined;
  const divisor = gcd(top, bottom);
  return [top / divisor, bottom / divisor];
}

// The smallest k whose line rounds to `position` or later: the k where
// k × n / d + 1/2 ≥ position − downbeat.
function firstLine(position: bigint, s: Stretch, numerator: bigint, denominator: bigint): bigint | undefined {
  const top = product128(2n * (position - s.downbeat) - 1n, denominator);
  const bottom = product128(numerator, 2n);
  return top === undefined || bottom === undefined ? undefined : ceilingQuotient(top, bottom);
}

function lineAt(run: BarLines, line: bigint, stretches: readonly Stretch[]): bigint {
  const s = stretches[run.stretch]!;
  const p = product128(run.firstLine + line, run.numerator);
  const offset = p === undefined ? undefined : roundedQuotient(p, run.denominator);
  const position = offset === undefined ? undefined : s.downbeat + offset;
  return position === undefined || !fits64(position) ? s.songStart : songPositionOf(s, position);
}

export interface SongBars {
  count: number;
  // Where bar `n`, from 1, begins in song flicks, or undefined past the last.
  start(n: number): bigint | undefined;
  // The bar playing at a song position, from 1, or 0 before the first bar
  // line, as in a pickup.
  at(songPosition: bigint): number;
}

// The song's bars, counted through its stretches.
export function barsOf(stretches: readonly Stretch[]): SongBars {
  const runs: BarLines[] = [];
  let number = 1n;
  stretches.forEach((s, index) => {
    const length = barLength(s);
    if (length === undefined) return;
    const [numerator, denominator] = length;
    const first = firstLine(s.sourceStart, s, numerator, denominator);
    const end = firstLine(s.sourceEnd, s, numerator, denominator);
    if (first === undefined || end === undefined || end <= first) return;
    const count = small(small(end - first, I64_MAX), I64_MAX - number);
    runs.push({ stretch: index, numerator, denominator, firstLine: first, count, firstNumber: number });
    number += count;
  });
  const last = runs[runs.length - 1];
  return {
    count: last === undefined ? 0 : Number(last.firstNumber + last.count - 1n),
    start(n) {
      const bar = BigInt(n);
      const run = runs.find((r) => r.firstNumber <= bar && bar < r.firstNumber + r.count);
      return run === undefined ? undefined : lineAt(run, bar - run.firstNumber, stretches);
    },
    at(songPosition) {
      let bar = 0n;
      for (const run of runs) {
        if (run.count <= 0n || lineAt(run, 0n, stretches) > songPosition) break;
        let [low, high] = [0n, run.count - 1n];
        while (low < high) {
          const middle = low + (high - low + 1n) / 2n;
          if (lineAt(run, middle, stretches) <= songPosition) low = middle;
          else high = middle - 1n;
        }
        bar = run.firstNumber + low;
      }
      return Number(bar);
    },
  };
}

// The bar lines on one source, which a part anchored to its bar counts
// on, as the Field app counts them: numbered from 1 at the first line at
// or after the start of the source's own material, and on through the
// stretches that play it in source order, since a source never moves
// while song bars renumber at every double and cut. Each stretch's grid
// holds from where it starts on the source to where the next begins, so
// material no stretch plays, as a cut leaves, keeps the grid before it,
// material a cut took from before the earliest stretch keeps the grid of
// the stretch after it, and the last grid runs on past the source's end.
// Material an earlier stretch covers, as a double's second pass plays,
// adds no lines.
interface SourceBarRun {
  start: bigint; // where its stretch takes over the source
  downbeat: bigint;
  numerator: bigint; // flicks of source in a bar, as a reduced ratio
  denominator: bigint;
  beatsPerBar: bigint;
  ticksPerBeat: bigint;
  firstLine: bigint;
  count: bigint | undefined; // undefined for the last run, which runs on
  firstNumber: bigint;
}

const WHOLE_NOTE_TICKS = 4n * 960n;

function sourceBarRuns(stretches: readonly Stretch[], source: string, materialStart: bigint | undefined): SourceBarRun[] {
  const ordered = stretches
    .map((s, index) => ({ s, index }))
    .filter(({ s }) => s.source === source && s.sourceEnd > s.sourceStart)
    .sort((a, b) => (a.s.sourceStart < b.s.sourceStart ? -1 : a.s.sourceStart > b.s.sourceStart ? 1 : a.index - b.index));
  const pieces: { s: Stretch; start: bigint }[] = [];
  for (const { s } of ordered) {
    const covered = pieces[pieces.length - 1]?.s.sourceEnd;
    if (covered !== undefined && s.sourceEnd <= covered) continue;
    pieces.push({ s, start: covered === undefined ? s.sourceStart : big(s.sourceStart, covered) });
  }
  if (materialStart !== undefined && pieces[0] !== undefined && materialStart < pieces[0].start) pieces[0].start = materialStart;
  const runs: SourceBarRun[] = [];
  let number = 1n;
  for (let k = 0; k < pieces.length; k++) {
    const { s, start } = pieces[k]!;
    const beats = BigInt(s.meter.numerator);
    const unit = BigInt(s.meter.denominator);
    const length = beats > 0n && unit > 0n && WHOLE_NOTE_TICKS % unit === 0n ? barLength(s) : undefined;
    if (length === undefined) break;
    const [numerator, denominator] = length;
    const first = firstLine(start, s, numerator, denominator);
    if (first === undefined) break;
    let count: bigint | undefined;
    const next = pieces[k + 1];
    if (next !== undefined) {
      const end = firstLine(next.start, s, numerator, denominator);
      if (end === undefined) break;
      count = big(0n, end - first);
    }
    runs.push({ start, downbeat: s.downbeat, numerator, denominator, beatsPerBar: beats, ticksPerBeat: WHOLE_NOTE_TICKS / unit, firstLine: first, count, firstNumber: number });
    number += count ?? 0n;
  }
  return runs;
}

// Where tick `tick` of a run's grid, counted from its downbeat, lies on
// the source.
function runPosition(run: SourceBarRun, tick: bigint): bigint | undefined {
  const top = product128(tick, run.numerator);
  const bottom = product128(run.denominator, run.beatsPerBar * run.ticksPerBeat);
  const offset = top === undefined || bottom === undefined ? undefined : roundedQuotient(top, bottom);
  const at = offset === undefined ? undefined : run.downbeat + offset;
  return at !== undefined && fits64(at) ? at : undefined;
}

// The tick of a run's grid nearest `position` on the source.
function runTick(run: SourceBarRun, position: bigint): bigint | undefined {
  const scaledOffset = product128(position - run.downbeat, run.denominator);
  const top = scaledOffset === undefined ? undefined : product128(scaledOffset, run.beatsPerBar * run.ticksPerBeat);
  return top === undefined ? undefined : roundedQuotient(top, run.numerator);
}

function sourceBarPosition(runs: readonly SourceBarRun[], position: number[]): bigint | undefined {
  const [bar, beat = 1n, tick = 1n] = position.map(BigInt);
  if (bar === undefined) return undefined;
  const holds = (run: SourceBarRun, line: bigint) => line >= run.firstLine && (run.count === undefined || line < run.firstLine + run.count);
  const k = runs.findIndex((r) => r.firstNumber <= bar && holds(r, r.firstLine + bar - r.firstNumber));
  const run = runs[k];
  if (run === undefined || beat > run.beatsPerBar || tick > run.ticksPerBeat) return undefined;
  const lineTicks = product128(run.firstLine + bar - run.firstNumber, run.beatsPerBar * run.ticksPerBeat);
  if (lineTicks === undefined) return undefined;
  // A bar's line is in the run it starts in, but a tempo change can take
  // over part way through the bar, so each beat after it counts at the
  // tempo of the run that holds it.
  let ticks = lineTicks + (beat - 1n) * run.ticksPerBeat + tick - 1n;
  let at = runPosition(run, ticks);
  for (let current = run, next = runs[k + 1], j = k + 1; next !== undefined && at !== undefined && at > next.start; current = next, next = runs[++j]) {
    const left = runTick(current, next.start);
    const resumed = runTick(next, next.start);
    if (left === undefined || resumed === undefined) return undefined;
    ticks = resumed + ticks - left;
    at = runPosition(next, ticks);
  }
  return at;
}

// MARK: Pieces

// A part of a source window that one stretch plays, in frames at the rate
// asked for, or flicks.
export interface Piece {
  stretch: number; // its place in the order's stretches
  segment: string;
  sourceStart: bigint;
  sourceEnd: bigint;
  songStart: bigint;
  songEnd: bigint;
}

interface MapStretch {
  index: number;
  source: string;
  songStart: bigint;
  songEnd: bigint;
  sourceStart: bigint;
  sourceEnd: bigint | undefined; // at a speed other than 1, where song and source lengths differ
  speed: Fraction;
}

const sourceEndOf = (m: MapStretch) => big(m.sourceStart, m.sourceEnd ?? m.sourceStart + (m.songEnd - m.songStart));
const songFrame = (m: MapStretch, frame: bigint) =>
  m.songStart + (isOne(m.speed) ? frame - m.sourceStart : (scaled(frame - m.sourceStart, inverted(m.speed)) ?? frame - m.sourceStart));

// The stretches that play [start, end) of `source`, in song order, each with
// the part of the window it plays, kept to the passes `only` names: a window
// in doubled bars plays twice, and one a removal took plays nowhere. With
// `rate`, positions are frames at that rate and the stretches are laid out
// in frames first, as the app maps a track's parts; without it, flicks. A
// window with no length plays where its start does, once.
export function songPieces(
  order: SongOrder,
  source: string,
  start: bigint,
  end: bigint,
  options: { only?: readonly string[] | undefined; rate?: number | undefined } = {},
): Piece[] {
  const asked = options.rate ?? FLICKS_PER_SECOND;
  if (!Number.isFinite(asked)) return [];
  const rate = BigInt(Math.round(asked));
  if (rate <= 0n || rate > 1n << 32n) return [];
  const frames = (flicks: bigint) => {
    const r = roundedQuotient(flicks * rate, F);
    return r !== undefined && fits64(r) ? r : undefined;
  };
  const map: MapStretch[] = [];
  for (const [index, s] of order.stretches.entries()) {
    const [songStart, songEnd] = [frames(s.songStart), frames(s.songStart + s.songLength)];
    const [sourceStart, sourceEnd] = [frames(s.sourceStart), frames(s.sourceEnd)];
    if (songStart === undefined || songEnd === undefined || sourceStart === undefined || sourceEnd === undefined) return [];
    if (songStart >= songEnd) continue;
    map.push({
      index,
      source: s.source,
      songStart,
      songEnd,
      sourceStart,
      sourceEnd: isOne(s.speed) ? undefined : sourceEnd,
      speed: s.speed,
    });
  }
  const only = options.only;
  const plays = (m: MapStretch, frame: bigint) => {
    if (only === undefined) return true;
    const position = roundedQuotient(frame * F, rate);
    if (position === undefined || !fits64(position)) return false;
    const played = songPositionOf(order.stretches[m.index]!, position);
    return order.songPositions(m.source, position, only).includes(played);
  };
  const piece = (m: MapStretch, lo: bigint, hi: bigint): Piece => ({
    stretch: m.index,
    segment: order.stretches[m.index]!.segment,
    sourceStart: lo,
    sourceEnd: hi,
    songStart: songFrame(m, lo),
    songEnd: songFrame(m, hi),
  });
  if (end <= start) {
    const found = map.find((m) => m.source === source && m.sourceStart <= start && start < sourceEndOf(m) && plays(m, start));
    return found === undefined ? [] : [piece(found, start, start)];
  }
  return map.flatMap((m) => {
    if (m.source !== source) return [];
    const [limitLo, limitHi] = [m.sourceStart, sourceEndOf(m)];
    const lo = small(big(start, limitLo), limitHi);
    const hi = big(small(end, limitHi), limitLo);
    return lo < hi && plays(m, lo) ? [piece(m, lo, hi)] : [];
  });
}

// What a package's time records hold, in id order, as the hash a song's
// exact time is kept beside.
export function timeHash(texts: string[]): string {
  return createHash('sha256').update(texts.join('\0')).digest('hex');
}
