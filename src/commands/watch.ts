import { lstatSync, mkdirSync, rmSync, watch as fsWatch, writeFileSync, type FSWatcher } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parsePattern } from '../labels.js';
import { diagnosticErrors, formatDiagnostic, loadProject } from '../model/project.js';
import { build, type BuildOutcome, type GeneratorRunner } from '../graph/build.js';
import { buildGraph, expandPattern } from '../graph/graph.js';
import { bounceRenders } from '../package/renders.js';

// field build --watch (watch.md §2): rebuild the given labels every time
// the project changes, and say which outputs audibly moved. The loop body
// never diffs files or reasons about what an edit meant — it check-gates,
// rebuilds through the normal engine, and compares output hashes (§1.3):
// hash moved ⇒ changed, hash same ⇒ silence. A red project keeps the last
// good outputs and waits (§1.2) — a half-saved file mid-edit is the common
// case, not an error case.

export interface WatchHooks {
  // The project failed check: last good outputs stand, the next change
  // retries. Lines are "file: message", one per diagnostic.
  onDiagnostics?: (lines: string[]) => void;
  // A build completed: all outcomes, plus the ones whose output hash moved
  // since the last good build (empty on the baseline-setting first build).
  onOutcomes?: (outcomes: BuildOutcome[], changed: BuildOutcome[]) => void;
  // Something threw: last good outputs stand, the next change retries.
  // The phase says what failed — 'load' (the loader crashed on a bad
  // tree), 'build' (a generator error, a label that no longer resolves),
  // or 'watch' (the last-resort catch) — so the report never blames the
  // build for a loader crash (#34 review footnote).
  onError?: (err: Error, phase: 'load' | 'build' | 'watch') => void;
  // A change event that starts no build, by its path from the root: the
  // path hasn't changed since the latest load read it, or since the
  // bounce after that load wrote it.
  onUnchanged?: (filename: string) => void;
}

export interface WatchOptions {
  debounceMs?: number; // write-burst coalescing, default 300
  signal?: AbortSignal; // ends the session; the returned promise resolves
  runner?: GeneratorRunner;
  // Seed hash baseline (label → sha256). When provided, the first build
  // compares against it instead of silently baselining — play --watch
  // passes what the daemon started looping, so an edit landing between
  // the play's own build and the watcher's first pass is reported and
  // swapped, not absorbed (#35 review).
  baseline?: ReadonlyMap<string, string>;
}

// Everything except the build's own output and git's: watching .field/
// would self-trigger forever (§2), and .git/ churns on every command.
function relevant(filename: string): boolean {
  const top = filename.split(sep, 1)[0];
  return top !== '.field' && top !== '.git';
}

// How a path stands, compared to tell whether it changed since: absent,
// or its kind and inode, and for a file its size and its inode's change
// time to the nanosecond. Every write, rename, or restore moves that time
// to now, and nothing sets it back, as `cp -p` or `touch -t` set a
// modification time back. A directory's own time moves whenever a file in
// it does, which the file's own event reports, so it is left out.
function standing(path: string): string {
  try {
    const st = lstatSync(path, { bigint: true });
    if (st.isDirectory()) return `dir ${st.ino}`;
    return `${st.isFile() ? 'file' : 'other'} ${st.ino} ${st.size} ${st.ctimeNs}`;
  } catch {
    return 'absent';
  }
}

// When the path last changed, as its inode's change time in milliseconds.
// A path that is gone was last changed when it went, which changed the
// nearest directory above it that is still there.
function changedAt(path: string): number {
  for (let at = path; ; at = dirname(at)) {
    try {
      return lstatSync(at).ctimeMs;
    } catch {
      if (dirname(at) === at) return Infinity;
    }
  }
}

// How long the first build waits for FSEvents to report the watch's
// marker before it builds anyway.
const LIVE_DEADLINE_MS = 5000;

// Watches root and rebuilds patterns until the signal aborts. The first
// build runs once the watcher is live, and establishes the hash baseline.
// Only one build is ever in flight: a change landing mid-build marks it
// stale — its artifacts still land in the CAS (warm for later), but its
// report is discarded and the body re-runs against the fresh tree (§2
// coalescing).
export async function watchBuild(
  root: string,
  patterns: string[],
  options: WatchOptions = {},
  hooks: WatchHooks = {},
): Promise<void> {
  const debounceMs = options.debounceMs ?? 300;
  const lastGood = new Map<string, string>(options.baseline ?? []); // label → sha256
  // True once a full build has recorded every matched label. A seed only
  // speaks for the labels it names: seeded labels compare immediately,
  // while their dependencies baseline silently on the first build — only
  // after a full baseline does a newly appearing label count as changed.
  let fullBaseline = false;
  let building = false;
  let stale = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher | undefined;
  // What the bounce left at each path it touched, by absolute path. A
  // song package carries its renders, so a build writes into the song,
  // and FSEvents reports those writes as it reports an edit, often after
  // the build is over. An event for a path that still stands as the
  // bounce left it is the build's own, and starts nothing; anything else
  // at that path is an edit. The bounce names a path from the project's
  // root, which is this root resolved.
  const own = new Map<string, string>();
  const base = resolve(root);
  // When the latest load began. A load reads every file as it stands
  // then, so a path that hasn't changed since holds nothing it missed.
  let loadedFrom: number | undefined;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const runBody = async (): Promise<void> => {
    if (building) {
      stale = true;
      return;
    }
    building = true;
    try {
      do {
        stale = false;
        // Guarded like the build below: the loader reads a tree that is by
        // definition mid-edit (a dangling symlink, a file where a directory
        // belongs, a checkout mid-flight), and a throw here must be a
        // report-and-wait, not the end of the session (§1.2 — the watch
        // never dies on a bad tree).
        let project: ReturnType<typeof loadProject>;
        const loadedAt = Date.now();
        loadedFrom = loadedAt;
        try {
          project = loadProject(root);
        } catch (err) {
          hooks.onError?.(err instanceof Error ? err : new Error(String(err)), 'load');
          continue;
        }
        if (options.signal?.aborted) return;
        if (diagnosticErrors(project.diagnostics).length > 0) {
          hooks.onDiagnostics?.(project.diagnostics.map(formatDiagnostic));
          continue; // wait for the next change (or the stale re-run)
        }
        // Warnings report and the build proceeds (model/project.ts): a
        // half-wired cable must not stop the watch from rebuilding what
        // did change.
        if (project.diagnostics.length > 0) {
          hooks.onDiagnostics?.(project.diagnostics.map(formatDiagnostic));
        }
        let outcomes: BuildOutcome[];
        try {
          const graph = buildGraph(project);
          const nodes = patterns.flatMap((p) => expandPattern(graph, parsePattern(p)));
          outcomes = await build(project, graph, nodes, options.runner);
        } catch (err) {
          hooks.onError?.(err instanceof Error ? err : new Error(String(err)), 'build');
          continue;
        }
        // An abort landing mid-build must not report: the session is
        // over — edit-then-ctrl-c is an ordinary way to quit (#35
        // review).
        if (options.signal?.aborted) return;
        if (stale) continue; // a mid-build change: report nothing, go again
        // A song package carries its generated renders, as a build does.
        try {
          for (const { path, before } of bounceRenders(project, outcomes)) {
            if (before !== undefined && before >= loadedAt) {
              // Edited since the load began, so the build didn't see the
              // edit the bounce kept: build again rather than take it as
              // ours. APFS keeps a file's times in nanoseconds, and
              // Date.now() rounds down, so a doubt costs one more build.
              own.delete(path);
              stale = true;
            } else {
              own.set(path, standing(path));
            }
          }
        } catch (err) {
          hooks.onError?.(err instanceof Error ? err : new Error(String(err)), 'build');
        }
        const changed = outcomes.filter((o) => {
          const prev = lastGood.get(o.label);
          return prev !== undefined ? prev !== o.sha256 : fullBaseline;
        });
        lastGood.clear();
        for (const o of outcomes) lastGood.set(o.label, o.sha256);
        fullBaseline = true;
        hooks.onOutcomes?.(outcomes, changed);
      } while (stale && !(options.signal?.aborted ?? false));
    } finally {
      building = false;
    }
  };

  // FSEvents starts its stream on a thread of its own, after fs.watch
  // returns. Until then a write reaches the watch late, as if it had just
  // happened, or not at all. So the watch writes a marker into .field/ until
  // its watcher reports it, and only then builds: every write after the
  // marker reaches the watch, and the first build loads every write before
  // it, so an event that arrives before the marker starts nothing.
  const marker = `watch-${process.pid}-${Math.random().toString(36).slice(2)}`;
  let live = false;
  let markLive!: () => void;
  const reported = new Promise<void>((resolve) => {
    markLive = resolve;
  });
  const untilLive = async (): Promise<void> => {
    const path = join(base, '.field', marker);
    try {
      mkdirSync(join(base, '.field'), { recursive: true });
      for (const start = Date.now(); !live && !options.signal?.aborted && Date.now() - start < LIVE_DEADLINE_MS; ) {
        writeFileSync(path, '');
        await Promise.race([reported, new Promise((r) => setTimeout(r, 100))]);
      }
    } catch {
      // A root the watch can't write builds without waiting, as before.
    } finally {
      live = true;
      try {
        rmSync(path, { force: true });
      } catch {
        // Left in .field/, which the build owns and the watch ignores.
      }
    }
  };

  const onChange = (filename: string | null): void => {
    if (options.signal?.aborted) return;
    if (!live) {
      if (filename !== null && basename(filename) === marker) {
        live = true;
        markLive();
      }
      return;
    }
    if (filename !== null && !relevant(filename)) return;
    if (filename !== null) {
      const path = join(base, filename);
      // FSEvents reports a write late, sometimes long after the load that
      // read it, and sometimes twice. A path that hasn't changed since the
      // latest load began starts nothing.
      if (loadedFrom !== undefined && changedAt(path) < loadedFrom) {
        hooks.onUnchanged?.(filename);
        return;
      }
      const left = own.get(path);
      if (left !== undefined) {
        if (standing(path) === left) {
          hooks.onUnchanged?.(filename);
          return;
        }
        own.delete(path);
      }
    }
    clearTimeout(timer);
    // The catch is a last resort (loader and build throws are already
    // routed above): a rejection escaping the timer would be unhandled
    // and kill the process — the one thing a watch must never do.
    timer = setTimeout(
      () =>
        void runBody().catch((err: unknown) =>
          hooks.onError?.(err instanceof Error ? err : new Error(String(err)), 'watch'),
        ),
      debounceMs,
    );
  };

  const close = (): void => {
    clearTimeout(timer);
    watcher?.close();
    finish();
  };
  if (options.signal?.aborted) return;
  options.signal?.addEventListener('abort', close, { once: true });

  // FSEvents under the hood — recursive fs.watch is solid on macOS, and
  // macOS is the charter.
  watcher = fsWatch(root, { recursive: true }, (_event, filename) => onChange(filename));
  await untilLive();
  if (options.signal?.aborted) return;
  await runBody();
  await done;
}
