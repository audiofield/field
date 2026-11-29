import { describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import {
  barsOf,
  fractionProduct,
  ONE,
  parseTimeRecord,
  roundedQuotient,
  songOrder,
  songPieces,
  songPositionOf,
  sourcePositionOf,
  type Addition,
  type Anchor,
  type Entry,
  type Fraction,
  type Removal,
  type SegmentPosition,
  type SongOrder,
  type SourceRange,
  type TimeRecord,
} from './time.js';

// The numbers here are the Field app's own: a bar is two seconds, 120 in
// 4/4 from a source's start, unless a case says otherwise.
const bar = 1_411_200_000n;
const start = (n: number) => BigInt(n - 1) * bar;
const bars = (first: number, last: number): SourceRange => ({ start: start(first), end: start(last + 1) });
const name = (segment: string, n: number): SegmentPosition => ({ segment, position: start(n) });
const anchor = name;
const frac = (numerator: bigint, denominator = 1n): Fraction => ({ numerator, denominator });

type Draft = Omit<Addition, 'id'> | Omit<Removal, 'id'>;
type Drafts = Record<string, Draft>;

function plain(source: string, range: SourceRange, at: Anchor | undefined = 'start', speed: Fraction = ONE): Draft {
  return {
    type: 'addition',
    material: { source, range },
    at,
    tempo: frac(120n),
    meter: { numerator: 4, denominator: 4 },
    speed,
    keepsPitch: true,
  };
}

const s1 = (range: SourceRange, at: Anchor | undefined = 'start', speed: Fraction = ONE) => plain('s1', range, at, speed);

function replacement(entries: Entry[], at?: Anchor, tempo: Fraction = frac(120n), speed: Fraction = ONE): Omit<Addition, 'id'> {
  return { type: 'addition', material: { replaces: entries }, at, tempo, meter: { numerator: 4, denominator: 4 }, speed, keepsPitch: true };
}

const entry = (segment: string, source: string, range: SourceRange, chain: string[] = []): Entry => ({ segment, source, range, chain });

const replacing = (segment: string, range: SourceRange, chain: string[] = [], at?: Anchor) =>
  replacement([entry(segment, 's1', range, chain)], at);

const removal = (segment: string, range: SourceRange, chain: string[] = []): Draft => ({
  type: 'removal',
  removes: [{ segment, range, chain }],
});

const recordsOf = (drafts: Drafts): TimeRecord[] => Object.entries(drafts).map(([id, d]) => ({ ...d, id }) as TimeRecord);

const order = (drafts: Drafts, extents: Record<string, bigint> = {}) => songOrder(recordsOf(drafts), (s) => extents[s]);

// What the song plays, each stretch as its segment and its bars on its
// source, such as `a 1-12`.
const played = (o: SongOrder) => o.stretches.map((s) => `${s.segment} ${s.sourceStart / bar + 1n}-${(s.sourceEnd - 1n) / bar + 1n}`);
const plays = (drafts: Drafts, extents?: Record<string, bigint>) => played(order(drafts, extents));

// Bars 1 to 40 of s1, with bars 9 to 12 doubled.
const doubled: Drafts = { a: s1(bars(1, 40)), repeat: s1(bars(9, 12), anchor('a', 13)) };

function read(id: string, yaml: string, intAsBigInt = false) {
  return parseTimeRecord(id, parseDocument(yaml, { intAsBigInt }).toJS() as Record<string, unknown>);
}

function recordOf(id: string, yaml: string): TimeRecord {
  const r = read(id, yaml);
  if (r === undefined || 'error' in r) throw new Error(`${id} does not read`);
  return r;
}

// The plan's 40-bar song, as its files.
const fortyBarFiles: Record<string, string> = {
  a: 'source: s1\nrange: [0, 56448000000]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n',
  repeat:
    'source: s1\nrange: [11289600000, 16934400000]\nat: { segment: a, position: 16934400000 }\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n',
  b: 'source: 20260101-100000-tablet\nrange: [0, 5644800000]\nat: { segment: a, position: 39513600000 }\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n',
  '20260101-103000-phone': 'type: removal\nsegment: a\nrange: [26812800000, 32457600000]\n',
};
const fortyBars = () => songOrder(Object.entries(fortyBarFiles).map(([id, yaml]) => recordOf(id, yaml)));

const outroFile = `replaces:
  - segment: a
    source: s1
    range: [127008000000, 155232000000]
tempo: 156
meter: { numerator: 4, denominator: 4 }
speed: 1.3
keeps_pitch: true
`;

describe("a song's order", () => {
  it("gives the forty-bar song's four edits as forty-four bars in order", () => {
    const o = fortyBars();
    expect(played(o)).toEqual(['a 1-12', 'repeat 9-12', 'a 13-19', 'a 24-28', 'b 1-4', 'a 29-40']);
    expect(o.length).toBe(44n * bar);
    expect(barsOf(o.stretches).count).toBe(44);
    expect(o.stretches.map((s) => s.songStart)).toEqual([0n, 12n, 16n, 23n, 28n, 32n].map((n) => n * bar));
  });

  it('plays splices at one anchor in id order and keeps a chain together', () => {
    expect(
      plays({
        a: s1(bars(1, 8)),
        x2: plain('q', bars(1, 1), anchor('a', 5)),
        x1: plain('p', bars(1, 2), anchor('a', 5)),
        y: plain('r', bars(1, 1), anchor('x1', 2)),
      }),
    ).toEqual(['a 1-4', 'x1 1-1', 'y 1-1', 'x1 2-2', 'x2 1-1', 'a 5-8']);
  });

  it('plays the segments at the start first, in id order', () => {
    expect(plays({ b: plain('q', bars(1, 1)), a: plain('p', bars(1, 2)) })).toEqual(['a 1-2', 'b 1-1']);
  });

  it('plays a splice inside a cut range where the range was', () => {
    expect(plays({ a: s1(bars(1, 40)), new: plain('p', bars(1, 2), anchor('a', 27)), cut: removal('a', bars(25, 28)) })).toEqual([
      'a 1-24',
      'new 1-2',
      'a 29-40',
    ]);
  });

  it('lands two cuts and two splices at one bar', () => {
    expect(
      plays({
        a: s1(bars(1, 40)),
        one: plain('p', bars(1, 1), anchor('a', 29)),
        two: plain('q', bars(1, 1), anchor('a', 29)),
        'cut-1': removal('a', bars(20, 23)),
        'cut-2': removal('a', bars(33, 36)),
      }),
    ).toEqual(['a 1-19', 'a 24-28', 'one 1-1', 'two 1-1', 'a 29-32', 'a 37-40']);
  });

  it("plays an anchor at a segment's end after it", () => {
    expect(
      plays({ a: s1(bars(1, 4)), b: plain('p', bars(1, 1), { segment: 'a', position: start(5) }), c: plain('q', bars(1, 1)) }),
    ).toEqual(['a 1-4', 'b 1-1', 'c 1-1']);
  });

  it("plays a range with no end to what's on the source", () => {
    const drafts = { a: s1({ start: 0n }), b: plain('p', bars(1, 1), anchor('a', 3)) };
    expect(order(drafts).length).toBe(bar);
    expect(plays(drafts, { s1: start(5) })).toEqual(['a 1-2', 'b 1-1', 'a 3-4']);
    expect(plays(drafts, { s1: start(9) })).toEqual(['a 1-2', 'b 1-1', 'a 3-8']);
  });

  it('never loses a plain addition with no place', () => {
    expect(plays({ a: s1(bars(1, 2)), stray: plain('p', bars(1, 1), undefined) })).toEqual(['a 1-2', 'stray 1-1']);
  });

  it('plays the one addition a of s1 for a package with no time/ files', () => {
    const o = songOrder(undefined, (s) => (s === 's1' ? 8n * bar : undefined), {
      tempo: frac(90n),
      meter: { numerator: 3, denominator: 4 },
    });
    expect(played(o)).toEqual(['a 1-8']);
    expect(o.stretches[0]).toMatchObject({ source: 's1', tempo: frac(90n), meter: { numerator: 3, denominator: 4 } });
  });
});

describe('reading time/ records', () => {
  it('reads the outro as its file says', () => {
    expect(recordOf('outro', outroFile)).toEqual({
      type: 'addition',
      id: 'outro',
      material: { replaces: [entry('a', 's1', { start: 127_008_000_000n, end: 155_232_000_000n })] },
      at: undefined,
      tempo: frac(156n),
      meter: { numerator: 4, denominator: 4 },
      downbeat: undefined,
      speed: frac(13n, 10n),
      keepsPitch: true,
    });
  });

  it('reads additions and removals by type', () => {
    const verse = recordOf('verse', 'type: addition\nsource: s1\nrange: [0]\nat: start\ntempo: 90\n');
    expect(verse).toMatchObject({ type: 'addition', tempo: frac(90n), material: { source: 's1', range: { start: 0n } } });
    const leftOut = recordOf('left-out', 'source: s2\nrange: [0, 5]\nat: start\n');
    expect(leftOut).toMatchObject({ tempo: frac(120n), meter: { numerator: 4, denominator: 4 } });
    expect(recordOf('take-out', 'type: removal\nsegment: verse\nrange: [1, 2]\n')).toEqual({
      type: 'removal',
      id: 'take-out',
      removes: [{ segment: 'verse', range: { start: 1n, end: 2n }, chain: [] }],
    });
  });

  it("reports a type the app doesn't know", () => {
    expect(read('later', 'type: ramp\nsegment: a\n')).toHaveProperty('error');
    expect(read('x', 'type: 3\n')).toHaveProperty('error');
    expect(read('a', 'source: s1\nrange: [0]\nat: start\n')).toMatchObject({ type: 'addition' });
  });

  it('repairs a bad value to absent', () => {
    expect(read('no-range', 'source: s1\nat: start\n')).toBeUndefined();
    expect(read('backwards', 'source: s1\nrange: [5, 1]\nat: start\n')).toBeUndefined();
    expect(read('before-zero', 'source: s1\nrange: [-1, 5]\nat: start\n')).toBeUndefined();
    expect(read('three-ends', 'source: s1\nrange: [1, 2, 3]\nat: start\n')).toBeUndefined();
    expect(read('no-segment', 'type: removal\nrange: [1, 2]\n')).toBeUndefined();
    const fine = recordOf(
      'fine',
      'source: s1\nrange: [0, 8]\nat: somewhere\ntempo: fast\nmeter: { numerator: 0, denominator: 4 }\nspeed: 0\ndownbeat: -3\nkeeps_pitch: maybe\n',
    );
    expect(fine).toMatchObject({
      at: undefined,
      tempo: frac(120n),
      meter: { numerator: 4, denominator: 4 },
      speed: ONE,
      downbeat: undefined,
      keepsPitch: true,
    });
  });

  it("drops an id that isn't a file name", () => {
    expect(parseTimeRecord('../escape', { source: 's1', range: [0] })).toBeUndefined();
  });

  it('reads the records the app writes, chains, downbeats, and lists of removes included', () => {
    const moved = recordOf(
      'moved',
      `replaces:
  - segment: plain
    source: s1
    range: [0, 2822400000]
  - segment: b
    source: s2
    range: [2822400000, 5644800000]
    chain: [a, a-1]
at: { segment: plain, position: 11289600000 }
tempo: 10/3
meter: { numerator: 4, denominator: 4 }
speed: 1.5
keeps_pitch: false
`,
    );
    expect(moved).toEqual({
      type: 'addition',
      id: 'moved',
      material: { replaces: [entry('plain', 's1', bars(1, 2)), entry('b', 's2', bars(3, 4), ['a', 'a-1'])] },
      at: { segment: 'plain', position: start(9) },
      tempo: frac(10n, 3n),
      meter: { numerator: 4, denominator: 4 },
      downbeat: undefined,
      speed: frac(3n, 2n),
      keepsPitch: false,
    });
    expect(
      recordOf('plain', 'source: s1\nrange: [8]\nat: start\ntempo: 120\nmeter: { numerator: 6, denominator: 8 }\ndownbeat: 700\n'),
    ).toMatchObject({
      material: { source: 's1', range: { start: 8n } },
      meter: { numerator: 6, denominator: 8 },
      downbeat: 700n,
    });
    const several = recordOf(
      'several',
      'type: removal\nremoves:\n  - segment: a\n    range: [0, 1411200000]\n  - segment: repeat\n    range: [11289600000, 12700800000]\n',
    );
    expect(several).toEqual({
      type: 'removal',
      id: 'several',
      removes: [
        { segment: 'a', range: bars(1, 1), chain: [] },
        { segment: 'repeat', range: bars(9, 9), chain: [] },
      ],
    });
    // A reader that keeps integers as bigints reads the same.
    expect(read('outro', outroFile, true)).toEqual(recordOf('outro', outroFile));
  });
});

describe('removals', () => {
  it('does nothing for a removal of a segment that is gone', () => {
    expect(plays({ a: s1(bars(1, 4)), cut: removal('gone', bars(1, 2)) })).toEqual(['a 1-4']);
  });

  it('takes a removal across a join as one record', () => {
    const cut: Draft = {
      type: 'removal',
      removes: [
        { segment: 'a', range: bars(11, 12), chain: [] },
        { segment: 'repeat', range: bars(9, 10), chain: [] },
      ],
    };
    expect(plays({ ...doubled, cut })).toEqual(['a 1-10', 'repeat 11-12', 'a 13-40']);
  });

  it('removes nothing inside a range a replacement wins', () => {
    expect(plays({ a: s1(bars(1, 8)), r: replacing('a', bars(3, 6)), cut: removal('a', bars(4, 5)) })).toEqual(['a 1-2', 'r 3-6', 'a 7-8']);
  });

  it('removes from a replacement a removal names', () => {
    expect(plays({ a: s1(bars(1, 8)), r: replacing('a', bars(3, 6)), cut: removal('r', bars(4, 5)) })).toEqual([
      'a 1-2',
      'r 3-3',
      'r 6-6',
      'a 7-8',
    ]);
  });
});

describe('missing anchors and cycles', () => {
  it('plays a segment anchored in one that is missing at the end, with what is anchored in it', () => {
    const o = order({
      a: s1(bars(1, 4)),
      late: plain('p', bars(1, 2), anchor('not-here', 1)),
      inside: plain('q', bars(1, 1), anchor('late', 2)),
    });
    expect(played(o)).toEqual(['a 1-4', 'late 1-1', 'inside 1-1', 'late 2-2']);
    expect(o.atEnd).toEqual(['late']);
  });

  it('lands an anchor where it names once that segment arrives', () => {
    const drafts: Drafts = { a: s1(bars(1, 4)), late: plain('p', bars(1, 1), anchor('b', 1)) };
    expect(plays(drafts)).toEqual(['a 1-4', 'late 1-1']);
    expect(plays({ ...drafts, b: plain('q', bars(1, 2), anchor('a', 3)) })).toEqual(['a 1-2', 'late 1-1', 'b 1-2', 'a 3-4']);
  });

  it('plays a move whose anchor is missing at the end, and its material once', () => {
    expect(plays({ a: s1(bars(1, 4)), move: replacing('a', bars(2, 2), [], anchor('not-here', 1)) })).toEqual([
      'a 1-1',
      'a 3-4',
      'move 2-2',
    ]);
  });

  it('breaks a cycle of anchors at its highest id', () => {
    const o = order({
      a: s1(bars(1, 10)),
      m1: replacing('a', bars(3, 4), [], anchor('a', 7)),
      m2: replacing('a', bars(7, 8), [], anchor('a', 3)),
    });
    expect(played(o)).toEqual(['a 1-2', 'a 5-6', 'a 9-10', 'm1 3-4', 'm2 7-8']);
    expect(o.atEnd).toEqual(['m2']);
  });

  it('takes an anchor inside itself as a cycle', () => {
    expect(plays({ a: s1(bars(1, 4)), move: replacing('a', bars(2, 3), [], anchor('a', 3)) })).toEqual(['a 1-1', 'a 4-4', 'move 2-3']);
  });

  it('plays replacements that name each other once', () => {
    const o = order({ a: s1(bars(1, 4)), x: replacing('y', bars(1, 2)), y: replacing('x', bars(1, 2)) });
    expect(o.stretches.filter((s) => s.segment !== 'a').reduce((sum, s) => sum + s.songLength, 0n)).toBe(2n * bar);
  });
});

describe('which replacement wins', () => {
  it('gives each position to the highest id', () => {
    expect(plays({ a: s1(bars(1, 4)), r1: replacing('a', bars(2, 3)), r2: replacing('a', bars(2, 3)) })).toEqual([
      'a 1-1',
      'r2 2-3',
      'a 4-4',
    ]);
  });

  it('plays every position of overlapping replacements once', () => {
    expect(plays({ a: s1(bars(1, 40)), r1: replacing('a', bars(33, 40)), r2: replacing('a', bars(37, 40)) })).toEqual([
      'a 1-32',
      'r1 33-36',
      'r2 37-40',
    ]);
    expect(plays({ a: s1(bars(1, 40)), r2: replacing('a', bars(33, 40)), r1: replacing('a', bars(37, 40)) })).toEqual([
      'a 1-32',
      'r2 33-40',
    ]);
  });

  it('keeps the material of an overlap in order', () => {
    const with2 = (r1: SourceRange, r2: SourceRange) => plays({ a: s1(bars(1, 10)), r1: replacing('a', r1), r2: replacing('a', r2) });
    expect(with2(bars(3, 8), bars(3, 5))).toEqual(['a 1-2', 'r2 3-5', 'r1 6-8', 'a 9-10']);
    expect(with2(bars(3, 8), bars(5, 6))).toEqual(['a 1-2', 'r1 3-4', 'r2 5-6', 'r1 7-8', 'a 9-10']);
    expect(with2(bars(3, 6), bars(5, 8))).toEqual(['a 1-2', 'r1 3-4', 'r2 5-8', 'a 9-10']);
    expect(with2(bars(5, 8), bars(3, 6))).toEqual(['a 1-2', 'r2 3-6', 'r1 7-8', 'a 9-10']);
  });

  it('plays the last of a chain and resolves a name through it', () => {
    const o = order({
      a: s1(bars(1, 8)),
      x1: replacing('a', bars(3, 6)),
      x2: replacing('x1', bars(3, 6)),
      x3: replacing('x2', bars(3, 6)),
    });
    expect(played(o)).toEqual(['a 1-2', 'x3 3-6', 'a 7-8']);
    for (const link of ['a', 'x1', 'x2', 'x3']) expect(o.resolved(name(link, 4))?.segment).toBe('x3');
    expect(o.resolved(name('a', 7))?.segment).toBe('a');
  });

  it('plays the newest replacement overall, and resolves a name in the other chain to it', () => {
    const drafts: Drafts = {
      a: s1(bars(1, 8)),
      x1: replacing('a', bars(3, 6)),
      x3: replacing('x1', bars(3, 6)),
      x5: replacing('x3', bars(3, 6)),
      x2: replacing('a', bars(3, 6)),
      x4: replacing('x2', bars(3, 6)),
    };
    const o = order(drafts);
    expect(played(o)).toEqual(['a 1-2', 'x5 3-6', 'a 7-8']);
    for (const link of ['a', 'x1', 'x2', 'x3', 'x4', 'x5']) expect(o.resolved(name(link, 4))?.segment).toBe('x5');
    expect(plays({ ...drafts, new: plain('p', bars(1, 1), anchor('x4', 5)) })).toEqual(['a 1-2', 'x5 3-4', 'new 1-1', 'x5 5-6', 'a 7-8']);
  });

  it('places no replacement in a cycle when ids sort out of order with their chains', () => {
    const o = order({
      a: s1(bars(1, 10)),
      outro: replacing('a', bars(3, 4)),
      b: replacing('outro', bars(3, 4)),
      c: replacing('a', bars(3, 4)),
    });
    expect(played(o)).toEqual(['a 1-2', 'c 3-4', 'a 5-10']);
    expect(o.atEnd).toEqual([]);
  });

  it('lets a timestamped replacement of a hand-named one beat it', () => {
    const o = order({ a: s1(bars(1, 8)), outro: replacing('a', bars(5, 8)), '20260102-120000-phone': replacing('outro', bars(5, 8)) });
    expect(played(o)).toEqual(['a 1-4', '20260102-120000-phone 5-8']);
    expect(o.resolved(name('outro', 6))?.segment).toBe('20260102-120000-phone');
  });

  it("lets a timestamped replacement of a converted song's addition beat it", () => {
    expect(
      plays({
        a: s1(bars(1, 8)),
        '20260102-120000-phone': replacing('a', bars(3, 6)),
        '20260102-130000-ipad': replacing('20260102-120000-phone', bars(3, 4)),
        chorus: replacing('20260102-120000-phone', bars(5, 6)),
        '20260102-140000-phone': replacing('chorus', bars(5, 6)),
      }),
    ).toEqual(['a 1-2', '20260102-130000-ipad 3-4', '20260102-140000-phone 5-6', 'a 7-8']);
  });

  const sameSecond = (n: number) => '20260103-120000-abcd1234' + (n === 1 ? '' : `-${n}`);

  it('orders replacements made in one second by their suffix as a number', () => {
    const o = order({
      a: s1(bars(1, 8)),
      [sameSecond(9)]: replacing('a', bars(3, 6)),
      [sameSecond(10)]: replacing('a', bars(3, 6)),
      [sameSecond(12)]: replacing('a', bars(5, 6)),
    });
    expect(played(o)).toEqual(['a 1-2', `${sameSecond(10)} 3-4`, `${sameSecond(12)} 5-6`, 'a 7-8']);
    expect(o.resolved(name(sameSecond(9), 3))?.segment).toBe(sameSecond(10));
  });

  it('plays splices made in one second in the order they were made', () => {
    const spliced = plays({
      a: s1(bars(1, 4)),
      [sameSecond(12)]: plain('p12', bars(1, 1), anchor('a', 3)),
      [sameSecond(9)]: plain('p9', bars(1, 1), anchor('a', 3)),
      [sameSecond(10)]: plain('p10', bars(1, 1), anchor('a', 3)),
    });
    expect(spliced.map((s) => s.split(' ')[0])).toEqual(['a', sameSecond(9), sameSecond(10), sameSecond(12), 'a']);
    const started = order({
      [sameSecond(12)]: plain('p12', bars(1, 1)),
      [sameSecond(9)]: plain('p9', bars(1, 1)),
      [sameSecond(10)]: plain('p10', bars(1, 1)),
      [sameSecond(1)]: plain('p1', bars(1, 1)),
    });
    expect(started.stretches.map((s) => s.source)).toEqual(['p1', 'p9', 'p10', 'p12']);
  });

  it('lets the newest replacement win only where it reaches', () => {
    expect(
      plays({ a: s1(bars(1, 8)), x1: replacing('a', bars(3, 6)), x3: replacing('x1', bars(3, 4)), x2: replacing('a', bars(3, 6)) }),
    ).toEqual(['a 1-2', 'x3 3-4', 'x2 5-6', 'a 7-8']);
  });

  it('keeps a splice inside a retempoed section inside the replacement', () => {
    expect(plays({ a: s1(bars(1, 8)), new: plain('p', bars(1, 1), anchor('a', 4)), retempo: replacing('a', bars(3, 6)) })).toEqual([
      'a 1-2',
      'retempo 3-3',
      'new 1-1',
      'retempo 4-6',
      'a 7-8',
    ]);
  });

  it('moves a splice inside a moved section with it', () => {
    expect(
      plays({ a: s1(bars(1, 10)), new: plain('p', bars(1, 1), anchor('a', 8)), move: replacing('a', bars(7, 9), [], anchor('a', 3)) }),
    ).toEqual(['a 1-2', 'move 7-7', 'new 1-1', 'move 8-9', 'a 3-6', 'a 10-10']);
  });

  it('plays a section two moves name once', () => {
    expect(
      plays({ a: s1(bars(1, 10)), m1: replacing('a', bars(5, 6), [], anchor('a', 1)), m2: replacing('a', bars(5, 6), [], anchor('a', 9)) }),
    ).toEqual(['a 1-4', 'a 7-8', 'm2 5-6', 'a 9-10']);
  });

  it("plays a replacement's ranges across a join in its list's order", () => {
    expect(
      plays({
        a: s1(bars(1, 12)),
        b: plain('p', bars(1, 4), anchor('a', 9)),
        r: replacement([entry('a', 's1', bars(7, 8)), entry('b', 'p', bars(1, 2))]),
      }),
    ).toEqual(['a 1-6', 'r 7-8', 'r 1-2', 'b 3-4', 'a 9-12']);
  });
});

describe('chains in entries', () => {
  // A section retempoed three times, with a splice named in each link, and
  // the same after compaction took x1's and x2's records into x3's chain.
  const chainWithFiles: Drafts = {
    a: s1(bars(1, 8)),
    x1: replacing('a', bars(3, 6)),
    x2: replacing('x1', bars(3, 6)),
    x3: replacing('x2', bars(3, 6)),
    'in-a': plain('p', bars(1, 1), anchor('a', 4)),
    'in-x1': plain('q', bars(1, 1), anchor('x1', 5)),
  };
  const { x1: _x1, x2: _x2, ...kept } = chainWithFiles;
  const chainFolded: Drafts = { ...kept, x3: replacing('x2', bars(3, 6), ['a', 'x1']) };

  it("plays and resolves the same with its links' records present or removed", () => {
    const [withFiles, folded] = [order(chainWithFiles), order(chainFolded)];
    expect(played(folded)).toEqual(['a 1-2', 'x3 3-3', 'in-a 1-1', 'x3 4-4', 'in-x1 1-1', 'x3 5-6', 'a 7-8']);
    expect(withFiles.stretches).toEqual(folded.stretches);
    for (const link of ['a', 'x1', 'x2', 'x3']) {
      for (let n = 3; n <= 6; n++) {
        expect(withFiles.resolved(name(link, n))?.segment).toBe('x3');
        expect(folded.resolved(name(link, n))?.segment).toBe('x3');
        expect(withFiles.songPosition(name(link, n))).toBe(folded.songPosition(name(link, n)));
      }
    }
  });

  it('resolves a record arriving late that names a link only a chain holds', () => {
    const late: Drafts = { 'late-splice': plain('r', bars(1, 1), anchor('x1', 3)), 'z-late': replacing('x1', bars(6, 6)) };
    const [withFiles, folded] = [order({ ...chainWithFiles, ...late }), order({ ...chainFolded, ...late })];
    expect(played(folded)).toEqual(played(withFiles));
    expect(folded.stretches).toEqual(withFiles.stretches);
    expect(folded.resolved(name('x3', 6))?.segment).toBe('z-late');
    expect(folded.resolved(name('a', 3))?.segment).toBe('x3');
  });

  it("plays a chain's head where the addition that places it does", () => {
    expect(
      plays({
        a: s1(bars(1, 8)),
        b: plain('p', bars(1, 4), anchor('a', 5)),
        c: plain('q', bars(1, 1), anchor('a', 5)),
        x2: replacement([entry('x1', 'p', bars(1, 4), ['b'])]),
      }),
    ).toEqual(['a 1-4', 'x2 1-4', 'c 1-1', 'a 5-8']);
    expect(
      plays({ a: s1(bars(1, 8)), m: replacing('a', bars(2, 3), [], anchor('a', 7)), x2: replacing('x1', bars(2, 3), ['a', 'm']) }),
    ).toEqual(['a 1-1', 'a 4-6', 'x2 2-3', 'a 7-8']);
  });

  it('plays a replacement with nothing left to name at the end', () => {
    expect(plays({ a: s1(bars(1, 4)), r: replacing('repeat', bars(1, 2)) })).toEqual(['a 1-4', 'r 1-2']);
  });

  it("keeps a replacement past an open range's end in its place", () => {
    expect(plays({ a: s1({ start: 0n }), after: plain('p', bars(1, 1)), r: replacing('a', bars(5, 6)) }, { s1: start(3) })).toEqual([
      'a 1-2',
      'r 5-6',
      'after 1-1',
    ]);
  });

  it('keeps a replacement on a shrunk second source after the first', () => {
    const drafts: Drafts = {
      a: s1(bars(1, 4)),
      b: plain('p', { start: 0n }, { segment: 'a', position: start(5) }),
      r: replacement([entry('a', 's1', bars(1, 4)), entry('b', 'p', { start: 0n })]),
      z: replacement([entry('r', 'p', bars(2, 3))]),
    };
    expect(plays(drafts, { p: start(5) })).toEqual(['r 1-4', 'r 1-1', 'z 2-3', 'r 4-4']);
    expect(plays(drafts, { p: 0n })).toEqual(['r 1-4', 'z 2-3']);
  });

  it("keeps a replacement of one of a segment's ranges on one source in that range", () => {
    const drafts: Drafts = {
      a: s1({ start: 0n }),
      b: plain('p', bars(1, 2), anchor('a', 3)),
      r: replacement([entry('a', 's1', bars(1, 2)), entry('b', 'p', bars(1, 2)), entry('a', 's1', { start: start(3) })]),
      z: replacing('r', bars(4, 4)),
    };
    expect(plays(drafts, { s1: start(6) })).toEqual(['r 1-2', 'r 1-2', 'r 3-3', 'z 4-4', 'r 5-5']);
    expect(plays(drafts, { s1: start(3) })).toEqual(['r 1-2', 'r 1-2', 'z 4-4']);
  });

  it('stands a shrunk replacement of a removed link where its chain does', () => {
    const drafts: Drafts = {
      a: s1({ start: 0n }),
      after: plain('p', bars(1, 1)),
      r: replacement([entry('x', 's1', { start: start(5) }, ['a'])]),
      z: replacing('r', bars(6, 6)),
    };
    expect(plays(drafts, { s1: start(8) })).toEqual(['a 1-4', 'r 5-5', 'z 6-6', 'r 7-7', 'after 1-1']);
    expect(plays(drafts, { s1: start(5) })).toEqual(['a 1-4', 'z 6-6', 'after 1-1']);
  });

  it('keeps a replacement of a shrunk pass in that pass', () => {
    const drafts: Drafts = {
      a: s1({ start: 0n }),
      repeat: s1({ start: 0n }),
      r: replacement([entry('repeat', 's1', { start: start(5) }), entry('a', 's1', { start: start(5) })]),
      x1: replacing('r', bars(6, 6), ['a']),
      x2: replacing('r', bars(7, 7), ['repeat']),
    };
    expect(plays(drafts, { s1: start(9) })).toEqual(['a 1-4', 'repeat 1-4', 'r 5-6', 'x2 7-7', 'r 8-8', 'r 5-5', 'x1 6-6', 'r 7-8']);
    expect(plays(drafts, { s1: start(5) })).toEqual(['a 1-4', 'repeat 1-4', 'x2 7-7', 'x1 6-6']);
  });

  it('keeps the place of a replacement whose ranges all shrank', () => {
    const drafts: Drafts = {
      a: s1({ start: 0n }),
      after: plain('p', bars(1, 1)),
      r: replacement([entry('a', 's1', { start: start(5) })]),
      z: replacing('r', bars(6, 6)),
    };
    expect(plays(drafts, { s1: start(9) })).toEqual(['a 1-4', 'r 5-5', 'z 6-6', 'r 7-8', 'after 1-1']);
    expect(plays(drafts, { s1: start(5) })).toEqual(['a 1-4', 'z 6-6', 'after 1-1']);
  });
});

describe('a replacement of both passes of a double', () => {
  const bothPasses: Drafts = { ...doubled, fast: replacement([entry('a', 's1', bars(9, 12)), entry('repeat', 's1', bars(9, 12))]) };

  it('plays both passes in their place', () => {
    const o = order(bothPasses);
    expect(played(o)).toEqual(['a 1-8', 'fast 9-12', 'fast 9-12', 'a 13-40']);
    expect(o.stretches.map((s) => s.entry)).toEqual([0, 0, 1, 0]);
  });

  it("resolves a name of each pass to that pass's entry", () => {
    const o = order(bothPasses);
    expect(o.resolved(name('a', 10))).toEqual({ segment: 'fast', entry: 0 });
    expect(o.resolved(name('repeat', 10))).toEqual({ segment: 'fast', entry: 1 });
    expect(o.songPosition(name('a', 10))).toBe(start(10));
    expect(o.songPosition(name('repeat', 10))).toBe(start(14));
  });

  it('takes a name of the replacement where it plays twice as its first entry', () => {
    const o = order(bothPasses);
    expect(o.resolved(name('fast', 10))?.entry).toBe(0);
    expect(o.songPosition(name('fast', 10))).toBe(start(10));
  });

  it('replaces one pass alone with a replacement of that pass', () => {
    const o = order({ ...bothPasses, slip: replacing('fast', bars(10, 10), ['repeat']) });
    expect(played(o)).toEqual(['a 1-8', 'fast 9-12', 'fast 9-9', 'slip 10-10', 'fast 11-12', 'a 13-40']);
    expect(o.resolved(name('repeat', 10))?.segment).toBe('slip');
    expect(o.resolved(name('a', 10))?.segment).toBe('fast');
  });

  it('keeps a splice in one pass in that pass', () => {
    expect(plays({ ...bothPasses, new: plain('p', bars(1, 1), anchor('repeat', 11)) })).toEqual([
      'a 1-8',
      'fast 9-12',
      'fast 9-10',
      'new 1-1',
      'fast 11-12',
      'a 13-40',
    ]);
  });

  it("reads both passes the same with the replacement's record folded", () => {
    const withFile: Drafts = {
      ...bothPasses,
      slip: replacement([entry('fast', 's1', bars(9, 12), ['a']), entry('fast', 's1', bars(9, 12), ['repeat'])]),
    };
    const { fast: _fast, ...folded } = withFile;
    expect(order(folded).stretches).toEqual(order(withFile).stretches);
    for (const [pass, n] of [
      ['a', 0],
      ['repeat', 1],
      ['fast', 0],
      ['slip', 0],
    ] as const) {
      expect(order(folded).resolved(name(pass, 10))?.entry).toBe(n);
      expect(order(withFile).resolved(name(pass, 10))?.entry).toBe(n);
    }
  });

  it('removes from the pass a removal names, and from the first entry where it names none', () => {
    expect(plays({ ...bothPasses, deleted: removal('fast', bars(10, 10), ['repeat']) })).toEqual([
      'a 1-8',
      'fast 9-12',
      'fast 9-9',
      'fast 11-12',
      'a 13-40',
    ]);
    expect(plays({ ...bothPasses, deleted: removal('fast', bars(10, 10)) })).toEqual([
      'a 1-8',
      'fast 9-9',
      'fast 11-12',
      'fast 9-12',
      'a 13-40',
    ]);
  });
});

describe('numbers', () => {
  it('rounds a quotient to the nearest, a half up, negatives included', () => {
    expect([5n, -1n, -3n, -5n, 7n].map((n) => roundedQuotient(n, 2n))).toEqual([3n, 0n, -1n, -2n, 4n]);
    expect(roundedQuotient(1n, 0n)).toBeUndefined();
  });

  it('shortens a sped-up stretch by one rounding', () => {
    const outro = recordOf('outro', outroFile);
    const o = songOrder([{ ...(s1({ start: 0n, end: 155_232_000_000n }) as Omit<Addition, 'id'>), id: 'a' }, outro]);
    expect(o.stretches.map((s) => s.segment)).toEqual(['a', 'outro']);
    expect(o.stretches.map((s) => s.songLength)).toEqual([127_008_000_000n, 21_710_769_231n]);
    expect(o.length).toBe(127_008_000_000n + 21_710_769_231n);
    expect(o.stretches[1]).toMatchObject({ tempo: frac(156n), keepsPitch: true });
  });

  it('accumulates no rounding across stretches', () => {
    const o = order({ a: s1({ start: 0n, end: 1_000n }, 'start', frac(13n, 10n)), cut: removal('a', { start: 333n, end: 334n }) });
    expect(o.stretches.map((s) => s.songLength)).toEqual([256n, 512n]);
    expect(o.stretches[1]!.songStart).toBe(256n);
    expect(o.length).toBe(768n);
  });

  it('joins the cells of one pass, so a cell boundary rounds nothing', () => {
    const at = (position: bigint) =>
      order({ a: s1({ start: 0n, end: 10n }, 'start', frac(3n)), nothing: plain('p', { start: 0n, end: 0n }, { segment: 'a', position }) });
    expect(at(4n).stretches).toHaveLength(1);
    expect(at(4n).length).toBe(3n);
    expect(at(5n).length).toBe(3n);
  });

  it('maps positions both ways', () => {
    const o = fortyBars();
    expect(o.sourcePositionAt(start(13))).toEqual({ source: 's1', position: start(9) });
    expect(o.stretchAt(start(13))?.segment).toBe('repeat');
    expect(o.sourcePositionAt(start(29))).toEqual({ source: '20260101-100000-tablet', position: 0n });
    expect(o.sourcePositionAt(o.length)).toBeUndefined();
    expect(o.sourcePositionAt(-1n)).toBeUndefined();
  });

  it('maps positions at a speed by the one rule', () => {
    const s = order({ a: s1({ start: 100n, end: 1_100n }, 'start', frac(13n, 10n)) }).stretches[0]!;
    expect(s.songLength).toBe(769n);
    expect([100n, 1_100n, 113n].map((p) => songPositionOf(s, p))).toEqual([0n, 769n, 10n]);
    expect([10n, 768n].map((p) => sourcePositionOf(s, p))).toEqual([113n, 1_098n]);
  });

  it('cancels a placement in a sped-up segment to exactly one', () => {
    const s = order({ a: s1(bars(1, 4), 'start', frac(13n, 10n)) }).stretches[0]!;
    expect(fractionProduct(s.speed, frac(10n, 13n))).toEqual(ONE);
  });

  it("doesn't overflow at the limits", () => {
    const top = (1n << 63n) - 2n;
    const o = order({ a: s1({ start: 0n, end: top }) });
    expect(o.length).toBe(top);
    expect(o.songPosition({ segment: 'a', position: top - 5n })).toBe(top - 5n);
    expect(barsOf(o.stretches).count).toBeGreaterThan(0);
    expect(order({ a: s1({ start: 0n, end: top }, 'start', frac(1n, (1n << 31n) - 1n)) }).length).toBe(0n);
  });
});

describe('bars', () => {
  it('renumbers the bars after a cut', () => {
    const o = order({ a: s1(bars(1, 10)), cut: removal('a', bars(3, 4)) });
    const b = barsOf(o.stretches);
    expect(b.count).toBe(8);
    expect([0n, start(2), start(3)].map((p) => b.at(p))).toEqual([1, 2, 3]);
    expect(b.start(3)).toBe(start(3));
    expect(o.sourcePositionAt(start(3))?.position).toBe(start(5));
    expect(b.start(8)).toBe(start(8));
    expect(b.start(9)).toBeUndefined();
  });

  it('renumbers the bars after inserted bars', () => {
    const o = order({ a: s1(bars(1, 4)), b: plain('p', bars(1, 2), anchor('a', 3)) });
    expect(barsOf(o.stretches).count).toBe(6);
    expect(barsOf(o.stretches).at(start(3))).toBe(3);
    expect(o.sourcePositionAt(start(5))?.position).toBe(start(3));
  });

  it('starts no bar at a join between two bar lines', () => {
    const half = bar / 2n;
    const o = order({ a: s1(bars(1, 4)), cut: removal('a', { start: start(2) + half, end: start(3) + half }) });
    const b = barsOf(o.stretches);
    expect(o.stretches).toHaveLength(2);
    expect(b.count).toBe(3);
    expect(b.at(start(2) + half)).toBe(2);
    expect(b.start(3)).toBe(start(3) + half - bar + half);
  });

  it('moves the bar lines to a downbeat inside a segment', () => {
    const half = bar / 2n;
    const b = barsOf(order({ a: { ...(s1(bars(1, 3)) as Omit<Addition, 'id'>), downbeat: half } }).stretches);
    expect(b.count).toBe(3);
    expect(b.at(0n)).toBe(0);
    expect(b.start(1)).toBe(half);
    expect(b.start(2)).toBe(half + bar);
    expect([half, half + bar - 1n, half + bar].map((p) => b.at(p))).toEqual([1, 1, 2]);
  });

  it('runs bar lines both ways from the downbeat', () => {
    const b = barsOf(order({ a: { ...(s1(bars(1, 4)) as Omit<Addition, 'id'>), downbeat: start(3) } }).stretches);
    expect(b.count).toBe(4);
    expect(b.start(1)).toBe(0n);
  });

  it('starts a segment without a downbeat on one', () => {
    const b = barsOf(order({ a: plain('p', { start: 700_000_000n, end: 700_000_000n + 2n * bar }) }).stretches);
    expect(b.count).toBe(2);
    expect(b.at(0n)).toBe(1);
    expect(b.start(2)).toBe(bar);
  });

  it("follows a meter's tempo in quarter notes", () => {
    const sixEight = { ...(s1({ start: 0n, end: 2n * 1_058_400_000n }) as Omit<Addition, 'id'>), meter: { numerator: 6, denominator: 8 } };
    const b = barsOf(order({ a: sixEight }).stretches);
    expect(b.count).toBe(2);
    expect(b.start(2)).toBe(1_058_400_000n);
  });

  it('keeps the bars on the audio at a speed', () => {
    const fast = { ...replacing('a', bars(3, 4)), tempo: frac(156n), speed: frac(13n, 10n) };
    const o = order({ a: s1(bars(1, 4)), fast });
    const b = barsOf(o.stretches);
    expect(b.count).toBe(4);
    const fourth = b.start(4)!;
    expect(fourth).toBe(start(3) + 1_085_538_462n);
    const back = o.sourcePositionAt(fourth)!.position - start(4);
    expect(back >= -1n && back <= 1n).toBe(true);
  });

  it("moves the bars over the audio for a tempo change that doesn't stretch", () => {
    const o = order({ a: s1(bars(1, 2)), corrected: { ...replacing('a', bars(1, 2)), tempo: frac(118n) } });
    expect(o.length).toBe(2n * bar);
    expect(barsOf(o.stretches).start(2)).toBe(roundedQuotient(705_600_000n * 240n, 118n));
  });

  it('starts an entry on another source on a downbeat', () => {
    const half = bar / 2n;
    const o = order({
      a: s1(bars(1, 4)),
      b: plain('p', { start: half, end: half + 2n * bar }, anchor('a', 3)),
      r: replacement([entry('a', 's1', bars(2, 2)), entry('b', 'p', { start: half, end: half + bar })]),
    });
    expect(o.stretches.map((s) => s.segment)).toEqual(['a', 'r', 'r', 'b', 'a']);
    expect(barsOf(o.stretches).count).toBe(6);
    expect(barsOf(o.stretches).start(3)).toBe(start(3));
  });
});

describe("loops' and skips' ends", () => {
  const span = (o: SongOrder, from: SegmentPosition, to: SegmentPosition) => o.span(from, to);
  const range = (a: bigint, b: bigint) => ({ start: a, end: b });

  it('names what plays from a join and up to it', () => {
    const o = order(doubled);
    expect(span(o, name('a', 9), name('a', 13))).toEqual(range(start(9), start(13)));
    expect(span(o, name('repeat', 9), name('repeat', 13))).toEqual(range(start(13), start(17)));
    expect(span(o, name('a', 11), name('repeat', 11))).toEqual(range(start(11), start(15)));
    expect(span(o, name('a', 13), name('a', 15))).toEqual(range(start(17), start(19)));
  });

  it('never reads an end at a join as a start after it', () => {
    const o = order(doubled);
    expect(o.songPosition(name('a', 13), 'upTo')).toBe(start(13));
    expect(o.songPosition(name('a', 13), 'from')).toBe(start(17));
  });

  it('follows a replacement into it', () => {
    const o = order({ ...doubled, fast: { ...replacing('a', bars(13, 16)), speed: frac(2n) } });
    expect(span(o, name('a', 13), name('a', 17))).toEqual(range(start(17), start(17) + 2n * bar));
    expect(span(o, name('a', 15), name('a', 17))).toEqual(range(start(17) + bar, start(17) + 2n * bar));
  });

  it("marks a cut's place for an end in the cut range", () => {
    const o = order({ a: s1(bars(1, 40)), cut: removal('a', bars(20, 23)) });
    expect(o.songPosition(name('a', 21))).toBe(start(20));
    expect(o.songPosition(name('a', 21), 'upTo')).toBe(start(20));
    expect(span(o, name('a', 21), name('a', 25))).toEqual(range(start(20), start(21)));
  });

  it('does nothing where a segment is gone', () => {
    const o = order({ a: s1(bars(1, 8)) });
    expect(span(o, name('repeat', 1), name('repeat', 3))).toBeUndefined();
    expect(span(o, name('a', 1), name('repeat', 3))).toBeUndefined();
    expect(span(o, name('repeat', 1), name('a', 3))).toBeUndefined();
  });

  it('plays a splice anchored inside the span inside it', () => {
    expect(span(order({ a: s1(bars(1, 8)), new: plain('p', bars(1, 2), anchor('a', 4)) }), name('a', 3), name('a', 5))).toEqual(
      range(start(3), start(7)),
    );
  });

  it('shortens the span by a removal inside it', () => {
    expect(span(order({ a: s1(bars(1, 8)), cut: removal('a', bars(4, 4)) }), name('a', 3), name('a', 6))).toEqual(
      range(start(3), start(5)),
    );
  });

  it('does nothing once a move puts the end before the start', () => {
    expect(span(order({ a: s1(bars(1, 10)) }), name('a', 5), name('a', 9))).toBeDefined();
    expect(
      span(order({ a: s1(bars(1, 10)), m: replacing('a', bars(5, 6), [], anchor('a', 10)) }), name('a', 5), name('a', 9)),
    ).toBeUndefined();
  });
});

describe('markers', () => {
  const at = (n: number) => start(n);

  it('shows in every pass that plays its position', () => {
    const o = order(doubled);
    expect(o.songPositions('s1', at(10))).toEqual([at(10), at(14)]);
    expect(o.songPositions('s1', at(20))).toEqual([at(24)]);
    expect(o.songPositions('other', 0n)).toEqual([]);
  });

  it('shows in the pass only: names alone', () => {
    const o = order(doubled);
    expect(o.songPositions('s1', at(10), ['repeat'])).toEqual([at(14)]);
    expect(o.songPositions('s1', at(10), ['a'])).toEqual([at(10)]);
    expect(o.songPositions('s1', at(10), ['a', 'repeat'])).toEqual([at(10), at(14)]);
    expect(o.songPositions('s1', at(10), ['gone'])).toEqual([]);
  });

  it('follows an only: tag into a replacement', () => {
    const o = order({ ...doubled, fast: replacement([entry('a', 's1', bars(9, 12)), entry('repeat', 's1', bars(9, 12))]) });
    expect(o.songPositions('s1', at(10))).toEqual([at(10), at(14)]);
    expect(o.songPositions('s1', at(10), ['repeat'])).toEqual([at(14)]);
    expect(o.songPositions('s1', at(10), ['fast'])).toEqual([at(10)]);
  });

  it('shows nothing in a cut range, and shows at the very end of what plays', () => {
    const o = order({ a: s1({ start: 0n }), cut: removal('a', bars(2, 3)) }, { s1: at(5) });
    expect(o.songPositions('s1', at(3))).toEqual([]);
    expect(o.songPositions('s1', at(2))).toEqual([]);
    expect(o.songPositions('s1', at(5))).toEqual([at(3)]);
    expect(o.songPositions('s1', at(5), ['a'])).toEqual([at(3)]);
  });
});

describe('pieces of a source window', () => {
  // Seconds, in flicks; the double plays s1 16–24 at song 16–24 and again at
  // 24–32, and s1 24 on from song 32.
  const sec = 705_600_000n;
  const secs = (from: bigint, to: bigint): SourceRange => ({ start: from * sec, end: to * sec });
  const a = s1({ start: 0n });
  const doubledSecs: Drafts = { a, repeat: s1(secs(16n, 24n), { segment: 'a', position: 24n * sec }) };
  const song = (pieces: ReturnType<typeof songPieces>, unit = sec) => pieces.map((p) => [p.songStart / unit, p.songEnd / unit]);

  it('plays a window across a double in each pass', () => {
    const o = order(doubledSecs, { s1: 30n * sec });
    const pieces = songPieces(o, 's1', 10n * sec, 30n * sec);
    expect(song(pieces)).toEqual([
      [10n, 24n],
      [24n, 32n],
      [32n, 38n],
    ]);
    expect(pieces.map((p) => p.sourceStart / sec)).toEqual([10n, 16n, 24n]);
    expect(pieces.map((p) => p.segment)).toEqual(['a', 'repeat', 'a']);
    const frames = songPieces(o, 's1', 10n * 48000n, 30n * 48000n, { rate: 48000 });
    expect(song(frames, 48000n)).toEqual(song(pieces));
  });

  it('keeps a window tagged only: to its pass, and one naming a pass that is gone nowhere', () => {
    const o = order(doubledSecs, { s1: 24n * sec });
    expect(song(songPieces(o, 's1', 16n * sec, 24n * sec, { only: ['repeat'] }))).toEqual([[24n, 32n]]);
    expect(songPieces(o, 's1', 16n * sec, 24n * sec, { only: ['gone'] })).toEqual([]);
  });

  it('plays a window across a cut on either side of it', () => {
    const o = order({ a, cut: removal('a', secs(20n, 26n)) }, { s1: 30n * sec });
    const pieces = songPieces(o, 's1', 10n * sec, 30n * sec);
    expect(song(pieces)).toEqual([
      [10n, 20n],
      [20n, 24n],
    ]);
    expect(pieces.map((p) => p.sourceStart / sec)).toEqual([10n, 26n]);
  });

  it('plays a window a cut takes whole nowhere', () => {
    const o = order({ a, cut: removal('a', secs(8n, 32n)) }, { s1: 36n * sec });
    expect(songPieces(o, 's1', 10n * sec, 30n * sec)).toEqual([]);
    expect(song(songPieces(o, 's1', 34n * sec, 36n * sec))).toEqual([[10n, 12n]]);
  });

  it("plays a spliced source's window there, and later windows later by its length", () => {
    const ipad = '20260101-100000-tablet';
    const o = order({ a, b: plain(ipad, secs(0n, 4n), { segment: 'a', position: 20n * sec }) }, { s1: 30n * sec });
    expect(song(songPieces(o, ipad, 0n, 4n * sec))).toEqual([[20n, 24n]]);
    expect(song(songPieces(o, 's1', 20n * sec, 30n * sec))).toEqual([[24n, 34n]]);
  });

  it('plays a window in a sped-up segment in less song time', () => {
    const spedUp: Drafts = { a, x1: { ...replacement([entry('a', 's1', secs(20n, 30n))]), tempo: frac(240n), speed: frac(2n) } };
    const o = order(spedUp, { s1: 30n * sec });
    expect(song(songPieces(o, 's1', 10n * sec, 30n * sec))).toEqual([
      [10n, 20n],
      [20n, 25n],
    ]);
    expect(song(songPieces(o, 's1', 10n * 48000n, 30n * 48000n, { rate: 48000 }), 48000n)).toEqual([
      [10n, 20n],
      [20n, 25n],
    ]);
  });

  it('plays a window with no length where its start does, once', () => {
    const o = order(doubledSecs, { s1: 30n * sec });
    expect(songPieces(o, 's1', 18n * sec, 18n * sec).map((p) => [p.songStart / sec, p.songEnd / sec])).toEqual([[18n, 18n]]);
  });

  it('shows a marker on material that plays twice in each pass', () => {
    expect(order(doubledSecs, { s1: 30n * sec }).songPositions('s1', 18n * sec)).toEqual([18n * sec, 26n * sec]);
  });

  it('gives the tempo and meter of the stretch a song position falls in', () => {
    const outro = {
      ...plain('20260101-110000-phone', secs(0n, 8n), { segment: 'a', position: 20n * sec }),
      tempo: frac(90n),
      meter: { numerator: 3, denominator: 4 },
    };
    const o = order({ a: s1(secs(0n, 40n)), outro });
    const settings = (p: bigint) => {
      const s = o.stretchAt(p * sec)!;
      return [s.tempo.numerator, s.meter.numerator, s.meter.denominator];
    };
    expect([10n, 22n, 30n].map(settings)).toEqual([
      [120n, 4, 4],
      [90n, 3, 4],
      [120n, 4, 4],
    ]);
  });
});
