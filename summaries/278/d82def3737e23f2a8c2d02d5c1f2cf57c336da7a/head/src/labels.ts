// Build labels (project-core.md §3.4): `//path:name`, with wildcards
// `//path/...` (everything under path) and `//path:all` (everything in
// one package). The project model is the build file — packages derive
// from it by convention, and a package is the *singular* of the
// directory that holds it, because a label addresses one thing:
// `//songs/creek/track:keys` reads "the keys track" (project-layout.md
// §4.5, amended).
//   entity file      songs/creek/tracks/drums.yaml   → //songs/creek/track:drums
//   collection file  songs/creek/assets.yaml         → //songs/creek/asset:<entry>
//                    shared/assets.yaml              → //shared/asset:<entry>
// The directories and the ledger's `assets:` key stay plural: a folder
// and a list hold many, which is the distinction the singular package
// draws attention to.
// Canonical form is absolute; the CLI additionally accepts songs-relative
// shorthand (`creek/track:master` = `//songs/creek/track:master`) because
// nearly everything addressable lives under songs/, and a bare song name
// (`creek`) means its output track — `main` is a convention, not a
// requirement, so a song with no track by that name gets a clean
// no-such-label error. Other roots (`//shared/...`) keep the full form.

export interface Label {
  pkg: string; // slash-separated path, no leading or trailing slash
  name: string;
}

export type LabelPattern =
  | { kind: 'label'; label: Label }
  | { kind: 'package-all'; pkg: string } // //pkg:all
  | { kind: 'tree'; pkg: string }; // //pkg/...

const PKG_PATTERN = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/;
const NAME_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

// Names the grammar claims for itself: `:all` is package expansion, so no
// addressable thing may be named `all`.
export const RESERVED_LABEL_NAME = 'all';

// The shared ledger's package (project-layout.md §1.6): shared/assets.yaml
// pins reusable committed audio, labeled //shared/asset:<name>.
export const SHARED_ASSETS_PKG = 'shared/asset';

// The one cross-scope reference a clip may make (project-layout.md §1.5):
// a bare name resolves in the song's own ledger, the full
// //shared/asset:<name> label crosses into the shared scope. Returns the
// shared asset's name, or undefined for a bare (song-scoped) ref.
export function sharedAssetName(ref: string): string | undefined {
  const prefix = `//${SHARED_ASSETS_PKG}:`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : undefined;
}

// How a track is named from inside its own song: in a stem's `sources`
// wiring, and in a clip's `source:` (nested-tracks.md §1.11 — a clip is a
// placement, and a placement is a stem at a time). Tracks are not in the
// song's one namespace (project-layout.md §4.3) — a track and a sound may
// share a name — so a bare slug would be ambiguous exactly where wiring
// must not be. The prefix cannot collide with a source ref: bare refs are
// slugs, which have no colon, and the only other spelling is
// //shared/asset:.
const TRACK_REF_PREFIX = 'track:';
export function trackRef(name: string): string {
  return `${TRACK_REF_PREFIX}${name}`;
}
export function trackRefName(ref: string): string | undefined {
  return ref.startsWith(TRACK_REF_PREFIX) ? ref.slice(TRACK_REF_PREFIX.length) : undefined;
}

// A generator entry's render in the same wiring: `gen:<name>` names the
// node minted for an inline generator (nested-tracks.md §18 step 2,
// option A — every generator entry is a node, labeled
// //songs/<song>/gen:<name>, where <name> is the owning track's name,
// or <track>-<id> when the entry carries an id). Never authored — a
// generator is written inline, so this spelling exists only in wiring
// and in labels.
const GEN_REF_PREFIX = 'gen:';
export function genRef(name: string): string {
  return `${GEN_REF_PREFIX}${name}`;
}
export function genRefName(ref: string): string | undefined {
  return ref.startsWith(GEN_REF_PREFIX) ? ref.slice(GEN_REF_PREFIX.length) : undefined;
}

// A rate conversion the graph minted at an edge (multi-rate.md decision
// 4): `convert:<name>` in wiring, //songs/<song>/convert:<name> as a
// label. Never authored — the whole point of the node is that nobody
// writes it — so like gen: the spelling exists only in wiring and labels.
const CONVERT_REF_PREFIX = 'convert:';
export function convertRef(name: string): string {
  return `${CONVERT_REF_PREFIX}${name}`;
}
export function convertRefName(ref: string): string | undefined {
  return ref.startsWith(CONVERT_REF_PREFIX) ? ref.slice(CONVERT_REF_PREFIX.length) : undefined;
}

// A stretched render the graph minted for an `audio:` entry with a
// `stretch:` (song-packages.md §9.15): `stretch:<name>` in wiring,
// //songs/<song>/stretch:<name> as a label, named for the audio, the speed,
// and whether the pitch is kept. Never authored, like gen: and convert:.
const STRETCH_REF_PREFIX = 'stretch:';
export function stretchRef(name: string): string {
  return `${STRETCH_REF_PREFIX}${name}`;
}
export function stretchRefName(ref: string): string | undefined {
  return ref.startsWith(STRETCH_REF_PREFIX) ? ref.slice(STRETCH_REF_PREFIX.length) : undefined;
}

// A record entry's node in wiring: `record:<name>` names the record node
// (recording.md §4) — the owning track's name, or <track>-<id> — whose
// chosen take the entry plays. The graph expands every record entry
// into a window over that take's ledger asset before planning (graph.ts
// withTakes), so this spelling reaches a plan only when something
// skipped the expansion, and then it resolves to nothing, loudly.
const RECORD_REF_PREFIX = 'record:';
export function recordRef(name: string): string {
  return `${RECORD_REF_PREFIX}${name}`;
}
export function recordRefName(ref: string): string | undefined {
  return ref.startsWith(RECORD_REF_PREFIX) ? ref.slice(RECORD_REF_PREFIX.length) : undefined;
}

// A pre-insert tap the graph minted for a `tap: pre` send
// (nested-tracks.md §19 decision 6): `tap:<sender>` in wiring,
// //songs/<song>/tap:<sender> as a label — the sender's stem before its
// inserts, which is the only tap point that is not simply the stem.
// Never authored, like gen: and convert:.
const TAP_REF_PREFIX = 'tap:';
export function tapRef(name: string): string {
  return `${TAP_REF_PREFIX}${name}`;
}
export function tapRefName(ref: string): string | undefined {
  return ref.startsWith(TAP_REF_PREFIX) ? ref.slice(TAP_REF_PREFIX.length) : undefined;
}

export function formatLabel(label: Label): string {
  return `//${label.pkg}:${label.name}`;
}

export function parseLabel(text: string): Label {
  const pattern = parsePattern(text);
  if (pattern.kind !== 'label') {
    throw new Error(`expected a single label, got pattern "${text}"`);
  }
  return pattern.label;
}

// The name a song's output goes by. A convention rather than a type
// (nested-tracks.md §1.2: role lives in the name), and the one place it is
// spelled: a bare song name resolves through it, and it is how a track
// claims the song's declared length.
//
// The kind is the track's. `creek` means `//songs/creek/track:master` — one
// spelling, no fallback to the mix, which is why this and bloom's
// migration are one flag day rather than two halves that each work alone.
export const SONG_OUTPUT_NAME = 'master';
// The output's name before it was `master`, the word music uses for it
// and the one the Field app writes. It stays reserved, so a track of
// that name can't be mistaken for the song's output.
export const RETIRED_OUTPUT_NAME = 'main';

export function parsePattern(text: string): LabelPattern {
  if (!text.startsWith('//')) {
    if (text.startsWith('/')) {
      throw new Error(`invalid label "${text}": use //pkg:name, or songs-relative pkg:name`);
    }
    // A bare song name is its output track, the thing you almost always want.
    if (!text.includes('/') && !text.includes(':') && text !== '...') {
      text = `${text}/track:${SONG_OUTPUT_NAME}`;
    }
    // Uniformly: no special cases, so a song named "songs" stays
    // addressable like any other. The absolute form is the escape hatch.
    text = `//songs/${text}`;
  }
  const rest = text.slice(2);

  if (rest === '...') return { kind: 'tree', pkg: '' }; // //... = everything
  if (rest.endsWith('/...')) {
    const pkg = rest.slice(0, -4);
    if (!PKG_PATTERN.test(pkg)) throw new Error(`invalid package in "${text}"`);
    return { kind: 'tree', pkg };
  }

  const colon = rest.indexOf(':');
  if (colon === -1) {
    throw new Error(`missing label name in "${text}" (use //pkg:name, //pkg:all, or //pkg/...)`);
  }
  const pkg = rest.slice(0, colon);
  const name = rest.slice(colon + 1);
  if (!PKG_PATTERN.test(pkg)) throw new Error(`invalid package in "${text}"`);
  if (name === 'all') return { kind: 'package-all', pkg };
  if (!NAME_PATTERN.test(name)) throw new Error(`invalid label name in "${text}"`);
  return { kind: 'label', label: { pkg, name } };
}

export function matchesPattern(label: Label, pattern: LabelPattern): boolean {
  switch (pattern.kind) {
    case 'label':
      return label.pkg === pattern.label.pkg && label.name === pattern.label.name;
    case 'package-all':
      return label.pkg === pattern.pkg;
    case 'tree':
      return pattern.pkg === '' || label.pkg === pattern.pkg || label.pkg.startsWith(pattern.pkg + '/');
  }
}
