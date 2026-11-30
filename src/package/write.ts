import { createHash, randomUUID } from 'node:crypto';
import { join, posix } from 'node:path';
import { Document, isCollection, isNode, isPair, isScalar, parseDocument, Scalar, stringify, visit } from 'yaml';
import { readWavHeader } from '../audio/wav.js';
import { generatorName } from '../generators/stem.js';
import { sharedAssetName, SONG_OUTPUT_NAME } from '../labels.js';
import type { LoadedProject, LoadedSong } from '../model/project.js';
import { isHostedInsert, type Asset, type EqBand, type InputEntry, type Insert, type Track } from '../schema/index.js';
import { MeterMap, musicalPosition, TempoMap } from '../time/tempo.js';
import { cableName, SEND_GAIN } from './cable.js';
import { CHANNEL_BANDS } from './eq.js';
import { FLICKS_PER_SECOND, flicksOf } from './flicks.js';
import { timeHash } from './time.js';

// A song written as a song package (song-packages.md §9): the files the
// Field app reads, holding everything the song's own layout held that the
// package has a place for. What it has no place for yet is refused, by
// name, before a file is written, so a conversion never drops material.

// The version a package Field writes says: the output in tracks/master/,
// and 17 once a channel holds more than one EQ or the output holds one.
export const VERSION = 16;
const EQ_INSERTS_VERSION = 17;

export interface PackageFiles {
  version: number;
  // Package-relative paths to their text.
  files: Map<string, string>;
  // Files the song's own layout keeps that the package holds another way,
  // such as a record entry's takes.yaml, whose takes become the app's.
  drop: string[];
}

// Keys whose maps and lists the app writes on one line.
const FLOW = new Set(['meter', 'range', 'raised', 'loop', 'started', 'bar']);

export function yamlText(value: Record<string, unknown>): string {
  return documentText(new Document(value));
}

// A document as the app writes its files, whether built from values or
// parsed from a file and edited in place, which keeps its comments.
export function documentText(doc: Document): string {
  // A collection whose items carry comments stays as the file wrote it,
  // since a comment on one line ends only at the line's end.
  const hasComment = (node: unknown): boolean => isNode(node) && Boolean(node.comment || node.commentBefore);
  const commented = (node: unknown): boolean =>
    isCollection(node) && node.items.some((item) => (isPair(item) ? hasComment(item.key) || hasComment(item.value) : hasComment(item)));
  visit(doc, {
    Pair(_, pair) {
      if (isPair(pair) && isScalar(pair.key) && FLOW.has(String(pair.key.value)) && pair.value !== null && !commented(pair.value)) {
        (pair.value as { flow?: boolean }).flow = true;
      }
    },
  });
  // The app pads a flow map, `{ source: s1, at: 0 }`, and not a flow
  // list, `[0]`, which the stringifier can't tell apart. So each flow list
  // of scalars stands in the document as a token no text can hold, and is
  // written unpadded where its token lands.
  const lists = new Map<string, string>();
  visit(doc, {
    Seq(_, seq, path) {
      const flow = seq.flow === true || path.some((node) => isCollection(node) && node.flow === true);
      if (!flow || !seq.items.every(isScalar) || commented(seq)) return undefined;
      const token = `list-${randomUUID()}`;
      lists.set(token, `[${seq.items.map((item) => stringify(item, { lineWidth: 0 }).trimEnd()).join(', ')}]`);
      // The list's comments stay where they were, on the token.
      const scalar = new Scalar(token);
      if (seq.comment) scalar.comment = seq.comment;
      if (seq.commentBefore) scalar.commentBefore = seq.commentBefore;
      if (seq.spaceBefore) scalar.spaceBefore = true;
      return scalar;
    },
  });
  let text = doc.toString({ lineWidth: 0 });
  for (const [token, list] of lists) text = text.replace(token, list);
  return text;
}

// The UUID the app gives a song with no identity of its own, made from
// its name, so every write of one song gives the same id.
export function stableSongId(name: string): string {
  const bytes = createHash('sha256').update(`field-song:${name}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex').toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// One of Field's EQs as the app's EQ settings: its bands in the first
// places of the selected bank, the rest of the eight off.
function eqRecord(insert: Extract<Insert, { effect: 'eq' }>, position: number, extra: boolean): Record<string, unknown> {
  const bands = CHANNEL_BANDS.map((d, place) => {
    const band: EqBand | undefined = insert.bands[place];
    if (band === undefined) {
      // A place Field's EQ doesn't fill is off, whatever the app's
      // default band there would be.
      return { type: d.type, enabled: false, frequency: d.frequency, ...(d.bandwidth !== 2 ? { bandwidth: d.bandwidth } : {}) };
    }
    return {
      type: band.type,
      frequency: band.frequency,
      ...(band.gain_db !== 0 ? { gain_db: band.gain_db } : {}),
      ...(band.bandwidth !== 2 ? { bandwidth: band.bandwidth } : {}),
    };
  });
  // A band Field turned off isn't in its list, so every listed band is on.
  return {
    effect: 'eq',
    position,
    ...(extra ? { control: 'own' } : {}),
    power: true,
    bank: 'a',
    banks: { a: bands },
    ...(insert.normalize ? {} : { normalize: false }),
  };
}

// The most a gain insert in the app sets.
const APP_GAIN_MAX = 12;

// Any other insert keeps Field's own keys, beside its place in the chain.
function insertRecord(insert: Insert, position: number): Record<string, unknown> {
  if (isHostedInsert(insert)) return { ...insert, position };
  const { effect, ...params } = insert;
  return { effect, position, ...params };
}

// Where an `audio:` placement's file sits from the folder of the audio
// it becomes, audio/<name>/, as audio.yaml's `file` names it.
function fileFrom(asset: Asset): string | undefined {
  const parts = asset.file.split('/');
  if (parts[0] !== 'audio' || parts.length < 3) return undefined;
  return posix.relative(`audio/${asset.name}`, asset.file);
}

export class Unwritable extends Error {}

export function packageFiles(project: LoadedProject, song: LoadedSong): PackageFiles {
  const problems: string[] = [];
  const refuse = (where: string, what: string) => problems.push(`${where}: ${what}`);
  const files = new Map<string, string>();
  const drop: string[] = [];
  let version = VERSION;
  const projectRate = project.manifest?.data.sample_rate ?? 48000;
  const songRate = song.song?.data.rate ?? projectRate;
  const time = song.time;
  if (time === undefined) throw new Unwritable(`${song.dir} has no time: to write`);

  // A tempo ramp, which the app plays as steady stretches, is the song's
  // exact time beside the hash of the time records it holds for.
  const records = timeRecords(time).map(([path, record]) => [path, yamlText(record)] as const);
  for (const [path, text] of records) files.set(path, text);
  const ramped = time.tempo.some((e) => e.ramp !== undefined);
  const songData = song.song!.data;
  files.set(
    'song.yaml',
    yamlText({
      name: song.name,
      ...(songData.title !== undefined ? { title: songData.title } : {}),
      id: stableSongId(song.name),
      created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      version: VERSION,
      rate: songRate,
      ...(songData.length !== undefined ? { length: songData.length } : {}),
      ...(songData.loop !== undefined ? { loop: songData.loop } : {}),
      ...(ramped ? { time, time_sha256: timeHash(records.map(([, text]) => text)) } : {}),
    }),
  );

  const assets = new Map((song.assets?.data.assets ?? []).map((a) => [a.name, a]));
  const written = new Set<string>();
  // Each audio take a record entry holds, which its entry writes as the
  // app's take, with what field-cli knows of how it was recorded, whatever
  // else places it.
  const takeAssets = new Set(
    song.tracks.flatMap((t) =>
      t.data.instrument !== undefined
        ? []
        : t.data.inputs.flatMap((e) =>
            e.record !== undefined ? (song.recordTakes.get(generatorName(e, t.data.name))?.data.takes ?? []).map((row) => row.asset) : [],
          ),
    ),
  );
  const trackNames = new Set(song.tracks.map((t) => t.data.name));
  // Each cable's two ends: the track that sends on it and the one that
  // receives it, and the tracks whose lanes play each track.
  const senders = new Map(song.tracks.flatMap((t) => Object.keys(t.data.sends ?? {}).map((label) => [label, t.data.name] as const)));
  const receivers = new Map(
    song.tracks.flatMap((t) => t.data.inputs.flatMap((e) => (e.receive !== undefined ? [[e.receive, t.data.name] as const] : []))),
  );
  const parentsOf = (name: string) => song.tracks.filter((t) => t.data.inputs.some((e) => e.track === name)).map((t) => t.data.name);
  // Part ids, and the comp ids that share them, are one namespace across
  // the song, so each is claimed against every other.
  const partIds = new Set<string>();
  const claim = (base: string): string => {
    let id = base;
    for (let n = 2; partIds.has(id); n++) id = `${base}-${n}`;
    partIds.add(id);
    return id;
  };

  for (const file of song.tracks) {
    const track: Track = file.data;
    const folder = `tracks/${track.name}`;
    const isOutput = track.name === SONG_OUTPUT_NAME;
    const lanes = track.inputs.filter((e) => e.track !== undefined);
    const rate = track.rate ?? songRate;
    // A musical window projects at the rate the track renders at, as the
    // graph projects it.
    const tempoMap = new TempoMap(track.time?.tempo ?? time.tempo, rate);
    const meterMap = new MeterMap(track.time?.meter ?? time.meter);
    // A track with its own time counts its own bars, which the app would
    // read against the song's, so its parts anchor to their time.
    const songBars = track.time === undefined;
    files.set(
      `${folder}/track.yaml`,
      yamlText({
        name: track.name,
        ...(!isOutput && lanes.length > 0 ? { type: 'group' } : {}),
        ...(track.rate !== undefined && !isOutput ? { rate: track.rate } : {}),
        ...(track.instrument !== undefined ? { instrument: track.instrument } : {}),
        // field-cli's own time on the track, which the app reads past.
        ...(track.time !== undefined && !isOutput ? { time: track.time } : {}),
      }),
    );
    // The reader places the output's lanes through the song's time, and
    // the app has no time of a track's own, so the output's would move
    // what it places.
    if (track.time !== undefined && isOutput) {
      refuse(file.path, "has a time: of its own, which a package's output can't hold, so what it places would move");
    }

    let eqs = 0;
    track.inserts.forEach((insert, i) => {
      const id = `insert-${i + 1}`;
      if (!isHostedInsert(insert) && insert.effect === 'eq') {
        const extra = isOutput || eqs++ > 0;
        if (extra) version = Math.max(version, EQ_INSERTS_VERSION);
        files.set(`${folder}/inserts/${i === 0 && !extra ? 'eq' : id}.yaml`, yamlText(eqRecord(insert, i + 1, extra)));
      } else if (!isHostedInsert(insert) && insert.effect === 'gain' && insert.gain_db > APP_GAIN_MAX) {
        // The app's gain stops at +12 dB, so a higher level is a chain of
        // gains whose levels add to it, each at a place of its own between
        // this insert's and the next, so both programs play the same level.
        const steps = Math.ceil(insert.gain_db / APP_GAIN_MAX);
        for (let k = 0; k < steps; k++) {
          const level = k < steps - 1 ? APP_GAIN_MAX : insert.gain_db - APP_GAIN_MAX * (steps - 1);
          files.set(
            `${folder}/inserts/${id}${k === 0 ? '' : `-${k + 1}`}.yaml`,
            yamlText({ effect: 'gain', position: i + 1 + k / steps, gain_db: level }),
          );
        }
      } else {
        files.set(`${folder}/inserts/${id}.yaml`, yamlText(insertRecord(insert, i + 1)));
      }
    });

    // A send is an insert at the end of the chain it taps: before it for a
    // pre tap, and for a post tap after it and ahead of the fader the app
    // adds after every insert. It feeds the receiving track by one cable
    // for each lane that plays this one, which the receiver holds.
    const chainIds = new Set(
      [...files.keys()].filter((k) => k.startsWith(`${folder}/inserts/`)).map((k) => posix.basename(k, '.yaml')),
    );
    for (const [label, send] of Object.entries(track.sends ?? {})) {
      const receiver = receivers.get(label);
      const where = `${file.path}: the send "${label}"`;
      if (isOutput) {
        refuse(where, "is on the output, which a package's output can't carry");
        continue;
      }
      if (receiver === undefined) {
        refuse(where, 'has no receive, and a package names the track a send feeds');
        continue;
      }
      if (receiver === SONG_OUTPUT_NAME) {
        refuse(where, "feeds the output, which can't receive in a package");
        continue;
      }
      if (send.gain_db < SEND_GAIN.min || send.gain_db > SEND_GAIN.max) {
        refuse(where, `sends at ${send.gain_db} dB, and the app's send reaches from ${SEND_GAIN.min} to +${SEND_GAIN.max} dB`);
        continue;
      }
      // The label, unless another insert on the chain or an earlier send
      // took it, since one file holds each.
      let id = label;
      for (let n = 1; chainIds.has(id); n++) id = n === 1 ? `send-${label}` : `send-${label}-${n}`;
      chainIds.add(id);
      const position = send.tap === 'pre' ? 0.5 : track.inserts.length + 1;
      files.set(`${folder}/inserts/${id}.yaml`, yamlText({ effect: 'send', position, power: true, gain_db: send.gain_db, destination: receiver }));
      for (const parent of parentsOf(track.name)) {
        files.set(`tracks/${receiver}/receives/${cableName(track.name, parent, id)}.yaml`, yamlText({ source: track.name, parent, insert: id }));
      }
    }

    const seen = new Map<string, number>();
    lanes.forEach((entry, i) => {
      const child = entry.track!;
      if (!trackNames.has(child)) return;
      const n = (seen.get(child) ?? 0) + 1;
      seen.set(child, n);
      files.set(`${folder}/inputs/${n === 1 ? child : `${child}.${n}`}.yaml`, yamlText(laneRecord(entry, i + 1, n > 1)));
    });

    const placed: { start: number; end: number; what: string }[] = [];
    // The entries as the track file wrote them, without the defaults a
    // parse fills in.
    const writtenFile = parseDocument(file.raw);
    track.inputs.forEach((entry, i) => {
      if (entry.track !== undefined) return;
      const what = `${file.path}: input ${i + 1}`;
      if (entry.audio !== undefined && isOutput) {
        return refuse(what, 'plays audio on the output, where a package places only tracks — move it onto a track of its own');
      }
      // A receive is written from its send's end, and the app sums a cable
      // into the track whole.
      if (entry.receive !== undefined) {
        if (!senders.has(entry.receive)) return refuse(what, `receives "${entry.receive}", which no track sends on`);
        if (entry.gain_db !== 0 || entry.mute || entry.duration !== undefined || entry.fade_in !== 0 || entry.fade_out !== 0) {
          return refuse(what, `sets a level or a window on the cable "${entry.receive}", which a package's cable can't hold`);
        }
        return;
      }
      // A render, a generation, or notes is a part holding the entry as
      // the track file wrote it, with no comp, and the window the Field app
      // places a render in once it plays one (song-packages.md §9.7).
      if (entry.supercollider !== undefined || entry.generative !== undefined || entry.notes !== undefined) {
        if (isOutput) {
          return refuse(what, `plays ${entryKind(entry)} on the output, where a package places only tracks — move it onto a track of its own`);
        }
        if (entry.loop !== undefined) return refuse(what, "loops, which Field doesn't write yet");
        const written = writtenFile.getIn(['inputs', i]);
        const start = entry.anchor === 'absolute' ? entry.at : tempoMap.ticksToSamples(entry.at);
        const end =
          entry.duration === undefined
            ? undefined
            : entry.anchor === 'absolute'
              ? entry.at + entry.duration
              : tempoMap.ticksToSamples(entry.at + entry.duration);
        if (end !== undefined) {
          for (const other of placed) {
            if (start < other.end && other.start < end) {
              return refuse(what, `overlaps ${other.what}, and a package plays one placement where two meet`);
            }
          }
          placed.push({ start, end, what: `input ${i + 1}` });
        }
        files.set(
          `${folder}/parts/${claim(generatorName(entry, track.name))}.yaml`,
          yamlText({
            ...generatedPlacement(entry, tempoMap, meterMap, rate, songBars),
            ...(entry.gain_db !== 0 ? { gain_db: entry.gain_db } : {}),
            ...(entry.mute ? { muted: true } : {}),
            entry: (written as { toJSON(): unknown } | undefined)?.toJSON() ?? entry,
          }),
        );
        return;
      }
      // A record entry's takes are the app's takes, in one comp whose pick
      // plays the chosen one, as the app keeps a lane's takes
      // (song-packages.md §9.2). The part plays what field-cli plays: the
      // chosen take from where it was heard, never before the song's
      // start, read from the entry's source offset less its slip, for
      // the window's length or to the take's end. The entry's edit moves
      // every take alike, so each sits in the comp where it would play if
      // it were chosen. An entry with no takes yet is a part holding it.
      if (entry.record !== undefined) {
        if (isOutput) return refuse(what, 'records on the output, where a package places only tracks — record onto a track of its own');
        const node = generatorName(entry, track.name);
        const record = song.recordTakes.get(node)?.data;
        // A MIDI take plays through the track's instrument, which the app
        // can't yet, so its entry is a part as a render is (song-packages.md
        // §9.12).
        if (track.instrument !== undefined) {
          // Each take is the app's take of kind midi, its notes file pinned
          // in its record as an audio take's WAV is, in the shape the app
          // will read when it plays MIDI; the takes file still chooses.
          for (const row of record?.takes ?? []) {
            const asset = assets.get(row.asset);
            if (asset === undefined) return refuse(what, `has the take "${row.asset}", which isn't in the song's ledger`);
            if (fileFrom(asset) === undefined) return refuse(what, `has the take ${asset.file}, outside audio/, where the package keeps audio`);
            written.add(asset.name);
            files.set(
              `audio/${asset.name}/audio.yaml`,
              yamlText({
                type: 'take',
                kind: 'midi',
                file: posix.relative(`audio/${asset.name}`, asset.file),
                track: track.name,
                latency: row.latency,
                ...('sources' in row ? { sources: row.sources } : {}),
                recorded_at: row.recorded_at,
                sha256: asset.sha256,
                bytes: asset.bytes,
              }),
            );
          }
          files.set(
            `${folder}/parts/${claim(node)}.yaml`,
            yamlText({
              ...generatedPlacement(entry, tempoMap, meterMap, rate, songBars),
              ...(entry.gain_db !== 0 ? { gain_db: entry.gain_db } : {}),
              ...(entry.mute ? { muted: true } : {}),
              entry: (writtenFile.getIn(['inputs', i]) as { toJSON(): unknown } | undefined)?.toJSON() ?? entry,
            }),
          );
          return;
        }
        drop.push(`audio/${node}/takes.yaml`);
        const rows = record?.takes ?? [];
        // An entry with no takes yet plays nothing, so it has no comp to
        // write. It is a part holding the entry, as a MIDI record entry
        // is, so it reads back as the same entry and its node keeps its
        // name (song-packages.md §9.17).
        if (rows.length === 0) {
          files.set(
            `${folder}/parts/${claim(node)}.yaml`,
            yamlText({
              ...generatedPlacement(entry, tempoMap, meterMap, rate, songBars),
              ...(entry.gain_db !== 0 ? { gain_db: entry.gain_db } : {}),
              ...(entry.mute ? { muted: true } : {}),
              entry: (writtenFile.getIn(['inputs', i]) as { toJSON(): unknown } | undefined)?.toJSON() ?? entry,
            }),
          );
          return;
        }
        const chosen = rows.find((t) => t.asset === record!.chosen);
        if (chosen === undefined) return refuse(what, `has takes but none chosen, and a pick plays one — field choose ${song.name}/${node} --take <name> first`);
        const toSamples = (t: number) => (entry.anchor === 'absolute' ? t : tempoMap.ticksToSamples(t));
        const start = toSamples(entry.at);
        const flicks = (samples: number) => flicksOf(samples, rate);
        // Where each take sounds: the window start plus its start less the
        // latency it was captured behind, as field-cli places a take.
        const heard = (row: (typeof rows)[number]) => start + row.started_at_samples - row.latency;
        const at = Math.max(0, heard(chosen));
        // The sample of its own file each take plays first, where it was
        // heard, which is before the file's first sample when the entry
        // slips it later than that.
        const read = entry.source_offset - entry.slip;
        const takes: { row: (typeof rows)[number]; asset: Asset; fileRate: number; from: number; offset: number; to: number }[] = [];
        for (const row of rows) {
          const asset = assets.get(row.asset);
          if (asset === undefined) return refuse(what, `has the take "${row.asset}", which isn't in the song's ledger`);
          if (fileFrom(asset) === undefined) return refuse(what, `has the take ${asset.file}, outside audio/, where the package keeps audio`);
          if (asset.frames === undefined) return refuse(what, `has the take ${asset.file}, whose length isn't in the ledger`);
          // Where the take's sound starts in the comp, whose zero is the
          // part's start, in flicks: where it was heard, later by a slip's
          // silence before the file. What of it falls before the comp's
          // start the comp reads past, from further into the file.
          const fileRate = asset.sample_rate ?? rate;
          let from = flicks(heard(row) - at) + (read < 0 ? flicksOf(-read, fileRate) : 0);
          let offset = Math.max(0, read);
          if (from < 0) {
            offset += Math.round((-from * fileRate) / FLICKS_PER_SECOND);
            from = 0;
          }
          const to = from + flicksOf(Math.max(0, asset.frames - offset), fileRate);
          takes.push({ row, asset, fileRate, from, offset, to });
        }
        for (const { row, asset } of takes) {
          if (written.has(asset.name)) continue;
          written.add(asset.name);
          files.set(
            `audio/${asset.name}/audio.yaml`,
            yamlText({
              type: 'take',
              recording: 'punch',
              file: posix.relative(`audio/${asset.name}`, asset.file),
              track: track.name,
              started: { source: 's1', at: flicks(heard(row)) },
              latency: row.latency,
              ...('device' in row ? { device: row.device, input: row.input } : {}),
              // What field-cli recorded of the take that the app has no
              // key for, kept here once its takes file is gone.
              ...(row.musical_position !== undefined ? { musical_position: row.musical_position } : {}),
              ...('monitoring' in row && row.monitoring !== undefined ? { monitoring: row.monitoring } : {}),
              ...('console_preset' in row && row.console_preset !== undefined ? { console_preset: row.console_preset } : {}),
              recorded_at: row.recorded_at,
              sha256: asset.sha256,
              bytes: asset.bytes,
              ...(asset.sample_rate !== undefined
                ? { sample_rate: asset.sample_rate, bit_depth: asset.bit_depth, channels: asset.channels, frames: asset.frames }
                : {}),
            }),
          );
        }
        const picked = takes.find((t) => t.row === chosen)!;
        // The chosen take's read where the part starts, a slip's silence
        // before the file counting as a read before its first sample.
        const chosenRead = read + Math.round(((at - heard(chosen)) * picked.fileRate) / rate);
        const length =
          entry.duration !== undefined
            ? toSamples(entry.at + entry.duration) - start
            : Math.max(0, Math.round(((picked.asset.frames! - chosenRead) * rate) / picked.fileRate));
        if (length <= 0) return;
        // A pick falls back to another take where its own is silent, so
        // the part would play a take field-cli doesn't where the chosen
        // one starts late or ends early and another sounds.
        const gaps = [
          [0, picked.from],
          [picked.to, flicks(length)],
        ].filter(([lo, hi]) => lo! < hi!);
        if (takes.some((t) => t !== picked && gaps.some(([lo, hi]) => t.from < hi! && lo! < t.to))) {
          return refuse(what, "is silent in its chosen take where another take sounds, which a package's pick would play there");
        }
        for (const other of placed) {
          if (at < other.end && other.start < at + length) {
            return refuse(what, `overlaps ${other.what}, and a package plays one placement where two meet`);
          }
        }
        placed.push({ start: at, end: at + length, what: `input ${i + 1}` });
        const inputs = takes.map(({ asset, fileRate, from, offset }) => ({
          audio: asset.name,
          ...(from !== 0 ? { at: from } : {}),
          ...(offset !== 0 ? { source_offset: offset } : {}),
          duration: flicksOf(Math.max(0, asset.frames! - offset), fileRate),
        }));
        const id = claim(`${track.name}-${i + 1}`);
        files.set(`comps/${id}.yaml`, yamlText({ inputs, picks: [{ from: 0, to: flicks(length), audio: chosen.asset }] }));
        files.set(
          `${folder}/parts/${id}.yaml`,
          yamlText({
            source: 's1',
            comp: id,
            // Only a part that starts on its entry's tick can keep to its
            // bar, which counts whole ticks; one heard off the grid keeps
            // its time, as the app anchors a recording (§9.8). A track
            // with its own time counts bars the app doesn't.
            ...(entry.anchor === 'musical' && songBars && at === start ? { anchor: 'bar', bar: musicalPosition(meterMap, entry.at) } : {}),
            ...(at !== 0 ? { at: flicks(at) } : {}),
            duration: flicks(length),
            ...(entry.gain_db !== 0 ? { gain_db: entry.gain_db } : {}),
            ...(entry.mute ? { muted: true } : {}),
            ...(entry.fade_in !== 0 ? { fade_in: entry.fade_in } : {}),
            ...(entry.fade_out !== 0 ? { fade_out: entry.fade_out } : {}),
            ...partPan(entry),
            raised: { at: new Date(i).toISOString() },
          }),
        );
        return;
      }
      if (entry.audio === undefined) {
        return refuse(what, `plays ${entryKind(entry)}, which Field doesn't write yet`);
      }
      // A shared asset lives outside the song, where a comp can't reach,
      // so it is a part holding the entry as the track file wrote it, as a
      // render is, and a build carries the asset's file to renders/ under
      // its hash for the Field app to play (song-packages.md §9.17).
      if (sharedAssetName(entry.audio) !== undefined) {
        if (entry.loop?.enabled) return refuse(what, "loops a shared asset, which Field doesn't write yet");
        if (entry.stretch !== undefined) return refuse(what, "plays its audio stretched, which a package's part can't hold");
        const start = entry.anchor === 'absolute' ? entry.at : tempoMap.ticksToSamples(entry.at);
        const end =
          entry.duration === undefined
            ? undefined
            : entry.anchor === 'absolute'
              ? entry.at + entry.duration
              : tempoMap.ticksToSamples(entry.at + entry.duration);
        if (end !== undefined) {
          for (const other of placed) {
            if (start < other.end && other.start < end) {
              return refuse(what, `overlaps ${other.what}, and a package plays one placement where two meet`);
            }
          }
          placed.push({ start, end, what: `input ${i + 1}` });
        }
        files.set(
          `${folder}/parts/${claim(`${track.name}-${i + 1}`)}.yaml`,
          yamlText({
            ...sharedPlacement(project, entry, tempoMap, meterMap, rate, songBars),
            ...(entry.gain_db !== 0 ? { gain_db: entry.gain_db } : {}),
            ...(entry.mute ? { muted: true } : {}),
            entry: (writtenFile.getIn(['inputs', i]) as { toJSON(): unknown } | undefined)?.toJSON() ?? entry,
          }),
        );
        return;
      }
      // A package holds a speed in its time records, which stretch every
      // part a segment plays, not on a placement.
      if (entry.stretch !== undefined) return refuse(what, "plays its audio stretched, which a package's part can't hold");
      const asset = assets.get(entry.audio);
      if (asset === undefined) return refuse(what, `plays "${entry.audio}", which isn't in the song's ledger`);
      const from = fileFrom(asset);
      if (from === undefined) return refuse(what, `plays ${asset.file}, outside audio/, where the package keeps audio`);
      const loop = entry.loop?.enabled ? entry.loop : undefined;
      if (loop?.mode === 'overlay') return refuse(what, "loops in overlay mode, which the Field app doesn't play");
      const toSamples = (t: number) => (entry.anchor === 'absolute' ? t : tempoMap.ticksToSamples(t));
      const start = toSamples(entry.at);
      // source_offset and slip count the file's own samples, which a file
      // at another rate holds a different number of, so the window's
      // length and the silence before the file convert from its rate.
      const fileRate = asset.sample_rate ?? rate;
      const read = entry.source_offset - entry.slip;
      const toTrack = (fileSamples: number) => Math.round((fileSamples * rate) / fileRate);
      const length =
        entry.duration !== undefined
          ? toSamples(entry.at + entry.duration) - start
          : asset.frames !== undefined
            ? toTrack(Math.max(0, asset.frames - read))
            : undefined;
      if (length === undefined) return refuse(what, `plays ${asset.file}, whose length isn't in the ledger`);
      // A loop repeats every so many samples, which the app holds in
      // flicks: the source's length after the read when `every` is left
      // out, as field-cli tiles one, and otherwise its span, which must
      // land each repetition on the sample field-cli starts it at.
      let every: number | undefined;
      if (loop !== undefined) {
        if (fileRate !== rate) return refuse(what, `loops a ${fileRate} Hz file on a ${rate} Hz track, which a package's loop can't hold`);
        if (loop.every === undefined) {
          if (asset.frames === undefined || asset.frames - read <= 0) return refuse(what, `loops ${asset.file}, whose length isn't in the ledger`);
          every = asset.frames - read;
        } else {
          every = toSamples(entry.at + loop.every) - start;
          for (let k = 1; start + k * every < start + length; k++) {
            if (toSamples(entry.at + k * loop.every) !== start + k * every) {
              return refuse(what, "loops on a grid a tempo change moves, which a package's loop can't hold");
            }
          }
        }
        if (!Number.isInteger(every) || every <= 0) return refuse(what, "loops on a span that isn't a whole number of samples, which a package's loop can't hold");
      }
      for (const other of placed) {
        if (start < other.end && other.start < start + length) {
          return refuse(what, `overlaps ${other.what}, and a package plays one placement where two meet`);
        }
      }
      placed.push({ start, end: start + length, what: `input ${i + 1}` });

      // A record entry's take is the app's take, which its entry writes.
      if (!written.has(asset.name) && !takeAssets.has(asset.name)) {
        written.add(asset.name);
        files.set(`audio/${asset.name}/audio.yaml`, importRecord(asset, from, track.name));
      }
      const id = claim(`${track.name}-${i + 1}`);
      const flicks = (samples: number) => flicksOf(samples, rate);
      // Field's slip moves the audio inside a window that stays put, so the
      // window reads the file from source_offset − slip. Before the file's
      // first sample it plays silence, which the comp holds by starting
      // the file later.
      files.set(
        `comps/${id}.yaml`,
        yamlText({
          inputs: [
            read >= 0
              ? {
                  audio: asset.name,
                  ...(read !== 0 ? { source_offset: read } : {}),
                  // A loop repeats the file from its read, and a seam reads
                  // on into the rest of it to crossfade.
                  duration: flicks(every !== undefined && asset.frames !== undefined ? Math.max(length, asset.frames - read) : length),
                }
              : {
                  audio: asset.name,
                  at: flicksOf(-read, fileRate),
                  duration: Math.max(0, flicks(length) - flicksOf(-read, fileRate)),
                },
          ],
        }),
      );
      files.set(
        `${folder}/parts/${id}.yaml`,
        yamlText({
          source: 's1',
          comp: id,
          // A musical placement keeps its bar through a tempo change, so its
          // part is anchored to it, with `at` kept in step (§9.8).
          ...(entry.anchor === 'musical' && songBars ? { anchor: 'bar', bar: musicalPosition(meterMap, entry.at) } : {}),
          ...(start !== 0 ? { at: flicks(start) } : {}),
          duration: flicks(length),
          ...(every !== undefined ? { loop: { every: flicks(every), ...(loop!.fade !== 0 ? { fade: flicks(loop!.fade) } : {}) } } : {}),
          ...(entry.gain_db !== 0 ? { gain_db: entry.gain_db } : {}),
          ...(entry.mute ? { muted: true } : {}),
          ...(entry.fade_in !== 0 ? { fade_in: entry.fade_in } : {}),
          ...(entry.fade_out !== 0 ? { fade_out: entry.fade_out } : {}),
          ...partPan(entry),
          raised: { at: new Date(i).toISOString() },
        }),
      );
    });
  }

  // Audio the song holds that nothing places stays in its ledger, as the
  // app keeps such an import, listed and playing nowhere.
  for (const asset of assets.values()) {
    if (written.has(asset.name)) continue;
    const from = fileFrom(asset);
    if (from === undefined) {
      refuse(`${song.dir}/assets.yaml`, `pins ${asset.file}, outside audio/, where the package keeps audio`);
      continue;
    }
    files.set(`audio/${asset.name}/audio.yaml`, importRecord(asset, from));
  }

  (song.markers?.data.markers ?? []).forEach((marker, i) => {
    files.set(
      `markers/marker-${i + 1}.yaml`,
      yamlText({ start: { source: 's1', position: flicksOf(marker.at, songRate) }, ...(marker.name !== undefined ? { name: marker.name } : {}) }),
    );
  });

  if (problems.length > 0) throw new Unwritable(problems.join('\n'));
  files.set('song.yaml', files.get('song.yaml')!.replace(`version: ${VERSION}`, `version: ${version}`));
  files.set('app.yaml', yamlText({ version }));
  return { version, files, drop };
}

// An import's audio.yaml, for a file of the ledger's shape.
export function importRecordText(asset: Asset, track?: string): string {
  return importRecord(asset, posix.relative(`audio/${asset.name}`, asset.file), track);
}

// field-cli's own pan inside the track, which the app plays without.
function partPan(entry: InputEntry): Record<string, unknown> {
  return entry.pan !== 0 ? { pan: entry.pan, ...(entry.pan_law !== 'balance' ? { pan_law: entry.pan_law } : {}) } : {};
}

// Where the Field app places a generated part's render: at the entry's
// start, for its window when it has one, in flicks, and for a musical
// entry anchored to its bar, so a tempo change moves it there too. On a
// track with its own time, whose bars the app would count in the song's
// meter, `songBars` is false and the part anchors to its time instead.
export function generatedPlacement(
  entry: InputEntry,
  tempoMap: TempoMap,
  meterMap: MeterMap,
  rate: number,
  songBars: boolean,
): Record<string, unknown> {
  const toSamples = (t: number) => (entry.anchor === 'absolute' ? t : tempoMap.ticksToSamples(t));
  const start = flicksOf(Math.round(toSamples(entry.at)), rate);
  const end = entry.duration !== undefined ? flicksOf(Math.round(toSamples(entry.at + entry.duration)), rate) : undefined;
  return {
    ...(entry.anchor === 'musical' && songBars ? { anchor: 'bar', bar: musicalPosition(meterMap, entry.at) } : {}),
    at: start,
    ...(end !== undefined ? { duration: end - start } : {}),
  };
}

// Where a shared asset's part plays, as a render's does, and with no
// window of its own for as long as the asset's file plays from the
// entry's read, so a song whose time has several records places it before
// a build has carried the file to renders/.
export function sharedPlacement(
  project: LoadedProject,
  entry: InputEntry,
  tempoMap: TempoMap,
  meterMap: MeterMap,
  rate: number,
  songBars: boolean,
): Record<string, unknown> {
  const placement = generatedPlacement(entry, tempoMap, meterMap, rate, songBars);
  if (entry.duration !== undefined || entry.loop?.enabled) return placement;
  const length = sharedLength(project, entry.audio ?? '', entry.source_offset - entry.slip, rate);
  if (length === undefined) return placement;
  const start = Math.round(entry.anchor === 'absolute' ? entry.at : tempoMap.ticksToSamples(entry.at));
  return { ...placement, duration: flicksOf(start + length, rate) - flicksOf(start, rate) };
}

// How many samples of a track at `rate` a shared asset's file plays from
// `read`, a sample of its own, as the shared ledger has the file now, or
// its WAV header where the ledger leaves the facts out. Undefined for an
// asset the ledger lacks or a file that can't be read.
export function sharedLength(project: LoadedProject, ref: string, read: number, rate: number): number | undefined {
  const name = sharedAssetName(ref);
  const asset = project.shared?.data.assets.find((a) => a.name === name);
  if (asset === undefined) return undefined;
  let facts: { frames: number; rate: number } | undefined =
    asset.frames !== undefined && asset.sample_rate !== undefined ? { frames: asset.frames, rate: asset.sample_rate } : undefined;
  if (facts === undefined) {
    try {
      const header = readWavHeader(join(project.root, 'shared', asset.file));
      facts = { frames: header.frames, rate: header.sampleRate };
    } catch {
      return undefined;
    }
  }
  return Math.round((Math.max(0, facts.frames - read) * rate) / facts.rate);
}

// The song's time as the app's segments: one plain addition of s1 for
// each stretch between tempo and meter events, all at the start, so they
// play in id order, a, a-0002, a-0003, and the last open to the end. Song and
// source positions are then the same, so every part sits where it plays.
// A stretch that starts inside a bar names the next bar line as its
// downbeat, so the app's bars fall where field-cli's do.
export function timeRecords(time: NonNullable<LoadedSong['time']>): [string, Record<string, unknown>][] {
  const tempoMap = new TempoMap(time.tempo, FLICKS_PER_SECOND);
  const meterMap = new MeterMap(time.meter);
  const flicks = (ticks: number) => Math.round(tempoMap.ticksToSamples(ticks));
  const bounds = [...new Set([...time.tempo.map((e) => e.at), ...time.meter.map((e) => e.at)])].sort((a, b) => a - b);
  // The app orders segments at the start by their ids as text, so each
  // number is padded to one width: a-0002 comes before a-0010.
  const width = Math.max(4, String(bounds.length).length);
  return bounds.map((at, k) => {
    const tempo = [...time.tempo].reverse().find((e) => e.at <= at)!;
    const meter = [...time.meter].reverse().find((e) => e.at <= at)!;
    const start = flicks(at);
    const end = k + 1 < bounds.length ? flicks(bounds[k + 1]!) : undefined;
    const [bar, beat, tick] = meterMap.position(at);
    const downbeat = beat === 1 && tick === 1 ? start : flicks(meterMap.positionTicks(bar + 1));
    return [
      `time/${k === 0 ? 'a' : `a-${String(k + 1).padStart(width, '0')}`}.yaml`,
      {
        source: 's1',
        range: end !== undefined ? [start, end] : [start],
        at: 'start',
        tempo: tempo.bpm,
        meter: { numerator: meter.numerator, denominator: meter.denominator },
        ...(downbeat !== start ? { downbeat } : {}),
      },
    ];
  });
}

// An insert's file, at `position` in its chain.
export function insertRecordText(insert: Insert, position: number): string {
  return yamlText(!isHostedInsert(insert) && insert.effect === 'eq' ? eqRecord(insert, position, true) : insertRecord(insert, position));
}

function importRecord(asset: Asset, from: string, track?: string): string {
  return yamlText({
    type: 'import',
    file: from,
    ...(track !== undefined ? { track } : {}),
    started: { source: 's1', at: 0 },
    sha256: asset.sha256,
    bytes: asset.bytes,
    ...(asset.sample_rate !== undefined
      ? { sample_rate: asset.sample_rate, bit_depth: asset.bit_depth, channels: asset.channels, frames: asset.frames }
      : {}),
  });
}

function entryKind(entry: InputEntry): string {
  if (entry.generative !== undefined) return 'a generative: request';
  if (entry.supercollider !== undefined) return 'a supercollider: render';
  if (entry.notes !== undefined) return `the part "${entry.notes}"`;
  if (entry.receive !== undefined) return `the cable "${entry.receive}"`;
  return 'something';
}

// A lane: the app's level, pan, and mute, and Field's window on the
// child, which the app plays whole. A second placement of one child names
// it, since its file's name can't.
function laneRecord(entry: InputEntry, position: number, named: boolean): Record<string, unknown> {
  return {
    ...(named ? { track: entry.track } : {}),
    position,
    number: position,
    ...(entry.gain_db !== 0 ? { gain_db: entry.gain_db } : {}),
    ...(entry.pan !== 0 ? { pan: entry.pan } : {}),
    ...(entry.pan_law !== 'balance' ? { pan_law: entry.pan_law } : {}),
    ...(entry.mute ? { mute: true } : {}),
    ...(entry.anchor !== 'musical' ? { anchor: entry.anchor } : {}),
    ...(entry.at !== 0 ? { at: entry.at } : {}),
    ...(entry.duration !== undefined ? { duration: entry.duration } : {}),
    ...(entry.source_offset !== 0 ? { source_offset: entry.source_offset } : {}),
    ...(entry.slip !== 0 ? { slip: entry.slip } : {}),
    ...(entry.fade_in !== 0 ? { fade_in: entry.fade_in } : {}),
    ...(entry.fade_out !== 0 ? { fade_out: entry.fade_out } : {}),
    ...(entry.loop !== undefined ? { loop: entry.loop } : {}),
  };
}
