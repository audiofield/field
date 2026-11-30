# Project model

The canonical project representation is language-neutral,
schema-validated YAML in a normalized directory structure, optimized
for: semantic Git diffs, stable ordering, deterministic formatting,
mergeability, human and agent readability, explicit IDs, and explicit
dependencies.

**Decision — a native format, not DAWproject.** DAWproject is
interchange-oriented XML: poor for diffs and merges, and it models a
DAW's concepts rather than Field's (no takes-as-manifests, no build
targets, no generation recipes). A DAWproject *exporter* is a possible
later feature.

## Projects contain songs

A project is an album-shaped workspace: one or more songs plus shared
material reused across them. Songs are packages; shared material is a
library; build labels address both (`//songs/opener/track:master`,
`//shared/asset:rain`).

```text
project/
├── field.yaml            # project manifest: name, license, sample rate
├── shared/               # material reused across songs, by contract
│   ├── instruments/      # definitions that make sound (.scd, model defs, AU)
│   ├── samples/          # committed sound that just is
│   ├── plugins/          # things that change sound: chains and presets
│   └── assets.yaml       # the shared ledger: //shared/asset:<name>
├── songs/
│   └── <song>.field/     # a song package, in the Field app's layout
│       ├── song.yaml     # name, rate, version, length, loop
│       ├── time/         # the song's segments: tempo and meter
│       ├── tracks/       # a folder per track: its lanes, parts, and inserts
│       ├── comps/        # what each audio part places
│       ├── notes/        # one file per part: notes in bars and beats
│       ├── audio/        # ALL committed song sound (LFS): recorded,
│       │                 # imported, generated — a directory per item
│       │                 # (audio/<name>/), each pinned in its
│       │                 # audio.yaml beside the bytes
│       ├── markers/      # named positions, in samples (optional)
│       ├── renders/      # each generated part's render, for the app
│       └── artwork.jpg   # the song's image (optional)
├── .snapshots/           # the Field app's song captures, gitignored
└── .field/               # unversioned: cache, recording transactions, sockets
```

Designed but not yet built, arriving with the features that write them:
`field.lock` (the locked plugin and model environment),
`automation/`, `monitoring/`, and `hardware/apollo.yaml`. Recorded takes
are deliberately not on that list — they add no directory (see "Takes"
below) — and neither is hosted plugins' state, whose blobs live under
`shared/plugins/` as described below.

Exact schemas are designed in
[projects/project-core/readme.md](projects/project-core/readme.md); the layout
and its vocabulary are decided in
[projects/project-layout/readme.md](projects/project-layout/readme.md).

### The shared library

The shared library has three shelves, split by **contract** — make, is,
change (project-layout.md §1.1, §4.6):

- **`instruments/`** holds definitions that *make* sound: `.scd`
  programs, later model definitions and AU references.
- **`samples/`** holds committed sound that just *is*.
- **`plugins/`** holds things that *change* sound: chains and presets.

Whether a definition renders from a spec or responds to MIDI is a
property of how it is invoked, not of the definition — the same `.scd`
legitimately does both — so there is no shelf split along that line,
exactly as there is no loops shelf (looping is a clip property).
`shared/assets.yaml` is the shared scope's ledger: one pin per committed
file under `shared/`, labeled `//shared/asset:<name>` — with one
deliberate exception: plugin state blobs under `shared/plugins/`
(`<slug>/<sha256>.state`,
[projects/plugin-hosting/readme.md](projects/plugin-hosting/readme.md)
decision 4) carry no ledger row, because a blob's filename *is* its
content hash — the drift guard a pin exists to add is intrinsic there,
and reads resolve by hash so the directory is a convention rather than
an address.

### Song directories

Song directories are a workspace, not a library. `tracks/` holds a
folder per track — every definition is a track: an effect is an insert on
one, a render or a generative request is an entry in one (see
[tracks.md](tracks.md)) — while `audio/` holds *all* of a song's
committed sound: recorded, imported, or generated, the producer is
irrelevant. `notes/` holds the song's parts, notes you write, which a
track's `notes:` entries place (see "Parts" below).

Where a file lives declares who may see it (project-layout.md §1.5): an
entry references its own song's names plus `//shared/asset:` pins, and
nothing else.

### Sessions from the Field app

The Field app on iPhone and iPad saves each song as a session package,
a song directory named `songs/<slug>.field/`. iOS shows and sends a
directory with that extension as one item, so you can AirDrop a session
to a Mac and copy it into a project's `songs/` as it is. field-cli reads
`songs/creek.field/` as the song `creek`: its `song.yaml` says
`name: creek`, and its labels and selectors spell the slug alone, as in
`field play creek/track:master`. Every song is a package:
`field song create` makes a new one, and every command that writes into
a song writes into its package.

Another app can save songs in the same layout under an extension of its
own, such as `songs/creek.tune/`. field-cli reads a directory under any
other extension as a package when its `song.yaml` or `app.yaml` says
`version: 5` or more, and names its song by the directory's name without
the extension, so `songs/creek.tune/` is the song `creek` too. A command
that names a song, such as `field import creek`, writes into the
package that holds it, whatever its extension. Two packages that hold
one song name, such as `creek.field/` and `creek.tune/`, are an error on
the second, and field-cli reads only the first.

Any other directory under `songs/`, such as a song left in field-cli's
old one-file-per-track layout, `songs/<name>/`, is a song field-cli no
longer reads (song-packages.md §9.12). `field check` reports it as an
error that names the directory, and field-cli reads nothing in it, so a
package beside it is still the song.

A session can carry files that Field doesn't read:

- **`app.yaml`** holds the app's own state, such as its undo position.
  `field check` ignores it.
- **`.history/`** holds the app's undo history. `field check` skips it,
  and a project can commit it or leave it out of Git.
- **`.snapshots/`**, at the project's top level, holds the app's captures
  of whole songs. `field init` adds it to `.gitignore`, because Git is
  the history on a Mac.

The app also writes two files that Field reads and checks:

- **`markers.yaml`** lists the song's markers, each at a position in
  samples at the song's rate, so a tempo change never moves one against
  the audio:

  ```yaml
  # songs/creek/markers.yaml
  markers:
    - at: 0
    - at: 1152000
      name: Chorus
  ```

- **`artwork.jpg`** is the song's image, which iOS shows on the Lock
  Screen and in CarPlay. No key names it. `field check` reports a file of
  that name that isn't a JPEG and leaves its size and shape to the app.

### Song packages

The app saves a session in a layout of its own, the song package, so
that two devices editing one song offline write different files. Its
`song.yaml` says `version: 16`, or 17 once a channel holds more than one
EQ. field-cli knows a package by its folder's name, `<song>.field`, or,
under another extension, by its version, and reads it at the version
its `song.yaml` and `app.yaml` give. A `.field` package whose files give
no version of 5 or more, such as one whose `song.yaml` isn't valid YAML,
reads as the newest version, and `field check` reports what's wrong with
the file.

```text
songs/creek.field/
├── song.yaml             # name, title, rate, version, and the app's identity keys
├── app.yaml              # the app's own state, which Field ignores
├── time/a.yaml           # the song's one segment: its source, tempo, and meter
├── markers/<id>.yaml     # a marker, loop, or skip each
├── tracks/
│   ├── master/           # the song's output (tracks/main/ before version 16)
│   │   ├── track.yaml
│   │   ├── inputs/<child>.yaml    # one lane each: level, pan, pan_law, mute
│   │   └── inserts/mastering.yaml # the master section
│   └── <track>/
│       ├── track.yaml
│       ├── inputs/<child>.yaml    # on a group
│       ├── inserts/<id>.yaml      # one effect each, ordered by position
│       ├── receives/cable-<hash>.yaml  # one instance of a send it hears
│       └── parts/<id>.yaml        # where the track places a comp
├── comps/<id>.yaml       # what a comp places: takes, imports, other parts
├── audio/<id>/           # one take or import: audio.yaml and its file
└── part-deletions/       # which copy of a moved or erased part plays
```

field-cli reads the package into its track model
([tracks.md](tracks.md)), so `field check`, `field build`, `field play`,
and `field arrangement` work on it:

- **The output** is the track `master`, which a package keeps in
  `tracks/master/`, or in `tracks/main/` before version 16. Every other
  track is named by its folder, such as
  `track-20261121-191403-5c595342` or `group-1`. A parent's lanes become
  its `track:` inputs, in the order the app shows them.
- **A track plays its parts.** Where parts overlap, the part raised last
  plays, and inside a comp the take listed last plays unless a pick names
  another. Field resolves that into a row of `audio:` inputs, absolute in
  samples at the track's rate, each with the 5 ms fade the app puts at a
  seam. A looped part's repetitions meet as its loop says: with no fade
  when its `fade` is 0, and otherwise crossfading for its `fade`, the
  earlier repetition reading on into its file. A repetition that runs into
  silence, where its sound ends inside its slot or at its loop's edge,
  fades out over the 5 ms seam fade, even where an import ends. The app's fades are equal
  power, and Field's are linear.
- **Each EQ** is an `eq` insert with loudness compensation on, from its
  selected bank's enabled bands. A channel holds one EQ of its own, and
  any other says `control: own`, so `field check` fails a channel with
  two of its own.
- **A level in the chain**, the app's `gain` or a `fader` that isn't
  the lane's own, plays as a `gain` insert.
- **A send** is a cable, labeled by the send's insert id. It plays
  from each lane its track plays in that a file in the receiving track's
  `receives/` names: `cable-` and the SHA-256 of the sending track, the
  lane's parent, and the insert, joined by NUL. Its level is its
  `gain_db`, which starts at -96 dB when the file has none. A send before
  every insert the track plays taps `pre`, and one after them taps
  `post`, ahead of the lane's level and pan. A send past the lane's
  fader adds the lane's level to its own. A send that's off, or that
  closes a loop of cables and lanes, plays nothing, and Field turns off
  the same send in a loop that the app does.
- **The master section** plays its EQ, then its output fader as a
  `gain`, then a `limit` at its `ceiling_db`. An EQ whose bands are all
  bells or shelves at 0 dB plays nothing, so it isn't an insert.
- **The song's ledger** is the pins in each `audio.yaml`, so
  `field check` verifies every file against its pin. A record that
  leaves out `sample_rate`, `bit_depth`, `channels`, or `frames` plays by
  its WAV's own header.
- **Markers** keep their positions, in samples at the song's rate.
- **The song's `length`**, field-cli's own key in `song.yaml`, reaches
  the time order as a part does, so a tempo or meter change past the end
  of what's placed still plays and the song keeps its length.

Some of what a hand edit can leave in a package is an error that
`field check` reports, naming its file, and `field build` refuses to
build past:

- a package file field-cli reads, such as a `track.yaml`, a lane, a
  part, a comp, or an `audio.yaml`, that isn't valid YAML, can't be
  read, or holds a list or a single value where a map of keys belongs;
- a part whose `comp` isn't in `comps/`;
- a comp, played by a part, that places audio with no `audio.yaml` in
  `audio/`.

Some of what the app plays, Field doesn't play yet, and `field check`
warns about each one, naming its file. The song still builds without it:

- channel effects other than EQ, gain, a fader, and a send, such as a
  compressor, a delay, or a reverb;
- a send that taps between the inserts Field plays, which it taps after
  them, that taps after a pan, or that only some of its track's lanes
  send from;
- the master section's band dynamics and bus compressor, which play
  through the Fyra Mastering Audio Unit once Field hosts it;
- a part that plays at a speed of its own or backwards, or past its
  window with a head or a tail;
- a group part that windows its mix;
- an import that isn't a WAV file.

A song of more than one segment, such as one whose bars the app doubled
or cut, or whose tempo it changed, plays through the app's full time
order (song-packages.md §9.10), and so does a song of one segment at
another speed:

- **Each part** plays wherever a stretch plays its source, so a part in
  doubled bars plays twice and one in a cut range plays nowhere.
- **Each marker** shows at every place a stretch plays it.
- **The song's `time:`** has a tempo and a meter event at the start of
  each stretch that changes one. A meter change off a bar line moves to
  the next bar line, with a warning.
- **A part anchored to its bar** is placed by that bar on its source,
  which a double or a cut never renumbers: the source's bars count from
  1 at the first bar line of its own material, through the tempo and
  meter of each stretch that plays it, in source order. Material a cut
  removes, even the first bars, keeps its bars, and a double's second
  pass adds none. So the part stays on the music it named, wherever the
  song now plays that music, as the Field app places it.
- **A stretch at another speed**, which **STRETCH** writes, plays each
  part's audio stretched by the stretch's speed (song-packages.md
  §9.15). It keeps the pitch unless the segment says
  `keeps_pitch: false`, when it plays like tape. Each window it plays is
  an `audio:` input with a `stretch:` map holding the exact `speed` as
  `p/q` and `keeps_pitch`, its offsets and fades counting the stretched
  render's frames, and the build renders and caches the stretch. A
  generated part, a notes part, a MIDI take, or a part anchored to its
  bar plays unstretched from where the stretch puts its start.

field-cli's tests describe a song in a compact form, one file per track
in the shape [tracks.md](tracks.md) shows, and
`src/testing/compact-song.ts` writes it as a package through the package
writer, `packageFiles` in `src/package/write.ts`. No command reads or
writes the compact form. The writer refuses, naming each one, what a
package can't hold yet:

- a `record:` entry on the output; one whose takes have none chosen, as
  `field check` refuses it; and one whose chosen take is silent, before
  its slip or after its end, where another of its takes sounds, since a
  pick plays another take where its own has nothing;
- a `supercollider:`, `generative:`, or `notes:` entry that loops, or
  that sits on the output, where a package places only tracks;
- a cable to or from the output, with one end, with a level or a window
  on its receive, or that sends above +6 dB or below -96 dB, the app's
  range;
- the output's own `time:`, since a package places the output's lanes
  through the song's time;
- an `audio:` placement that loops in `overlay` mode or over a file
  at another rate, or that overlaps another on its track, and a
  placement of a shared asset that loops.

Two things the compact form can say don't survive a package:

- **`fade_in: 0`.** An `audio:` part plays the Field app's fade-in of up
  to 5 ms, 240 samples at 48 kHz, as the app does, so a compact entry
  with no fade-in plays with that one in a package.
- **A second root.** A package's output places every track that no
  other track places, so every track reaches the output. A track that
  reaches only another root, such as a `bed` nothing places, and a level
  answer through more than one root (`reaches()` in
  `src/model/levels.ts`), exist only in a song the tests read in memory
  with `compactSong`.

field-cli keeps what only it has in keys and files the app reads past:

- A lane holds Field's window on the child, such as `at` and `fade_in`,
  beside the app's level and pan. A second placement of one child is a
  lane file of its own, `<child>.2.yaml`, that says `track: <child>`.
- A part holds `fade_in` and `fade_out`, in samples.
- A placement in bars is a part with `anchor: bar` and its position,
  such as `bar: [9]` or `bar: [2, 3]`, counted on the part's source
  from where its bars begin, which a song field-cli writes plays from
  its start. It's placed by that position, so a tempo change moves its
  start to its bar, and its audio plays unstretched. Its `at`, which the
  Field app plays, is kept in step. A placement in samples is a part
  anchored to its time, the default, and stays put when the tempo
  changes. Both programs follow the same rule (song-packages.md §9.8).
- A `supercollider:`, `generative:`, or `notes:` entry is a part with
  no `comp`, named for its generator, that holds the entry under
  `entry:`, beside the `at`, `duration`, gain, and
  mute the Field app places a render with, and a musical entry's
  `anchor: bar` and `bar`. The entry places itself, so its musical window
  still follows the tempo. The parts in `notes/` and
  each generation's `audio/<name>/variants.yaml` keep their places.
- **`field build`**, and each pass of `field build --watch`, records in
  each generated part the key of its render, as `render: <key>`, and
  writes the render to the package's `renders/<key>.wav`, so the Field
  app can play it by its key (song-packages.md §9.7). A render's key is its action key, the name
  `field push` uploads it under, and a chosen variant's, which is a
  committed file, is its SHA-256. A build replaces the render when the
  key changes, keeps the part's `at` and `duration` in step with the
  song's tempo, and removes a render no part names. It sets only those
  keys, in the part file as it stands, so the file's other keys and its
  comments stay as they were.
- An `audio:` placement of a shared asset, `audio: //shared/asset:<name>`,
  is a part with no `comp` that holds the entry under `entry:`, as a
  render's part does, since the asset's file lives in `shared/`, outside
  the package, where a comp can't reach it (song-packages.md §9.17).
  field-cli reads it back as the same entry. A placement with no
  `duration` of its own plays the asset's file to its end, which
  field-cli measures from the file the shared ledger pins now, so a
  longer file put in its place plays whole on the next build. The part
  also holds that length as its `duration`, for the Field app, and each
  build keeps it in step. `field build` copies the
  asset's file into `renders/<sha256>.wav`, keyed by the SHA-256 the
  shared ledger pins it with, and records `render: <sha256>` in the part,
  so the Field app plays it as it plays any render.
- The song's tempo and meter are one plain addition of `s1` for each
  stretch between their changes, `time/a.yaml`, `time/a-0002.yaml`, and on,
  all at the start so they play in that order. A stretch that starts
  inside a bar names the next bar line as its `downbeat`.
- A `record:` entry's takes are the app's takes, each in `audio/<take>/`
  with its record, all in one comp, and a pick that plays the chosen one.
  The part plays what field-cli played: the chosen take from where it was
  heard, never before the song's start, read from the entry's
  `source_offset` less its `slip`, for the entry's `duration` or to the
  take's end. Each other take sits in the comp where it would play if it
  were chosen, read from the same sample of its own file. The app shows
  every take and plays the pick. A take heard off its entry's tick, as
  nearly every take is, is a part anchored to its time, because a `bar`
  counts whole ticks. A take's record keeps its `musical_position`,
  `monitoring`, and `console_preset`, even where an `audio:` placement
  also plays it, and the entry's `takes.yaml` goes. An entry with no
  takes yet is a part with no `comp` holding the entry under `entry:`,
  named for its generator, so it reads back as the same entry. This is
  how the package writer holds a test's `record:` entry; a command
  records an audio track of a package with no entry (see `field record`
  below).
- A `record:` entry on a track with an instrument records MIDI, which
  the app can't play yet, so it's a part holding the entry, as a render's
  is, and `field build` bounces its voice render to `renders/` and keeps
  its place in step with the tempo. Each take is the app's take of
  `kind: midi`, described below, and `audio/<name>/takes.yaml` stays
  where it is and still chooses.
- A cable is a send insert at the end of the chain it taps, before
  the first insert for `pre` and after the last for `post`, with one
  receive for each lane that plays its track.
- A looping `audio:` placement is a part with the app's `loop`,
  `every` and `fade` in flicks, whose comp holds the rest of the file
  from the placement's read, so a seam can crossfade into it.
- An EQ holds `normalize: false`.
- A track's `track.yaml` can hold its own `time:`. The track's placements in bars are parts anchored to their
  time, since the app would count their bars in the song's meter, and a
  build or an edit in `field ui` keeps them so. field-cli places the
  track's notes through it, and measures a
  notes part with no window of its own by it, counting each bar in the
  meter that holds where the bar falls. Where the song's time cuts or
  repeats, that part reaches as far as the track's own tempo plays it,
  so a cut inside its notes still stops it.
- A part can hold `pan` and `pan_law` inside its track, which field-cli
  plays and the app plays without.
- A tempo ramp, which the app plays as stretches each at its first
  tempo, is the song's exact `time:` in `song.yaml` beside `time_sha256`,
  a hash of the time records it holds for. field-cli plays that exact
  time while the records are unchanged, and places a part anchored to its
  bar by it too; once the app edits them, it plays what they say, and
  `field check` warns that the ramp no longer holds.
- A MIDI take is the app's take of `kind: midi`, `audio/<take>/audio.yaml`,
  naming its notes file in its record entry's folder and pinning it with
  `sha256` and `bytes`, while its entry's `takes.yaml` chooses among the
  takes. field-cli adds it to the song's ledger and never places it as
  audio; a part that holds the record entry plays the chosen take
  through the track's instrument, reaching as far as the take does.
- field-cli's own effects keep their kinds: `limit`, `plate`, `hall`,
  and `freeverb`, field-cli's Freeverb. `effect: reverb` is the Field
  app's reverb, another algorithm, which field-cli warns that it doesn't
  play yet.

The Field app opens a song with an effect kind it doesn't know
read-only, until it learns to pass one through (song-packages.md §9.5).

The commands that edit a song write its package in place, each writing
only the files it changes, so what the app wrote around them stays as it
was:

- **`field track create`** writes the track's folder and a lane at the
  end of the output's.
- **`field import`** copies the file into `audio/<name>/` and pins it in
  the `audio.yaml` beside it.
- **`field insert`** writes the insert's own file, with a `position`
  between its neighbours'.

- **`field record`** arms an audio track of a package with no `record:`
  entry, as the app records on any track, but not the output, whose
  parts the app doesn't play, which it refuses before anything is
  captured. It lands each audio take as the app does: its file and its
  record, with its pin and where it started, in `audio/<take>/`, then a
  comp that places the whole file, then a part raised above every other
  part on the track, so the newest take plays on top where it sounds.
  The record also keeps the take's `musical_position`, `monitoring`, and
  `console_preset`, as the package writer keeps them. Audio heard before
  the song's start doesn't play, so its part begins at the song's start.
- **`field record`** arms a track with an `instrument` for MIDI and
  lands each take into its record entry, a part holding the entry. A
  track with none records into one named for the track, which the first
  take writes as the package writer writes a `record:` entry: a part
  with no `comp`, placed where the entry places itself. The take's notes
  go in the entry's folder, `audio/<entry>/<take>.notes.yaml`, with a
  row in its `takes.yaml` that chooses it, and its record is the app's
  take of `kind: midi` in `audio/<take>/audio.yaml`, naming the notes
  file and pinning it with `sha256` and `bytes` (song-packages.md
  §9.16).

- **`field generate`** writes a generation's takes in
  `audio/<name>/`. A new request makes a track
  with a lane at the end of the output's, whose one part holds the
  `generative:` entry, at the song's start.
- **`field choose`** picks a generation's take in its
  `variants.yaml`, and a MIDI record entry's take in its `takes.yaml`.
  For an audio track, `<song>/<track>` names the track, or a record
  entry on it with no takes of its own, and the take must be one
  recorded on it. A comp on the track that holds the take and picks
  among its takes, as the package writer writes a record entry's, has
  each pick moved onto the take, keeping the comp and its other takes. A
  take `field record` landed is a comp of its own with no pick. Either
  way, the parts that place the take are raised above the track's other
  parts where any is above them, such as a take recorded since, so the
  take plays on top.
- **`field plugins pin`**, and the first `field check` after a scan,
  pin a hosted insert in its own file under `tracks/<track>/inserts/`.

- **`field ui`** edits a package's mix in the files the Field app
  keeps it in: a lane's level, pan, and mute in its parent's
  `inputs/<child>.yaml`, and field-cli's own effects in each insert's
  file, keeping each file's other keys and comments. An insert it adds
  goes at the end of the chain, ahead of the lane's fader and pan, and
  one it removes takes its file with it. A write that would add an error
  is put back. It doesn't yet edit an EQ, a level insert, or a plugin in
  a package, and it says so.
- **`field ui`** moves, splits, and trims a package's clips in the file
  each comes from (song-packages.md §9.14):
  - A lane's window, its `at`, `duration`, `source_offset`, and fades,
    in its lane file, spelled as the file spells it. A split's second
    half is a lane file of its own, `<child>.2.yaml`, that says
    `track: <child>` and keeps the first's level, pan, and place.
  - An audio part's `at`, `duration`, and `source_offset` in flicks, and
    its fades in samples. A part with `anchor: bar` lands on the nearest
    tick, and its `bar` is set from where it lands, with its `at` kept in
    step. A split's second half is a part of its own, with a new id,
    placing the same comp and raised where the first is. The part's
    `over` ranges, where it is chosen over the parts raised above it,
    follow the window it plays, its `slip` included: a move moves them,
    a split gives each half the ones inside it, and a trim keeps the
    ones inside what's left.
  - A generated part's `entry:`, edited as its window says, and the
    `at`, `duration`, and `bar` the Field app places its render with. A
    split's second half is a part of its own whose entry has an `id` of
    its own, so its render has a name of its own.

  It refuses, naming why, a clip that isn't exactly one file: an audio
  part that loops, one that another part covers or whose comp switches
  takes under it, any part in a song whose time has several records, and
  a lane the output plays a stray track in, which has no lane file. It
  also refuses splitting or front-trimming a looped clip or a track at
  another rate, and any edit to a part, audio
  or generated, on a track at another rate than the session's. It doesn't split a
  `generative:` or `record:` entry, whose takes go by its name.

`field fmt` and `field check` hold the files field-cli keeps in a
package to its canonical form: its parts in `notes/`, and each
`takes.yaml` and `variants.yaml` under `audio/`. They leave the app's
own files alone.

## Tracks

The track is the structural primitive: structure, local time, and the
mixer are one tree of tracks, and the song itself is the track named
`master`. The track, its entry kinds, placement, nesting, levels, local
time and rate, and sends are described in [tracks.md](tracks.md).

## Timeline and tempo

The tempo map is the single source of truth for the mapping between
sample time and musical time (`bar.beat.tick`). Everything that stores
both — take manifests store `started_at_samples` *and*
`musical_position` — must define which is authoritative and when the
other is derived, so the two can never disagree. The semantics of
editing the tempo map under existing content (do entries hold musical
position or sample position?) is a per-track, explicitly stored
property, not an ambient behavior.

Time fields in project YAML take two spellings
([projects/musical-time/readme.md](projects/musical-time/readme.md)): a scalar
is ticks (samples on absolute-anchored entries), and an array is
musical, resolved through the song's meter map.

- Positions are ordinal and 1-indexed: `at: [9, 2]` is bar 9, beat 2.
- Spans are cardinal counts where zero is legal: `duration: [4]` is four
  bars, `every: [0, 2]` is two beats, advanced from the field's anchor
  so meter changes mean what a musician means. `loop.every` resolves
  once, at the entry's position, and repeats as that fixed interval
  thereafter.

Arrays are resolved to ticks at load: either spelling produces the same
build, and `field fmt` preserves whichever notation the author wrote,
keeping arrays single-line. A part's times are the exception: they
count from wherever an entry places the part, so they resolve for each
placement (see "Parts").

The arrangement is derived, not authored (nested-tracks.md §11): a
song's structure *is* its output track's placements, and
`field arrangement <song>` prints them as a timeline (see
[tracks.md](tracks.md) "The output track"). There is no
`arrangement.yaml`.

## Identity: names, not UUIDs

Nothing in a Field project carries an opaque ID. Identity comes in three
tiers, by how a thing gets it:

- **Humans name it → the slug is the ID.** Tracks (`lead-vocal`), songs
  (directory name), assets. Filenames are keys, and a song's names are
  one namespace — `audio: pad` must mean exactly one thing
  (project-layout.md §4.3), enforced by `field check`. Renaming is a
  repo-wide, tool-assisted refactor, exactly as renaming a function is
  in code.
- **Content is the identity → SHA-256.** Assets and cached outputs.
- **Machines mint it → a number or a timestamp.** Generated takes are
  numbered within their request (`audio/<name>/2.wav`); recorded takes
  get timestamps (`take-20260804-202355`, sortable, merge-safe). Entry
  `id:`s — which automation will reference stably — are author-written
  slugs; the slug-plus-short-random convention (`chorus-vox-x7f3q`)
  keeps one unique without pretending to mean something.

The industry-standard alternative (opaque ID + display name, as in
DAWproject and every DAW format) was deliberately rejected: it makes
every diff a join table, which attacks Field's central thesis, while its
supposed advantages mostly don't survive scrutiny. `field check`
validates referential integrity (in CI, and after merges — cross-branch
dangling references merge cleanly under *any* ID scheme). The full
argument is preserved in
[projects/project-core/readme.md](projects/project-core/readme.md) §6 — read
it before reopening this.

## Takes

A take is one performance of something. Takes are numbered,
auditionable, never destroyed; each thing that has takes plays exactly
one — the active take — and switching is a one-line edit to its record.

Takes cover more than recording: **a render of a nondeterministic node
is a take.** A hardware-synth bounce, a free-running-LFO chorus render —
multiple valid performances of the same recipe. They reuse the same
machinery: list, audition, select active, pin. See
[build-graph.md](build-graph.md) for the determinism policy.

Two kinds exist: generated takes, numbered WAVs with their record beside
them under `audio/<name>/` (see "Deliberate generation"), and recorded
takes, timestamp-named WAVs with theirs (see "Recorded takes"). Both
keep the record beside the bytes under `audio/`, because the decision to
commit the audio must be the decision to commit its record
([projects/bloom-in-tree/readme.md](projects/bloom-in-tree/readme.md) §7). A
separate manifest directory whose gitignore rule could quietly disagree
with the audio's — the earlier `takes/<track>/` design — is exactly what
that fold retired for variants. Comping (one active take assembled from
several) is part of the recording work still to come.

## Assets

Audio files are never edited in place; all placement and editing is
metadata. All audio/MIDI assets are content-addressed: each scope's
ledger — a song's, the `audio.yaml` in each folder of its package's
`audio/`, or `shared/assets.yaml` — binds a readable asset name to its
file path, SHA-256, and size, plus, for WAVs, the header's facts
(`sample_rate`, `bit_depth`, `channels`, `frames`), recorded at import
and verified by `check` against the file it already hashes
(multi-rate.md decision 5).

`field import <file>` is what writes a song's pin. Importing a rate
the song does not run at asks first, because a mismatch is a
conversion cost someone should pay knowingly.

Entries and takes reference assets **by name**, so human-edited files
stay readable while the hash carries the content identity. The SHA-256
equals the Git LFS OID for the same file, so the manifest, the LFS
pointer, and the build cache share one identifier. Where the bytes live
is a pluggable detail: **Git LFS is backend #1**, and a remote store
(S3-backed) is a manifest-preserving migration later, when LFS
storage/bandwidth costs hurt.

field hashes files as they sit on disk, not as Git stores them: a
`.scd` program's content hash is an input to its render, and `check`
compares each manifest byte for byte with its canonical form. A
checkout that rewrites line endings changes those answers while
`git status` stays clean, and Git for Windows does that by default
(`core.autocrlf=true`). So the `.gitattributes` that `field init`
writes opens with `* text=auto eol=lf`, which checks text out with LF
on every platform. The LFS rules for audio and `*.state binary` for
plugin state blobs follow it and override it, because Git applies the
last matching rule. `init` keeps a `.gitattributes` that already
exists, so in a project created before `init` wrote the LF rule, add
`* text=auto eol=lf` by hand above the LFS lines.

Generated variants are committed with their request and provenance,
never silently regenerated — and pinned by their own takes file's
per-variant hashes rather than the ledger (project-layout.md §4.8), so
every committed file is still pinned exactly once.

## Deliberate generation

A deliberate generation is a request and a record, in two places.

### The request

The request is a `generative:` entry, held under `entry:` in a part of
its track, carrying `prompt:` (music) or `text:` (voice) plus duration
and conditioning. It is shared, committed, and never modified by
generation: `field generate` and `field choose` leave the part's entry
untouched, byte for byte.

```yaml
# songs/creek.field/tracks/still-water-keys/parts/still-water-keys.yaml (abridged)
anchor: bar
bar: [1]
at: 0
entry:
  generative:
    prompt: dreamy electric piano chords, sparse and warm, minor key, ambient, gentle
    bpm: 96
    duration_seconds: 10
    bars: 4
```

A request with no takes is legal, and is how a project ships when its
audio is not committed: there is no `variants.yaml` at all, and
`field check` passes — the project is coherent, the audio is simply
absent. `field build` or `field play` is what refuses, naming the
request and the `field generate` that fills it.

### The record

The record is `audio/<name>/variants.yaml`, where `<name>` is the gen
node's name. One entry per take, each carrying the model name and
version that produced it, its seed, its output hash, and when it ran:

```yaml
# songs/creek.field/audio/still-water-keys/variants.yaml
gen: still-water-keys
chosen: 1
variants:
  - file: audio/still-water-keys/1.wav
    model: acestep-v15-turbo
    seed: 90210
    sha256: 128bab7fbe7692f53a9e2f0358c3d0c3d401ddc61a60e3bf4f8a547ba3b66a91
    generated_at: 2026-08-05T23:45:04.746Z
  - file: audio/still-water-keys/2.wav
    ...
```

Provenance sits on the take because that is what it describes: a request
accumulates takes from runs months and model versions apart, and a seed
is provenance, not reproducibility, since inference does not reproduce
across GPU and framework versions.

## Recorded takes

A recorded take is the generative pattern with a person where the model
was ([projects/recording/readme.md](projects/recording/readme.md) §1).

An audio track of a song package records as the Field app's tracks do,
with nothing to ask for the performance: each take is the app's take,
its WAV and its record in `audio/<take>/`, a comp that places the file,
and a part raised over the track's other parts, so the newest take
plays on top (see [Song packages](#song-packages)). `field choose`
raises an earlier take's part again.

A track with an instrument records MIDI into a `record:` entry, and the
takes beside the audio say which performances exist and which one
plays. The rest of this section describes that entry.

### The entry

The entry carries no device or input — bare `record:` — because the
device and input you record through are facts about your machine, not
the song (recording.md §4). A package holds it under `entry:` in a part
of its track, which `field record` writes before the track's first
take. It places like every other entry: `at`, `duration`, `gain_db`,
and the rest apply to the window the takes fill. It never loops.

```yaml
# songs/creek.field/tracks/keys/parts/keys.yaml (abridged)
at: 0
entry:
  record:
```

An entry with no takes yet builds as silence, and `field check` says so
as a warning rather than an error, so you can place the track and loop
the mix before the first take exists. `field record creek/track:keys`
is what fills it.

### The record

The record is `audio/<name>/takes.yaml`, where `<name>` is the record
node's name — the track's, or `<track>-<id>` when the entry carries an
`id`. One row per take. Each take pins in its own record,
`audio/<take>/audio.yaml`, as an import pins, so the row carries the
record and never a hash:

```yaml
# songs/creek.field/audio/keys/takes.yaml
record: keys
chosen: take-20261010-143012
takes:
  - asset: take-20261010-143012
    started_at_samples: 806400
    started_at_ticks: 0
    musical_position: [17]
    latency: 512
    sources:
      - Field Keys
    recorded_at: 2026-10-10T14:30:12.000-04:00
```

`field record` writes the row when a take lands, choosing it, and
`field choose creek/keys --take <name>` moves `chosen` the way
`--variant` moves a gen node's.

Request and record are separate files because they answer to different
owners: the request is shared, while the takes and the pick are what
your machine did. The takes sit *inside* the audio directory so one
decision governs both — ignore the audio and its pins go too, commit the
audio and the provenance comes with it (bloom-in-tree.md §7). The split
is on disk only; the loader merges them.

### MIDI takes

A record entry on a track that has an instrument records what you play
on `field keys` or a controller, and you hear it through that
instrument ([projects/keyboard-instrument/readme.md](projects/keyboard-instrument/readme.md)
§12, [projects/sequencer/readme.md](projects/sequencer/readme.md) §2.4).
The instrument is the track's `instrument:` ([tracks.md](tracks.md)
"A track"), in its `track.yaml`. Its program must answer
`FIELD_MODE=voice`.

```yaml
# songs/creek.field/tracks/keys/track.yaml
name: keys
instrument: pad
```

A MIDI take is a notes file, `audio/<name>/<take>.notes.yaml`, pinned
in its record like any take, in the format a part has (see "Parts"
below): one flow row per note, controller change, and pitch bend, in
scalar ticks from the take's start.

```yaml
# songs/creek.field/audio/keys/take-20261010-143012.notes.yaml
length: 3840
notes:
  - {at: 0, length: 960, note: 60, velocity: 100}
  - {at: 480, length: 3360, note: 64, velocity: 90}
controls:
  - {at: 240, cc: 64, value: 127}
bends: []
```

`field record` turns each captured time into ticks through the track's
tempo map, after it takes off the output latency: you play in time with
what you hear, which runs behind the playhead by that much. A note you
press that early in the take's first moments starts with the take. The
row's `started_at_ticks` is where the take starts, in ticks after the
record entry's `at`, and the take plays from there. So moving the
entry's `at` moves the take by the same musical distance, and the take
follows a tempo edit as a part does.
`started_at_samples`, `latency`, and `musical_position`, where the take
started on its track in the track's own time, stay in the row as the
record of where the take was captured.

A take starts where your knobs were: its first `controls` rows, at
`at: 0`, are each controller's value when the take started, which the
daemon chased from `field keys` and from every control change after the
arm ([audio-engine.md](audio-engine.md) "MIDI capture"). The render
applies them before a note at 0. A note still held when the take
stopped lasts to its end, and `channel` appears only when it is not 1.
Its row carries `sources`, the MIDI inputs the take listened to.

A notes file that carries `sample_rate:` is a take recorded before takes
landed in ticks. Its times are samples at that rate, and it plays as it
was recorded: at the entry's window start plus `started_at_samples`
less `latency`, wherever the tempo moves.

The build renders the chosen take through the track's instrument as a
`gen:` node named like the record node, and the entry places that
render. A take of the other kind than its track records is an error in
`field check`, as is an instrument whose program is missing or outside
the project: it resolves by the rule a `supercollider:` entry's
`source:` does. `check` also refuses `instrument:` under `record:`, and
says to move it to the track. The notes file has one writer, `field
record`. Editing it by hand changes its hash, and the build then
refuses it, as it refuses any pinned file whose bytes changed. To edit
a take, copy it into a part.

### Generating and choosing

`field generate <song>/<name>` fills the request that gen node name
means, writing numbered variant WAVs and `variants.yaml` under
`audio/<name>/`. With content flags and a brand-new name, it scaffolds a
leaf track whose one part holds the entry — the shape every request
lives in.
Running it against a request that already has takes is refused, not
merged: nothing ever regenerates mechanically.

One verb covers both generators: `--prompt` is music, through
`field-aced`, and `--text` is a voice line, through `field-voiced`. Each
kind takes its own flags — a voice line has no `--bars`, because its
length follows from the text — and `--seed` is optional: an omitted seed
is drawn at random and named in the output, and each take records the
seed it ran with either way. A voice line may name the committed
recording that defines its voice with `voice_ref`, recorded as a name
*and* the hash of the bytes read, or omit it for the model's own voice;
the run verifies the hash rather than writing it back.

Generating records `chosen: 1`, so the request resolves as soon as it
has takes. `field choose <song>/<name> --variant <n>` moves `chosen:`,
and from then on the node's label resolves to that variant — every
placement follows a re-choose as a one-line diff. Each variant auditions
as `//songs/<song>/gen:<name>-<n>` via `field play`, and `field explain`
on the gen node answers which take is chosen:
`chosen: variant 2 of 2 (audio/<name>/2.wav)`.

Every file involved is schema-validated: `field check` verifies variant
hashes, and `field fmt` covers them.

## Parts

A part is a notes file you write: `songs/<song>.field/notes/<name>.yaml`, by
hand, with an agent, by copying a take, or from a SuperCollider pattern
with `field sc notes`. A `- notes: <name>` entry places it on a track,
which plays it through the track's instrument
([projects/sequencer/readme.md](projects/sequencer/readme.md) §2.2).

```yaml
# songs/creek.field/notes/riff.yaml
length: [2]
notes:
  - {at: [1], length: [0, 1], note: C3, velocity: 110}
  - {at: [1, 2], length: [0, 1], note: G3}
  - {at: [1, 3], length: 480, note: 60}
  - {at: [2], length: [1], note: C2, velocity: 90, channel: 2}
controls:
  - {at: [1], cc: 74, value: 64}
bends: []
```

| Field | Meaning |
| --- | --- |
| `length` | The part's span from its start. Optional: omitted, the part ends where its last note ends. A looping entry that omits `every` repeats at `length`. The render stops 4 seconds after `length`, so a note that starts later never sounds, and `field check` does not refuse it. |
| `notes` | Each note: `at`, a position in the part; `length`, a span, which may be 0; `note`, a MIDI number from 0 to 127 or a name in scientific pitch, where `C4` is 60, with `#` or `b`; `velocity`, 1 to 127, 100 when omitted; and `channel`, 1 to 16, 1 when omitted. |
| `controls` | Each controller change: `at`, `cc`, `value`, and `channel`. |
| `bends` | Each pitch bend: `at`, `value` from 0 to 16383 with 8192 at rest, and `channel`. |

Time fields take musical time's two spellings: a scalar is ticks, 960 to
the quarter note, and an array is musical. A position counts from the
part's start, so `at: [1]` is where the part is placed and `at: [2, 3]`
is beat 3 of its second bar. Positions and spans advance through the
placing track's meter map from the entry's `at`, as a musical
`duration` does, so a part placed across a meter change keeps its bars
whole. A beat or tick that the bar it lands in does not have is an
error that `field check` reports against the entry that places the
part.

`field check` validates every part against the notes schema, a note
name included, and every `notes:` entry against its track: the part
exists, and the track has an instrument. `field fmt` writes one row per
note and keeps the spelling each row has, a name or a number, ticks or
musical time, so two versions of a part diff line by line.

The build renders each placement through the track's instrument as a
`voice-render` node, `gen:<track>` or `gen:<track>-<id>`, and the track
places the render in the entry's window like any generator's
([build-graph.md](build-graph.md) "`voice-render`"). The render is keyed
on the part's events as they resolve from where the entry places them,
counted from that point, so a second placement that resolves alike is a
cache hit, and a tempo edit renders the part again. Each repetition of
a looping entry resolves from where the repetition starts, as the part
placed there by hand would. Repetitions that resolve alike play one
render, so a loop in a steady song is one render, and the repetitions
after a tempo change play `gen:<track>-<n>` or `gen:<track>-<id>-<n>`,
named for the first repetition `<n>` that plays it.

To edit a take, copy it into a part and place the part where the take
plays, `started_at_ticks` after the record entry's `at`. While the
entry has not moved since you recorded the take, that is the take's
`musical_position`. Then mute the record entry:

```console
$ cp songs/creek.field/audio/keys/take-20261015-143012.notes.yaml songs/creek.field/notes/keys-verse.yaml
```

```yaml
# the track keys, as field-cli reads it
name: keys
instrument: pad
inputs:
  - record:
    mute: true
  - id: verse
    notes: keys-verse
    at: [10, 2]
```

In the package, the record entry's part says `muted: true`, and the
`notes:` entry is a part of its own beside it, `parts/keys-verse.yaml`,
holding the entry under `entry:`.

The part resolves to the take's events, so its render has the take's
action key and comes from the cache. The take stays pinned and
choosable.
