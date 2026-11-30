import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { liveInputsFor } from '../audiod/live-inputs.js';
import { AudiodClient } from '../audiod/client.js';
import { BUILD_UI, INSTALL_UI } from '../remedies.js';
import type { CompiledSession } from '../graph/live.js';
import { compileSession } from '../graph/live.js';
import { sha256Text } from '../hash.js';
import { SONG_OUTPUT_NAME } from '../labels.js';
import { formatDiagnostic, loadProject, type Diagnostic, type LoadedProject, type LoadedSong } from '../model/project.js';
import { checkInsertEdit, freshInsert } from './ui-edits.js';
import type { UiSnapshot } from './ui-protocol.js';
import { ownerClock, projectTimeline } from './ui-timeline.js';
import { formatPosition, musicalContext, type MusicalContext } from './transport.js';
import { watchLiveSession } from './watch-live.js';
import { addPackageInsert, editPackageInsert, editPackageLane, packageChain, removePackageInsert } from '../package/edit.js';
import { editPackageClip, type ClipGesture } from './ui-package.js';
import type { Insert } from '../schema/index.js';

// `field ui <song>` (ui.md): a local web face over what already exists —
// the project's YAML and the daemon's socket — served from field's own
// process, because that is where every write path and the daemon bridge
// already live. The browser gets static assets and one WebSocket; the
// files stay the source of truth, so a fader gesture ends as a level
// written into the song package's file for that lane, and the existing
// watch loop carries it into the live session exactly as a hand edit
// would.
//
// Musical time is projected in the view, never in the daemon (playback.md
// §3.6: samples cross the socket, music does not). The snapshot carries
// the song's tempo and meter events, and the client builds the same
// TempoMap and MeterMap from src/time/tempo.ts, so it can run its own
// playhead between the daemon's 250 ms position events (ui.md §6). This
// process still formats a `musical` string for a song with no tempo map.
//
// Two guards, both because the socket accepts writes (ui.md §4): the
// upgrade checks Origin against this server's own addresses and a
// per-launch token, since binding localhost excludes the network but not
// the other pages a browser is running; and every edit op carries the
// sha256 of the file bytes it was derived from — a stale hash is a
// reject-and-refresh, never a write-through, which is what makes two
// views converge instead of overwriting each other.

const editSchema = z.object({
  type: z.literal('edit'),
  // Which file the placement lives in. Absent means main.yaml, which is
  // what every top-level lane edits and what the first version sent.
  file: z.string().optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  entry: z.number().int().min(0),
  set: z
    .object({
      gain_db: z.number().optional(),
      pan: z.number().min(-1).max(1).optional(),
      mute: z.boolean().optional(),
    })
    .strict(),
});

// Moving a clip is a delta in session samples, not a new position. The
// delta is what the drag measured, and it is anchor-agnostic: a sample
// is a sample whichever way `at` is spelled, and the entry's own origin
// cancels out — which is also what keeps a track placed in two homes
// unambiguous, since the entry moves by the same amount however many
// windows render it.
const moveSchema = z.object({
  type: z.literal('move'),
  file: z.string().optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  entry: z.number().int().min(0),
  delta: z.number().int(),
});

const insertAddSchema = z.object({
  type: z.literal('insert-add'),
  file: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  effect: z.enum(['eq', 'limit', 'freeverb', 'plate', 'hall']),
});
const insertEditSchema = z.object({
  type: z.literal('insert-edit'),
  file: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  entry: z.number().int().min(0),
  set: z.record(z.string(), z.unknown()),
});
const insertRemoveSchema = z.object({
  type: z.literal('insert-remove'),
  file: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  entry: z.number().int().min(0),
});

// Split carries the cut as an offset from the clip's own window start,
// in session samples — origin-free the way move's delta is, and what
// the client knows directly: playhead minus lane start.
const splitSchema = z.object({
  type: z.literal('split'),
  file: z.string().optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  entry: z.number().int().min(0),
  offset: z.number().int().min(1),
});

// Stretch carries which edge was dragged and where it landed, in
// session samples from the clip's own window start — one measurement
// covering both edges (ui-edits.ts). The start edge's number is how far
// that edge travelled and may be negative; the end edge's is the
// window's new length, so it is at least one sample.
const stretchSchema = z.object({
  type: z.literal('stretch'),
  file: z.string().optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  entry: z.number().int().min(0),
  edge: z.enum(['start', 'end']),
  offset: z.number().int(),
});

const upSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('play') }),
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('stop') }),
  z.object({ type: z.literal('locate'), sample: z.number().int().min(0) }),
  z.object({ type: z.literal('device'), name: z.string() }),
  z.object({ type: z.literal('solo'), track: z.string().nullable() }),
  editSchema,
  moveSchema,
  splitSchema,
  stretchSchema,
  insertAddSchema,
  insertEditSchema,
  insertRemoveSchema,
]);

// Envelope resolution: one peak per bucket across the whole song. 1200
// is finer than any lane is wide on a normal screen, so zooming in
// stays smooth without shipping a second resolution.
const WAVE_BUCKETS = 1200;

// The file a request path names inside the client's build output, or
// undefined when it would land outside it. The prefix compared ends in a
// separator, so a sibling such as `ui/dist-evil` is outside: a bare
// `startsWith(distDir)` admits any directory whose name merely begins
// with `dist` (#163 review).
export function staticFile(distDir: string, pathname: string): string | undefined {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = normalize(join(distDir, rel));
  return file.startsWith(normalize(distDir) + sep) ? file : undefined;
}

export interface UiOptions {
  port?: number;
  open?: boolean;
  browser?: boolean; // open a tab instead of the app window
}

export async function runUi(root: string, songName: string, options: UiOptions = {}): Promise<void> {
  const token = randomBytes(16).toString('hex');
  let soloed: string | null = null;
  let ctx: MusicalContext | undefined;

  // The session first. A song that cannot compile fails here rather than
  // half-opening — but the message has to survive the trip: whoever
  // launched a window may never look at the terminal it came from, and
  // "nothing happened" is the worst possible rendering of "creek's takes
  // have not been generated yet". So the reason is restated as the
  // window's own failure, pointing at the command that fixes it.
  let compiled: CompiledSession;
  try {
    compiled = await compileSession(root, songName);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `field ui cannot open "${songName}" — the song does not compile yet:\n\n${detail}\n\n` +
        `Fix that, then run field ui ${songName} again. ` +
        `(field play ${songName} fails the same way, for the same reason.)`,
    );
  }
  // Everything that can refuse without touching the daemon refuses
  // first: the client build, and the port. Loading the session replaces
  // whatever the daemon is playing, so a taken --port found after that
  // would cost the playing session and then crash.
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const distDir = join(packageRoot, 'ui', 'dist');
  const http = createServer();
  await new Promise<void>((resolve, reject) => {
    const refuse = (err: NodeJS.ErrnoException) =>
      reject(
        err.code === 'EADDRINUSE'
          ? new Error(`field ui: port ${options.port} is already in use — pick another with --port, or omit it`)
          : err,
      );
    http.once('error', refuse);
    http.listen(options.port ?? 0, '127.0.0.1', () => {
      http.off('error', refuse);
      resolve();
    });
  });
  if (!existsSync(join(distDir, 'index.html'))) {
    http.close();
    throw new Error(`the UI is not built — run ${BUILD_UI}`);
  }

  // From here a failure must not leave the port bound behind it.
  const connectAndLoad = async () => {
    const connected = await AudiodClient.connect(root);
    if (!connected.supports('session') || !connected.supports('swap')) {
      connected.close();
      throw new Error(
        `field-audiod ${connected.daemonVersion} predates live sessions — field transport quit, then retry`,
      );
    }
    // A `field keys` routed into this song, or a monitored take
    // (live-supercollider.md chunk 3 and §12), keeps its inputs through
    // this load, or it goes silent.
    const liveInputs = await liveInputsFor(connected, songName);
    if (liveInputs.length > 0) compiled = await compileSession(root, songName, { inputs: liveInputs });
    return { client: connected, loaded: await connected.session(compiled.session) };
  };
  let client: AudiodClient;
  let loaded: Awaited<ReturnType<AudiodClient['session']>>;
  try {
    ({ client, loaded } = await connectAndLoad());
  } catch (err) {
    http.close();
    throw err;
  }
  ctx = musicalContext(loadProject(root), `songs/${songName}`, loaded.sample_rate);

  const mainFile = () => {
    const project = loadProject(root);
    const song = project.songs.find((s) => s.name === songName);
    const main = song?.tracks.find((t) => t.data.name === SONG_OUTPUT_NAME);
    if (!song || !main) throw new Error(`song "${songName}" lost its main track`);
    return { project, song, main };
  };

  const snapshot = async (): Promise<UiSnapshot> => {
    const { song, main } = mainFile();
    const status = await client.status();
    return {
      type: 'snapshot' as const,
      song: songName,
      file: { path: main.path },
      soloed,
      devices: await client.devices(),
      status: {
        ...status,
        musical: formatPosition(status.sample, loaded.sample_rate, ctx),
      },
      // The view runs the playhead between the daemon's 250 ms events;
      // these are the same arrays this process builds its own TempoMap
      // from, so the two projections cannot drift apart.
      // song.time is already the loaded schema type, and assigning it
      // straight into UiClock is what makes the boundary real: a tempo
      // or meter schema change that outgrows the protocol becomes a
      // compile error here rather than a shape the view cannot read.
      // A song without a tempo map has no bars to spell, and the
      // server-rendered sample readout stands.
      clock: song.time
        ? { sampleRate: loaded.sample_rate, tempo: song.time.tempo, meter: song.time.meter }
        : undefined,
      // The song in time. Envelopes are memoised inside the projection,
      // keyed on each artifact's own size and mtime.
      timeline: projectTimeline(
        root,
        song,
        loaded.sample_rate,
        status.samples > 0 ? status.samples : loaded.samples,
        WAVE_BUCKETS,
      ),
    };
  };

  const sockets = new Set<WebSocket>();
  // Whether any view has connected yet: a shell that exits before one
  // does never started, which is not the same as a window closed.
  let connectedOnce = false;
  const broadcast = (message: unknown) => {
    const line = JSON.stringify(message);
    for (const socket of sockets) socket.send(line);
  };

  // The view re-renders on every snapshot, so a snapshot that says
  // nothing new is a visible flicker for no information. The watch loop
  // legitimately recompiles several times per edit — the freeze pass
  // alone recompiles after building dirty stems — and on a synced folder
  // the filesystem produces events nobody asked for. One click was
  // landing as up to eight identical renders, with the stale ones
  // flipping the button back before correcting. Only differences ship.
  //
  // Serialized rather than field-compared because the snapshot IS the
  // wire format: if two of them serialize identically the view cannot
  // tell them apart, which is exactly the test worth applying.
  let lastSent: string | undefined;
  let pending: Promise<void> | undefined;
  const pushSnapshot = async (): Promise<void> => {
    // One at a time: two overlapping snapshots can read the file in one
    // order and arrive in the other, which is how a just-cleared mute
    // came back for a frame.
    const run = async () => {
      try {
        const snap = await snapshot();
        // Compare everything except the playhead. Position and its
        // musical spelling advance on their own the whole time a song is
        // playing, so including them means no two snapshots ever match
        // and the dedupe never fires precisely when the flicker is worst.
        // The view gets position from `position` events regardless —
        // that is the channel built for a value that changes constantly.
        const { sample: _s, musical: _m, ...stable } = snap.status;
        const key = JSON.stringify({ ...snap, status: stable });
        if (key === lastSent) return;
        lastSent = key;
        const line = JSON.stringify(snap);
        for (const socket of sockets) socket.send(line);
      } catch (err) {
        broadcast({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    };
    pending = (pending ?? Promise.resolve()).then(run, run);
    return pending;
  };

  client.on('event', (event: { event: string; sample?: number }) => {
    broadcast({
      type: 'event',
      event,
      ...(event.event === 'position' && typeof event.sample === 'number'
        ? { musical: formatPosition(event.sample, loaded.sample_rate, ctx) }
        : {}),
    });
  });

  // The recompile every op that changes the session shares. While a solo
  // is held, every file edit is a swap of the soloed compile: a ramp
  // addresses (track, input index) in the *daemon's* session, and the
  // soloed session's indexes are not the un-soloed compile's, so ramping
  // across that boundary would move the wrong fader.
  const swapSession = async (solo: string | null = soloed) => {
    const liveInputs = await liveInputsFor(client, songName);
    compiled = await compileSession(root, songName, {
      ...(solo !== null ? { solo } : {}),
      ...(liveInputs.length > 0 ? { inputs: liveInputs } : {}),
    });
    const swapped = await client.session(compiled.session);
    ctx = musicalContext(loadProject(root), `songs/${songName}`, swapped.sample_rate);
  };

  const watchAbort = new AbortController();
  const watchDone = watchLiveSession(
    root,
    songName,
    compiled,
    { signal: watchAbort.signal, inputs: () => liveInputsFor(client, songName) },
    {
      onEdit: async (edit, fresh) => {
        // A recompile that changed nothing in the session — the watch's
        // first pass at launch, a comment edit, a save with no change, a
        // synced folder's churn — reloads nothing. The snapshot still goes
        // out, because a comment edit moves the file hashes the view holds.
        if (edit.kind === 'same') {
          await pushSnapshot();
          return;
        }
        if (soloed !== null) {
          // A soloed track renamed or deleted in an editor would make
          // every later swap throw; the solo goes with the track, and the
          // plain session plays on.
          const held = soloed;
          if (!mainFile().song.tracks.some((t) => t.data.name === held)) soloed = null;
          await swapSession();
        } else if (edit.kind === 'ramps') {
          for (const ramp of edit.ramps) await client.ramp(ramp.track, ramp.input, ramp.gain_db);
        } else {
          const swapped = await client.session(fresh);
          compiled = { ...compiled, session: fresh };
          ctx = musicalContext(loadProject(root), `songs/${songName}`, swapped.sample_rate);
        }
        await pushSnapshot();
      },
      // A red project reaches the view through onError: watch-live folds
      // diagnostics into the compile failure it reports.
      onError: (err: Error) => broadcast({ type: 'error', message: err.message }),
    },
  );

  // The owner's own time, falling back to the song's — the same rule the
  // timeline renders by (nested-tracks.md §13), so a clip lands exactly
  // where the drag showed it.
  const localMaps = ({ owner, song }: { owner: LoadedSong['tracks'][number]; song: LoadedSong }) =>
    ownerClock(owner, song, loaded.sample_rate);

  // A song package's mix is spread over the files the Field app keeps it
  // in, a lane's level in its parent's inputs/ and each insert in its own
  // file, so an edit writes that one file. Only the loader knows the rules
  // that span files, so the song is loaded again after the write, and a
  // write that adds an error is put back as it was, refused with that
  // error rather than turning the song red with only a hand edit to undo
  // it. Errors the project already had do not block.
  const packageWrite = async (socket: WebSocket, project: LoadedProject, files: string[], change: () => void) => {
    const isError = (d: Diagnostic) => d.severity !== 'warning';
    const before = new Set(project.diagnostics.filter(isError).map(formatDiagnostic));
    const kept = files.map((f) => ({ f, text: existsSync(f) ? readFileSync(f, 'utf8') : undefined }));
    try {
      change();
    } catch (err) {
      socket.send(JSON.stringify({ type: 'error', message: `not written: ${(err as Error).message}` }));
      return;
    }
    const added = loadProject(root).diagnostics.filter(isError).find((d) => !before.has(formatDiagnostic(d)));
    if (added !== undefined) {
      for (const { f, text } of kept) {
        if (text === undefined) rmSync(f, { force: true });
        else writeFileSync(f, text);
      }
      socket.send(JSON.stringify({ type: 'error', message: `not written: ${added.message}` }));
      return;
    }
    await pushSnapshot();
  };
  // A package track's lanes and inserts, by where each comes from.
  // The view's places in it hold only while its files are as the view saw
  // them, so a stale gesture refreshes rather than edits what's there now.
  const packageTrack = async (socket: WebSocket, file: string | undefined, sha256: string) => {
    const { project, song, main } = mainFile();
    // Resolved against the song's own track paths, never joined: a
    // client-supplied path reaching join(root, …) is a traversal, and
    // this socket accepts writes.
    const owner = file === undefined ? main : song.tracks.find((t) => t.path === file);
    const origins = owner !== undefined ? song.package?.origins?.get(owner.data.name) : undefined;
    if (owner === undefined || origins === undefined) {
      socket.send(JSON.stringify({ type: 'error', message: `no such track file: ${file}` }));
      return null;
    }
    if (sha256Text(owner.raw) !== sha256) {
      // Stale base: the files moved underneath this view. Refresh rather
      // than write through (ui.md §4).
      socket.send(JSON.stringify({ type: 'error', message: 'file changed underneath — refreshed' }));
      await pushSnapshot();
      return null;
    }
    return { project, song, owner, origins, dir: join(root, song.dir) };
  };
  // A clip in a song package is a lane, a generated part, or an audio
  // part, each in a file of its own (ui-package.ts), so a move, split, or
  // stretch writes that file, and a split a second one beside it.
  const packageClip = async (
    socket: WebSocket,
    msg: { file?: string | undefined; sha256: string; entry: number },
    gesture: ClipGesture,
  ): Promise<void> => {
    const pkg = await packageTrack(socket, msg.file, msg.sha256);
    if (pkg === null) return;
    const result = editPackageClip(
      {
        songDir: pkg.dir,
        song: pkg.song,
        owner: pkg.owner,
        index: msg.entry,
        origin: pkg.origins.inputs[msg.entry],
        clock: localMaps(pkg),
        rate: loaded.sample_rate,
      },
      gesture,
    );
    if (!result.ok) {
      socket.send(JSON.stringify({ type: 'error', message: result.message }));
      if (result.refresh) await pushSnapshot();
      return;
    }
    await packageWrite(socket, pkg.project, [...result.files.keys()], () => {
      for (const [file, text] of result.files) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
      }
    });
  };

  // No daemon push after a write: the watch loop owns carrying file edits
  // into the session, for the UI exactly as for a hand edit in an editor.
  // The *view* does not wait for it, though. The file is written, so a
  // snapshot taken then is authoritative, and taking it at once is what
  // makes a click feel like it landed — waiting for the watch put a
  // debounce and a recompile between pressing M and seeing it, and let an
  // in-flight recompile answer first with the old value.
  const handleEdit = async (socket: WebSocket, msg: z.infer<typeof editSchema>) => {
    const pkg = await packageTrack(socket, msg.file, msg.sha256);
    if (pkg === null) return;
    const origin = pkg.origins.inputs[msg.entry];
    const lane = origin?.kind === 'lane' ? origin.file : undefined;
    if (lane === undefined) {
      socket.send(
        JSON.stringify({ type: 'error', message: "not written: in a song package, the UI sets a lane's level, pan, and mute, and not a clip's yet" }),
      );
      return;
    }
    await packageWrite(socket, pkg.project, [join(pkg.dir, lane)], () => editPackageLane(pkg.dir, lane, msg.set));
  };

  const handleMove = (socket: WebSocket, msg: z.infer<typeof moveSchema>) =>
    packageClip(socket, msg, { op: 'move', delta: msg.delta });

  const handleSplit = (socket: WebSocket, msg: z.infer<typeof splitSchema>) =>
    packageClip(socket, msg, { op: 'split', offset: msg.offset });

  const handleStretch = (socket: WebSocket, msg: z.infer<typeof stretchSchema>) =>
    packageClip(socket, msg, { op: 'stretch', edge: msg.edge, offset: msg.offset });

  // Insert ops: the same resolution discipline as placements, against
  // the placed track's own files. The stale guard is the track's hash — a
  // lane carries it as trackSha256 precisely so these ops can hold it.
  const handleInsertAdd = async (socket: WebSocket, msg: z.infer<typeof insertAddSchema>) => {
    const pkg = await packageTrack(socket, msg.file, msg.sha256);
    if (pkg === null) return;
    // At the chain's end, ahead of the lane's fader and pan.
    const id = `insert-${randomUUID()}`;
    const track = pkg.owner.data.name;
    const file = join(pkg.dir, 'tracks', track === SONG_OUTPUT_NAME ? 'master' : track, 'inserts', `${id}.yaml`);
    await packageWrite(socket, pkg.project, [file], () => {
      addPackageInsert(pkg.dir, track, freshInsert(msg.effect) as Insert, packageChain(pkg.dir, track).length, id);
    });
  };

  const handleInsertEdit = async (socket: WebSocket, msg: z.infer<typeof insertEditSchema>) => {
    const pkg = await packageTrack(socket, msg.file, msg.sha256);
    if (pkg === null) return;
    const origin = pkg.origins.inserts[msg.entry];
    // field-cli's own effects keep their settings as their file's keys;
    // an EQ keeps banks the app writes, which this edit would lose.
    if (origin === undefined || origin.kind !== 'field') {
      socket.send(
        JSON.stringify({ type: 'error', message: "not written: in a song package, the UI edits field-cli's own effects, and not an EQ, a level, or a plugin yet" }),
      );
      return;
    }
    const checked = checkInsertEdit(origin.effect, msg.set);
    if (!checked.ok) {
      socket.send(JSON.stringify({ type: 'error', message: checked.message }));
      return;
    }
    await packageWrite(socket, pkg.project, [join(pkg.dir, origin.file)], () =>
      editPackageInsert(pkg.dir, origin.file, checked.values, checked.defaults),
    );
  };

  const handleInsertRemove = async (socket: WebSocket, msg: z.infer<typeof insertRemoveSchema>) => {
    const pkg = await packageTrack(socket, msg.file, msg.sha256);
    if (pkg === null) return;
    const origin = pkg.origins.inserts[msg.entry];
    if (origin === undefined) {
      socket.send(JSON.stringify({ type: 'error', message: "not written: this insert comes from the master section, which the UI can't remove" }));
      return;
    }
    await packageWrite(socket, pkg.project, [join(pkg.dir, origin.file)], () => removePackageInsert(pkg.dir, origin.file));
  };

  // File-writing messages run one at a time, each read, hash check, and
  // write finishing before the next one reads. ws delivers every message
  // in one socket read back to back in the same tick, so two gestures
  // that arrived while the server was busy would otherwise both pass the
  // stale-hash check against the same bytes, and the second write would
  // silently replace the first. In sequence, the second sees the first's
  // write and is refused as stale, with a refresh.
  let writes: Promise<void> = Promise.resolve();
  const oneWriteAtATime = (op: () => Promise<void>): Promise<void> => {
    const next = writes.then(op, op);
    writes = next.catch(() => {});
    return next;
  };

  const handle = async (socket: WebSocket, raw: string) => {
    const parsed = upSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      socket.send(JSON.stringify({ type: 'error', message: 'bad request' }));
      return;
    }
    const msg = parsed.data;
    try {
      if (msg.type === 'play') await client.play();
      else if (msg.type === 'pause' || msg.type === 'stop') {
        // Position events stop with the transport, so the view's playhead
        // would stay at the last one — up to 250 ms short of a pause, and
        // wherever it was after a stop returns to 0 — and a split cuts at
        // the playhead. The snapshot carries where the transport is now,
        // forced through the dedupe for the reason locate gives below.
        if (msg.type === 'pause') await client.pause();
        else await client.stop();
        lastSent = undefined;
        await pushSnapshot();
      } else if (msg.type === 'locate') {
        await client.locate(msg.sample);
        // Locate moves exactly the field the dedupe ignores, so the
        // comparison would suppress the one update that matters — and
        // while paused the daemon broadcasts no position events at all,
        // so nothing else would move the playhead. Clearing the
        // last-sent key forces this one through.
        lastSent = undefined;
        await pushSnapshot();
      }
      else if (msg.type === 'device') {
        await client.selectDevice(msg.name);
        await pushSnapshot();
      } else if (msg.type === 'solo') {
        // Held only once the swap succeeded: a refused solo leaves the
        // session, and the view, as they were.
        await swapSession(msg.track);
        soloed = msg.track;
        await pushSnapshot();
      } else if (msg.type === 'edit') {
        await oneWriteAtATime(() => handleEdit(socket, msg));
      } else if (msg.type === 'move') {
        await oneWriteAtATime(() => handleMove(socket, msg));
      } else if (msg.type === 'split') {
        await oneWriteAtATime(() => handleSplit(socket, msg));
      } else if (msg.type === 'stretch') {
        await oneWriteAtATime(() => handleStretch(socket, msg));
      } else if (msg.type === 'insert-add') {
        await oneWriteAtATime(() => handleInsertAdd(socket, msg));
      } else if (msg.type === 'insert-edit') {
        await oneWriteAtATime(() => handleInsertEdit(socket, msg));
      } else if (msg.type === 'insert-remove') {
        await oneWriteAtATime(() => handleInsertRemove(socket, msg));
      }
    } catch (err) {
      socket.send(
        JSON.stringify({ type: 'error', message: err instanceof Error ? err.message : String(err) }),
      );
    }
  };

  // Static assets: the client's build output in distDir, shipped with
  // the package.
  const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
  };
  const serveStatic = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const file = staticFile(distDir, url.pathname);
    if (file === undefined || !existsSync(file)) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  };

  http.on('request', serveStatic);
  const wss = new WebSocketServer({ noServer: true });
  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const origin = req.headers.origin;
    const address = http.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const originOk =
      origin === undefined ||
      origin === `http://127.0.0.1:${port}` ||
      origin === `http://localhost:${port}`;
    if (!originOk || url.pathname !== '/ws' || url.searchParams.get('t') !== token) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      connectedOnce = true;
      sockets.add(ws);
      ws.on('message', (data) => void handle(ws, String(data)));
      ws.on('close', () => sockets.delete(ws));
      // Through the same chain the broadcasts use, or a window can open
      // on a stale value: this read starts before an edit, an edit's
      // broadcast reaches the freshly added socket first, and then this
      // one resolves and overwrites it with the older state — the same
      // frame-of-wrong-state the chain exists to prevent, arriving
      // through the door instead of mid-session. Sent directly rather
      // than via pushSnapshot because a new socket must be told the
      // current state even when it matches what everyone else was last
      // told, which is exactly what the dedupe suppresses. lastSent is
      // deliberately not touched here: this send informs one socket, and
      // claiming it for all of them would suppress the next broadcast
      // the others still need.
      pending = (pending ?? Promise.resolve()).then(
        async () => {
          try {
            ws.send(JSON.stringify(await snapshot()));
          } catch (err) {
            // Same discipline as pushSnapshot's run: a rejection escaping
            // here would poison `pending` itself, and with nothing else
            // chaining onto it Node's default takes an unhandled
            // rejection as fatal — ending the session, and the window
            // with it, over one failed read. Telling the window instead
            // costs nothing and says what happened.
            try {
              const message = err instanceof Error ? err.message : String(err);
              ws.send(JSON.stringify({ type: 'error', message }));
            } catch {
              // The socket is gone; there is nobody left to tell.
            }
          }
        },
        () => {},
      );
    });
  });

  const address = http.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const url = `http://127.0.0.1:${port}/?t=${token}`;
  process.stdout.write(`field ui: ${url}\n`);
  // The shell is the front door (ui.md §6, settling §5's open question):
  // a window of its own rather than a tab in whatever browser happens to
  // be default — it owns its lifetime, and it can mirror the page's
  // console to this terminal, which is the only reason the first blank
  // window was diagnosable at all. --browser opts back out. A missing
  // Electron, or a shell that exits before its window connects (the
  // binary failed to download, or there is no display), falls back to a
  // browser rather than ending the session; the printed URL always
  // works. The dependency's weight is recorded in project-core.md §5.
  const { spawn } = await import('node:child_process');
  let shell: ReturnType<typeof spawn> | undefined;
  const openInBrowser = () => {
    const opener =
      process.platform === 'darwin'
        ? { cmd: 'open', args: [url] }
        : process.platform === 'win32'
          ? { cmd: 'cmd', args: ['/c', 'start', '', url] }
          : { cmd: 'xdg-open', args: [url] };
    const child = spawn(opener.cmd, opener.args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  };
  if (options.open !== false) {
    if (options.browser === true) {
      openInBrowser();
    } else {
      const electron = join(packageRoot, 'ui', 'node_modules', 'electron', 'cli.js');
      const shellEntry = join(packageRoot, 'ui', 'shell.cjs');
      if (existsSync(electron) && existsSync(shellEntry)) {
        // stderr inherited on purpose: the shell mirrors the page's
        // console here, which is the only place a blank window can
        // explain itself.
        // The URL rides in the environment: it carries the session
        // token, and argv is readable by other users on a shared machine.
        //
        // The shell's profile is made here, fresh by mkdtemp so no other
        // user can have made it first, and removed here once the shell
        // has exited. The shell cannot remove it itself: Electron's quit
        // fires while Chromium still holds the profile's files open, and
        // Windows refuses to delete an open file.
        const profile = mkdtempSync(join(tmpdir(), 'field-ui-profile-'));
        const launched = spawn(process.execPath, [electron, shellEntry], {
          stdio: ['ignore', 'ignore', 'inherit'],
          env: { ...process.env, FIELD_UI_URL: url, FIELD_UI_PROFILE: profile },
        });
        shell = launched;
        launched.once('exit', () => {
          try {
            // Retried, because on Windows a Chromium helper can still be
            // letting go of the profile's files as the shell exits.
            rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          } catch {
            // An orphaned Electron can still hold it on Windows after a
            // kill; the temp directory is the OS's to clear then.
          }
        });
        shell.on('error', () => {
          process.stderr.write('field ui: could not start the app shell; opening a browser\n');
          openInBrowser();
        });
      } else {
        process.stderr.write(
          `field ui: the app shell is not installed (${INSTALL_UI}); opening a browser\n`,
        );
        openInBrowser();
      }
    }
  }

  // The session ends on ctrl-c, or when the window closes — the shell
  // window IS the app, so outliving it would leave a server nobody can
  // reach. A browser tab has no such signal and keeps the ctrl-c
  // contract the printed URL implies.
  await new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
    shell?.once('exit', (code) => {
      // Electron's cli.js exits non-zero when the binary is missing (it
      // downloads on first use) or cannot open a window. Before any view
      // connected, that is a failed start: say so, open a browser, and
      // keep the session. After one did, the window closed.
      if (code !== 0 && !connectedOnce) {
        process.stderr.write(`field ui: the app shell exited (${code}) before it opened; opening a browser\n`);
        shell = undefined;
        openInBrowser();
        return;
      }
      resolve();
    });
  });
  // The profile goes in the shell's exit handler. A shell still running
  // keeps this process alive until that handler has run, so nothing here
  // waits for it.
  if (shell !== undefined && shell.exitCode === null) shell.kill();
  watchAbort.abort();
  // Ending the session ends the playback it started: the daemon stops
  // only at the end of the stream and stays up while playing, so closing
  // the window mid-song would otherwise leave it playing with nothing
  // left to stop it. `field play` stops on its way out the same way.
  await client.stop().catch(() => {});
  // http.close() leaves upgraded sockets alone, and an open tab would
  // keep this process alive past the first ctrl-c.
  for (const socket of sockets) socket.terminate();
  http.close();
  client.close();
  await watchDone.catch(() => {});
}
