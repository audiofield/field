---
status: completed
priority: now
---

# Song packages

**Status:** Every song is a package (§9), and the old layout is gone
(§9.4 step 5, §9.12). field-cli reads a song only from
`songs/<name>.field/`, and reports any other directory under `songs/` as
a song it no longer reads. `field song create` makes a package, bloom
has moved, and every command that writes a song writes its package in
place: `field track create`, `field import`, `field insert`,
`field record`, `field generate`, `field choose`, `field plugins pin`,
`field fmt`, and `field ui`. `field song convert` is gone, and the tests
describe their songs in compact YAML that a test helper writes as
packages through the package writer. The reader reads songs of several
segments through the full time order (§9.10), sends as cables (§9.9),
generated parts with their renders (§9.7), loops that crossfade (§9.11),
field-cli's own keys (§9.13), segments at another speed (§9.15), and
what a package holds in place of the old layout (§9.16, §9.17). Every
session on the author's devices, ten at versions 16 and 17, passes
`field check` and builds, and three tracks match the app's frame counts
exactly (§8). §6's step 5, the inserts the app plays that field-cli
doesn't yet, is what's left.

**Goal:** a session the Field app on iPhone or iPad saves opens in Field
as it is: `field check` passes, and `field build` and `field play` play
each track as the app plays it. A song Field makes opens in the app the
same way, because Field can write a song in the app's package layout.

## 1 Problem

The Field app saves each song as a session package, `songs/<slug>.field/`,
in a layout of its own: a folder for each track, a file for each insert,
lane, part, comp, piece of audio, marker, and segment of time. The app
chose that layout so that two devices editing one song offline write
different files, which iCloud can sync without losing either edit. The
app stamps the package with a format version, 16 today, or 17 once a
channel holds more than one EQ.

Field reads only its own layout, one YAML file for each track in
`tracks/` with a version 3 meaning in the app's terms. So the two
programs can't share songs either way:

- **The app's sessions don't open in Field.** `field check` finds no
  track files, because each track is a folder, and finds no time,
  because tempo and meter live in `time/` rather than in `song.yaml`.
- **Field's songs open in the app only in part.** The app still reads
  Field's layout, and converts it on its next save, but it reads only
  tracks named `main`, `track-N`, and `group-N`, only the first `audio:`
  entry of a track, played whole from the start, and no `record:` takes,
  `notes:` parts, generated audio, or `mute`. A song with a track named
  `lead-vocal` shows that track as missing.

## 2 Solution

Field learns the package layout as a second way a song can be stored,
beside its own. A song's directory says which one it uses: a `song.yaml`
whose `version` is 5 or more is a package, and a `song.yaml` without one
is Field's own layout. Field then does three things with a package:

1. **It reads it.** A reader turns the package's files into the same
   song Field loads from its own files: tracks with inserts and inputs,
   placed audio, tempo and meter, and levels. Everything downstream, from
   `field check` to the build graph and the engine, works on that song
   without knowing which layout it came from. Diagnostics name the
   package's own files.
2. **It refuses to write it, until it can.** A command that writes a song,
   such as `field insert` or `field record`, refuses a package with a
   message saying so, so Field never writes its own layout into a
   package, which the app would ignore.
3. **It writes it.** `field song package <song>` writes one of Field's
   songs as a session package the app opens, and the commands that edit
   a song learn to edit a package in place, one at a time.

### 2.1 Where the package's files go

| Package | Field's song |
| --- | --- |
| `song.yaml`: `name`, `title`, `rate`, `version` | `song.yaml`'s `name`, `title`, and `rate`. The identity keys (`id`, `created_at`, `position`, `has_custom_name`, `forked_from`) are the app's and play no part |
| `time/<id>.yaml`: sources, additions, and removals | The song's `time:`: each stretch the additions make becomes a tempo and meter event at its start (§2.3) |
| `tracks/master/` | The output track, `master` |
| `tracks/<id>/track.yaml` | A track named by its id. `type: group`, or any `inputs/` file, makes it a group. `title`, `color`, and `lanes` are the app's display and play no part |
| `tracks/<parent>/inputs/<child>.yaml` | A `track: <child>` input on the parent, in `position` order, with `gain_db`, `pan`, `pan_law`, and `mute` |
| `tracks/<id>/input.yaml` | Nothing: it is the app's recording gain, which plays no part in a mix |
| `tracks/<id>/inserts/<id>.yaml` | An insert, in `position` order (§2.4) |
| `tracks/<id>/parts/`, `comps/`, `audio/<id>/audio.yaml` | `audio:` inputs on the track, each placing a window of one file in samples, with the audio's pins as the song's ledger (§2.5) |
| `part-deletions/` | Which copy of a part plays where two devices moved one part (§2.5) |
| `markers/<id>.yaml` | The song's markers. A `loop` or `skip` is the app's and plays no part |
| `app.yaml`, `.history/`, `renders/` | Nothing. A render the package carries is a cache Field can make again |

A track's id is already a slug, such as `track-20261121-191403-5c595342`
or `group-1`, so labels name it as they name any track:
`field play creek/track:group-1`.

### 2.2 Reading is lenient where the app is

The app reads every file leniently: a key it doesn't know is ignored, and
a value it can't use reads as absent. Field reads a package the same way,
so a session the app opens is a session Field opens. Where the app opens
a song read-only, for example a version newer than 17, Field reads what
it can and refuses to write it. Where the app plays a value Field can't
play yet, Field warns and names the file, and the song still builds
without it (§2.4).

### 2.3 Time

A package keeps time as segments over sources, so an edit that doubles
four bars or cuts a chorus writes one small file rather than moving every
part after it. The song is the order the additions and removals give,
laid out as stretches, each at one tempo, meter, and speed. A position on
a source is in flicks, 705,600,000 to a second, and a sample at any rate
Field allows is a whole number of flicks.

The first layer reads a song whose time is plain additions in a row with
no replacements or removals, which every session the app writes today
is: each stretch's tempo and meter become events in the song's `time:`.
A later layer ports the full order, with replacements, removals, and
splices, so a part on a source plays wherever its segment plays.

### 2.4 Inserts

| `effect` | What Field plays |
| --- | --- |
| `eq` | Field's `eq`, from the selected bank's enabled bands, with loudness compensation on, as each of the app's EQs does. An EQ whose power is off plays nothing. Several EQs play in order |
| `fader`, `pan` with `control: lane` | The lane's level and pan, which the input already carries |
| `gain`, `fader` | A gain stage |
| `mastering` | The master section: its EQ, then the output fader, then the limiter at `ceiling_db`. The band dynamics and the bus compressor play through the Fyra Mastering Audio Unit once Field hosts it, and until then `field check` warns that they don't play |
| `filter`, `compressor`, `delay`, `reverb`, `pan` with width, `send` | Nothing yet, with a warning naming the file |

The app's own effects are plugins Field reaches through its Audio Unit
hosting rather than code Field copies, so the mastering section and any
other effect the app ships as an Audio Unit play through that unit.
Effects the app has no Audio Unit for wait for one, or for a built-in
Field effect that plays the same.

### 2.5 Audio

A track plays its parts. A part places a comp on a source, a comp places
audio and other parts in its own time, and where parts or a comp's
inputs overlap, one of them plays: the part raised most recently, and in
a comp the input listed last, unless a pick names another. The reader
resolves that, so each track becomes a row of windows that don't
overlap, each an `audio:` input on the track in samples at the track's
rate, with a short fade where one take meets another.

The first layer reads parts and comps with windows, slips, gains, mutes,
picks, nested parts, and loops. A part that plays at another speed or
backwards warns and plays nothing until a later layer.

### 2.6 Writing

Writing comes in layers after reading. The first is
`field song package <song>`, which converts one of Field's songs into a
session package: each track a folder, each placed file an import, a comp,
and a part, each insert a file, each input a lane. Material the package
has no key for, such as a `generative:` request or a `notes:` part,
converts to the audio it renders, so the app plays what Field plays.
Then the commands that edit a song learn the package, starting with
`field record`, whose takes the app shows in its take view.

## 3 Why this design

### 3.1 A second layout, not a replacement (SUPERSEDED by §9)

Justin decided on 2026-11-29, after this section was written, that every
song moves to the package layout, because Field is in alpha with no
songs to keep and one layout is the one both programs edit. §9 records
the decision and what it changes. What follows is the reasoning it
replaced.

Field reads and writes both layouts, and a song stays in the layout it
has. The package is the layout the app syncs through iCloud, and Field's
own layout is the one a Git project reads and merges best. Rejected:

- **Moving every song to the package layout now.** The package has no
  key yet for most of what makes a Field song, such as generative
  requests, written parts, sends as cables, and musical time on
  placements. Converting now would lose them.
- **A one-way import into Field's layout.** It would leave the app unable
  to open a song after Field touched it, and break the round trip the
  work exists for.

### 3.2 The reader produces Field's own song

Translating the package into the song Field already loads keeps the
build graph, the engine, and every command that reads a song unchanged.
A rendered track's cache key comes from what it plays, so a package and
a song in Field's layout that place the same audio render the same
bytes. Rejected: teaching the build graph a second song shape, which
would double every rule that reads one.

### 3.3 Resolving what plays, in the reader

The app plays one file for each track, composed from its parts. Field
places windows of audio and sums them. Resolving which part and take
plays at each sample in the reader, rather than in the engine, keeps the
engine's one way of placing audio, and makes `field arrangement` show
what plays. The cost is that Field's fades at a seam are linear where the
app's are equal power, a difference of a few milliseconds at each seam.

### 3.4 Both programs balance along Field's cosine (DECIDED, 2026-11-29, Justin)

The app's balance lowered the far side linearly, to half at a pan of
0.5, and Field's lowers it along a cosine, to about 0.71 at the same
pan, so a panned track sounded different in each. Both use the cosine:
it moves the image gently across the small pans most tracks sit at, and
Field's renders, tests, and examples rely on it. The app has since
moved to the cosine too. Rejected: Field taking the
app's linear law, which would re-render every panned stem for a law
chosen only because the mixer the app uses plays it natively.

### 3.5 The output is `master` (DECIDED, 2026-11-29, Justin)

The song's output is the track `master`, as the app names it and as
music does, and `main` is reserved so no track takes the old name.
Field is in alpha with no songs to keep, so nothing reads `main` as
`master`. Rejected: keeping `main` until Field writes packages, so the
app's reader of Field's own layout, which reads `tracks/main.yaml`,
would keep finding the output. Field's own layout reaches the app
through `field song package` instead (§2.6), and the app's reader of
that layout can learn `tracks/master.yaml`.

## 4 Acceptance criteria

- A session the app saved at version 16, with several tracks, a group,
  levels, pans, and a master section, passes `field check` and builds
  with `field build <song>`, every track rendering the audio its parts
  place, at the place the app plays it.
- A session at version 17 with two EQs on one track, one of them with
  `control: own` and one with `mode: fyra`, and an EQ on the master,
  passes `field check` and plays each EQ in its place in the chain. A
  track with two EQs that both lack `control: own` fails `field check`.
- A session at version 15 or older whose output is `tracks/main/` reads
  as the same song.
- `field insert`, `field record`, `field import`, `field choose`,
  `field fmt`, and `field ui` edits refuse a package, naming it.
- `field song package <song>` writes a song the app opens with every
  track, level, pan, EQ, and placed file it had, and that Field reads
  back as the same song.

*Updated 2026-11-30:* §9 overturned the last two criteria, which belonged
to the first layer, where only the app's layout was a package. Every song
is a package now. So instead of refusing a package, `field insert`,
`field record`, `field import`, `field choose`, `field fmt`, and the edits
`field ui` makes each write one in place. And instead of `field song
package`, `field song create` writes a package, and the writer that wrote
bloom's two songs reads back as the same song (§9.4, §10).

## 5 Cost

The reader is the bulk of the work: the time order and the part and comp
resolution are each a few hundred lines with their own tests. Nothing in
the engine changes for the first layer except a gain stage.

## 6 Rollout

1. The reader for songs of one tempo and meter: tracks, inputs, inserts,
   parts, comps, audio, markers, and the write refusal.
2. The full time order: replacements, removals, splices, and segments at
   other tempos.
3. `field song package`.
4. `field record` into a package.
5. Inserts the app plays that Field doesn't yet: the mastering section's
   dynamics through the Fyra Mastering Audio Unit, then the channel
   effects.

*Updated 2026-11-30:* §9.4 replaced steps 3 and 4, and both are built.
Step 5, the inserts the app plays that field-cli doesn't, moved with the
other features field-cli reads but doesn't play yet to
[app-playback-parity](../app-playback-parity/readme.md).

## 7 Open questions

- **Channel effects with no Audio Unit.** The app's filter, compressor,
  delay, and reverb aren't Audio Units. Field can wait for units, or
  build effects of its own that play the same.

*Updated 2026-11-30:* this question moved to
[app-playback-parity](../app-playback-parity/readme.md) §5, unanswered.

## 8 Layer 1, as built

- **Tested against real sessions.** Ten sessions the app saved, copied
  from iCloud into a scratch project, pass `field check` with warnings
  only for the effects §2.4 lists. A track playing one take from its
  handle renders the take sample for sample until its fade. A comp with a
  pick between two takes renders 352,800 frames, and a slipped part stays
  silent for its slip, both as the app's own reading of the files gives.
- **A track is named by its folder.** Field's own layout requires a
  track's `name:` to match its file, and a package names a track by its
  folder, so that check reads the folder's name for a package.
- **Writes are refused at the file.** Each command that writes a song
  file asks whether the file lies in a package first, so each refuses
  before it changes anything.

## 9 Every song is a package

Justin decided on 2026-11-29 that Field saves every song in the package
layout, not only the app's, and that the format gains keys for what only
Field has today. This replaces §3.1, which kept Field's own layout for
Field's own songs, and §2.6's `field song package`, which a single
layout no longer needs. Field is in alpha with no songs to keep, so
nothing converts the old layout: the bloom example moves by hand, and
the loader for one file per track goes once every command writes the
package.

### 9.1 What the switch means

A song is `songs/<slug>.field/`, at version 16, or 17 where §2.4's EQ
features need it. `field song create` makes one, and every command that
edits a song writes the package's files in place: `field track create`,
`field insert`, `field import`, `field record`, `field choose`,
`field generate`, `field fmt`, and the edits `field ui` makes. Field
writes as §2.2 reads: it keeps keys and files it doesn't know, writes a
file only when its parsed YAML changes, writes each file before any file
that names it, and leaves `app.yaml`'s keys but `version` alone. The
app's writing rules for iCloud, write-once ids and stamps, are the
app's; Field edits in place, since Git covers what they cover.

### 9.2 Where Field's own material goes

The app reads leniently: it ignores a key it doesn't know, skips a part
with no `comp`, leaves alone a file in a folder it doesn't read, and
treats a lane whose child doesn't exist as waiting. Field's own material
goes where those rules let the app open the song and play the rest:

| Field material | In the package | What the app does with it |
| --- | --- | --- |
| A track's `rate`, local `time:`, `instrument` | Keys in `track.yaml` | Reads `rate`, ignores the rest |
| A placed track's window, fades, and loop | `at`, `duration`, `source_offset`, `slip`, `fade_in`, `fade_out`, `loop`, `anchor` in its lane file | Plays the child whole, at 0 |
| A track placed twice in one parent | A second lane file, `<child>.2.yaml`, saying `track: <child>` | Treats it as a lane that waits, and keeps it |
| An `audio:` placement | An import, a comp, and a part, with `fade_in` and `fade_out` on the part | Plays it, without the fades |
| A `record:` entry's takes | Takes in `audio/`, one comp holding them, picks for the chosen take | Shows them in the take view and plays the pick |
| A MIDI take, a `notes:` part, a `generative:` or `supercollider:` entry | A part with no `comp` holding the entry under `entry:` and its render's key under `render:` (§9.7); notes in `notes/`, variants in `audio/<name>/variants.yaml` | Skips the part until it plays renders by their keys |
| An `audio: //shared/asset:<name>` placement | A part with no `comp` holding the entry under `entry:` and its file's hash under `render:` (§9.17); the file in `renders/` | Skips the part until it plays renders by their keys |
| A cable | A `send` insert on the sender, at the end of the chain it taps, and a receive on the receiver for each lane that plays the sender (§9.9) | Plays it at the same level and tap |
| The song's `length` and `loop` | Keys in `song.yaml` | Ignores them |
| A tempo or meter change | One plain addition per stretch, in id order | Plays each stretch at its tempo; a ramp plays as its first tempo |
| `normalize: false` on an EQ | The key on the EQ's file | Plays the EQ compensated |
| An insert kind the app lacks: `limit`, `plate`, `hall`, a hosted plugin | Its own insert file | Opens the song read-only (§9.3) |

### 9.3 Open questions

These need a decision before the layer that writes each one:

- **Placements in bars.** Decided in §9.8.
- **Effects the app doesn't know.** Decided in §9.5.
- **Field's reverb and the app's.** Decided in §9.6.
- **What the app plays for generated and written material.** Decided
  in §9.7.

### 9.4 Rollout, replacing §6's steps 3 and 4

1. **The writer.** The song Field loads, written as package files: the
   inverse of the reader, tested by reading back what it writes.
2. **`field song create` and `field track create`** write packages, and
   bloom moves. Built: `field song create` writes a package holding what
   a conversion of an empty song writes, and bloom's two songs converted
   with every comment carried to the file it describes; each of their
   tracks that builds without a generator renders the same bytes as
   before.
3. **Every other command** that writes a song writes the package, one or
   two to a layer, starting with `field import`, `field insert`, and
   `field record`.
4. **Field's own material** of §9.2, a kind to a layer, once §9.3 is
   settled for it.
5. **The old layout's loader goes**, with `field song convert` and every
   command's path for the old layout (§9.12). The tests write their songs
   as packages first, a few files to a layer. Built: field-cli loads only
   packages, `field song convert` and `scaffoldSong` are gone, and no
   command keeps a path for the old layout.

### 9.5 The Field app passes through an effect it doesn't play (DECIDED, 2026-11-29, Justin)

A song can hold an insert the Field app has no code for: field-cli's
`limit`, `plate`, `hall`, and `freeverb`, and a hosted AU or VST3
plugin. The Field app plays the chain without such an insert, keeps its
file as it is, and keeps the song editable, as it already does with a
key or a file it doesn't know. The phone then plays the song without
that effect, and field-cli plays it with the effect. The change is the
Field app's, filed in its repository. Rejected: field-cli refusing to
write such an effect into a song, which would take Field's effects away
from every song, and the Field app opening such a song read-only, which
it did before.

The Field app plans to host Audio Units, and its insert record for one
should take field-cli's shape: `plugin`, `au:
<type>/<subtype>/<manufacturer>`, `version`, `latency`, `state`, and
`params`. An AU the phone has then plays there too.

### 9.6 Field's Freeverb is `freeverb` (DECIDED, 2026-11-29, Justin)

field-cli's Freeverb insert is `effect: freeverb`, in every song, and
`effect: reverb` is the Field app's reverb, a different algorithm with
its own parameters, which field-cli doesn't play yet. One name means one
effect in the one format. Rejected: renaming the Field app's reverb
instead, which would rename an effect every phone already writes.

### 9.7 A generated part carries its render key (DECIDED, 2026-11-29, Justin)

The Field app can't run field-cli's generators, write its notes, or
play its MIDI takes, so a part that places one records the key of its
render. The Field app plays the render for that key:

- **With Audiofield Pro,** from the audiofield remote's cache, which
  `field push` already fills with every render a machine holds, so the
  phone plays what field-cli rendered and nothing is committed.
- **Without Pro,** from the package's own `renders/<key>.wav`, which
  field-cli writes when it builds the song and replaces when the key
  changes, removing the render no part names any more. The bounce is a
  carried render the Field app already knows how to play by its key: no
  import, no extra track, and nothing in the take view. Each change to
  a generated track commits a new render through Git LFS.

field-cli writes both when `field build` builds a package song. A
rule's render is keyed by its action key, which the remote names it by.
A chosen generative variant is a committed file with no action, so its
key is its SHA-256, and only `renders/` carries it to the phone. A
build sets the key and the part's place in the part's file as it
stands, so a comment written in the part survives every build. A MIDI
take still can't be written to a package, so its part waits for the
layer that writes one.

Later, the Field app could ask a desktop running field-cli on the same
network to render a key it lacks, so a song plays on the phone with no
remote and no committed render. Rejected: placing a bounce as an import
and a comp beside the part, which shows as a take the user didn't
record and drifts from the part when it changes; and committing renders
only on an explicit `field bounce`, which leaves the phone silent until
someone remembers to run it.

### 9.8 How a clip follows a tempo change (DECIDED, 2026-11-29, Justin)

Justin asked for one way that field-cli and the Field app both handle a
tempo change, in place of §9.3's first question, and approved this one
the same day. Today they differ.
With **STRETCH** off, the Field app's default, a tempo change leaves
the audio where it is in time and moves the bars under it. With
**STRETCH** on, the audio time-stretches with the bars, which the song
holds as a segment that plays its source at another speed. field-cli
places a clip "at bar 9" and moves its start to bar 9 after a change,
playing its audio unstretched, which suits one-shots, hits, and loops.

The proposal keeps the Field app's song-wide choice and adds a choice
for each clip:

- **A part's `anchor`** is `time`, the default and what every part is
  today, or `bar`.
  - A `time` part keeps its moment when the tempo changes with
    **STRETCH** off, and stretches with the music with **STRETCH** on,
    as the Field app's parts do now.
  - A `bar` part keeps its place in the music either way: its start
    lands on its bar, and its audio is never stretched. Under a segment
    that plays at another speed, its start follows the segment, and the
    audio plays at the part's own speed.
- **A `bar` part's position** is `bar: [bar, beat, tick]`, with 960
  ticks to a quarter note. It counts on the part's source, from where
  that source's first segment starts its bars. Song bar numbers move
  when bars are doubled or cut, but a source never moves. The part's
  `at` stays in the file and is kept in step, so a reader that knows
  only `at` plays it where it sounds now. Where the two disagree, `bar`
  decides.
- **A tempo or meter change** rewrites each `bar` part's `at` from its
  `bar` under the new grid, in either program, in the same save as the
  change.
- **Moving a `bar` part** sets its `bar` from where it lands, snapped
  to the grid as the Field app snaps a part today.
- **What the user sees.** The Field app shows a part's anchor in its
  part dialog, beside **STRETCH** and **GAIN**, and a new import's
  anchor follows the file: a one-shot or a loop is `bar`, a recording
  is `time`.
- **field-cli's placements map directly.** A musical entry is
  `anchor: bar`, an `anchor: absolute` entry is `anchor: time`, and
  generated and written parts are always `bar`, because their renders
  follow the tempo already.

`STRETCH` stays a song-wide choice of how the tempo change itself is
written, since stretching is a property of the segment, not of the
part. A clip that must never stretch says `anchor: bar`. Rejected:
storing only `bar`, which an older Field app build couldn't place; and
song-wide bar numbers, which a double or a cut would make wrong.

### 9.9 A send is a cable (DECIDED, 2026-11-29)

The Field app wires a send in two files. The sending track's chain holds
an `effect: send` insert with its `destination`, `gain_db`, and
`position`. The receiving track's `receives/` holds one file for each
lane the sending track plays in, whose name is `cable-` and the SHA-256
of the source track, the lane's parent, and the insert, joined by NUL,
and whose keys name all three again. The app plays a send only from a
lane whose file exists under exactly that name.

field-cli reads such a send as one of its own cables, labeled by the
insert id, and writes a cable back the same way:

- **The level** is the send's `gain_db`, from -96 to +6 dB, and -96 dB
  when the file has none, as the app starts a new send. A send that's
  off plays nothing.
- **The tap** follows the send's place among the inserts field-cli
  plays: before all of them is `pre`, after all of them is `post`. The
  app's new send sits before the lane's fader, which field-cli plays as
  the lane's level after the track, so a default send is a `post` tap at
  the same level in both programs. A send past the fader adds that
  lane's level. A send between two played inserts, or past a pan, warns
  and taps after the inserts, unpanned.
- **Instances.** field-cli derives a cable's arrivals from every
  placement of its sender, so a send that only some lanes send from
  warns and sends from all of them. The app adds a cable for each new
  lane, so this only arises from a file removed by hand.
- **Loops.** The app breaks a loop of lanes and cables by turning off
  the loop's last send, ordered by insert id and then track id, finding
  loops in a fixed order. field-cli finds and breaks them in the same
  order and warns on each send it turns off, so the song plays the same
  and `field check` names the send.
- **Writing.** A `pre` send is written at position 0.5 and a `post` send
  after the last insert, ahead of the fader the app adds after every
  insert. A cable to or from the output, with one end, with a level or
  a window on its receive, or outside the app's range is refused,
  because the app couldn't play it as field-cli does.

Rejected: reading a mid-chain send as a second track that renders the
inserts before it, which would play the tap exactly but give one send a
track of its own that neither program shows.

### 9.10 The full time order (built, 2026-11-29)

§6 step 2. `src/package/time.ts` orders a song's `time/` records as the
Field app does: plain additions, removals, replacements with their
chains, anchors that follow a replacement, missing anchors and anchor
cycles playing at the end, and each `[start]` range reaching the
furthest part or marker on its source. Its tests are the app's own time
and segment cases, with the app's numbers. The reader uses it for any
song of more than one record, and keeps the one-addition path every
session written so far takes, so those still play as §8 measured them.

- **Parts.** A part's source plays in each stretch that holds it. The
  stretch moves the part to its place in the song and cuts it to the
  stretch before its slip, as the app lowers a part. A part in doubled
  bars plays twice, a part in a cut range plays nowhere, and a stretch
  join is a seam with the app's seam fade.
- **Time.** A stretch that changes the tempo or the meter starts a
  `time:` event, in ticks through the stretches before it. A meter change
  off a bar line moves to the next bar line, since field-cli changes
  meter on a bar, and a downbeat off field-cli's bar line warns.
- **Bars.** A bar-anchored part counts its bar through the song's own
  tempo and meter, then sits on its source where that bar plays.
- **Writing.** The writer writes each stretch between tempo and meter
  events as a plain addition of `s1` at the start, `a`, `a-2`, and on,
  so song and source positions stay the same, with a `downbeat` where a
  stretch starts inside a bar. A tempo ramp is kept beside them as the
  song's exact time (§9.13).

Not yet:

- **A part's own speed** plays nothing, with a warning, including a
  speed that cancels its segment's. A stretch at another speed plays its
  parts' audio stretched (§9.15).
- **A file still downloading** isn't distinguished from a missing anchor,
  so a segment anchored to one plays at the end.
- **A bar on a source played twice** counts through the song rather than
  on its source.
- **A generated part in bars played twice** plays only the first time,
  with a warning, because a generator placed twice would need a second
  name, and its takes are found by its name. For the same reason, one
  whose window crosses a cut or a repeat plays up to the first edit, read
  from where its first piece starts, in its render's own frames. One in a
  cut plays nothing, as a muted entry that still claims its takes, and the
  bounce leaves its `at` on its source as it was. A generated part with no
  window of its own reaches as far as what's left of its render after its
  read, by its current recipe: its chosen variant, its SuperCollider
  render's declared length, or its notes part's own length, which a
  notes file without one ends at its last note, counted on the file's own
  clock or through the song's tempo where the part plays, and run on by
  the voice render's release. Only where none says is the render a build
  bounced for it used, since that names the recipe it was built from. One
  with nothing after it in the song keeps no window at all and plays its
  whole render, so no length from an older build crops it.
- **A loop another part hides.** The Field app marks a loop's seams
  before it decides which part plays, so a hidden loop changes the
  crossfades of the takes heard over it. field-cli applies a loop's seam
  only where that loop plays on one side of it, and the app is to do the
  same (DECIDED, 2026-11-30, Justin). Until it does, a song with a hidden
  loop sounds different in the two.
- **A tempo or meter change past everything the song places** plays
  nothing in the app, whose last addition reaches only as far as the
  furthest part or marker on its source, so it doesn't survive a round
  trip. Nothing that plays depends on it.
- **A take recorded into an edited song** is refused before it's
  captured, and one armed before the edit is refused when it lands,
  until landing maps a take's position through the time order.

### 9.11 A loop crossfades at each repeat, in both programs (DECIDED, 2026-11-29, Justin)

field-cli's `truncate` loop dipped at each repeat, fading one repetition
out and the next in, where the Field app's loop crossfades, reading the
earlier repetition on into its file. A loop written from one program
would have sounded different at every seam in the other. Both now play
the app's rule: a seam crossfades for the loop's `fade`, capped at half
the next repetition and the rest of the file, and a `fade` of 0 joins
the repetitions with none. field-cli keeps its 480-sample default, and
dips only where nothing of the file is left past a slot to crossfade
into.

So `field song convert` writes a looping placement as a part with the
app's `loop: {every, fade}` in flicks, whose comp holds the rest of the
file from the read. It refuses an `overlay` loop, which the app doesn't
play, a loop over a file at another rate, and a musical `every` that a
tempo change inside the window would move. Rejected: keeping field-cli's
dip and refusing loops until the app could play one, which leaves every
looped song unable to move; and writing the app's crossfade only into
packages, which would make a song sound different once converted.

*Updated 2026-11-30 (Justin):* a repetition whose sound ends inside its
slot, as a one-second hit looped every two seconds does, now fades out
where its sound ends, over the 5 ms seam fade, in field-cli's own loops
and in a package's, even where an import's file ends there. The Field app
stopped such a sound at its file's end with no fade, so it is to fade it
out too.

### 9.12 The old layout goes whole (DECIDED, 2026-11-29, Justin)

The loader for one file per track goes, and `field song convert` with it:
no command reads or writes the old layout, and a song in it is no song.
The tests, which wrote their songs in the old layout because one file a
track is short to write, write packages instead, through helpers that
write a package's files for a track, a placement, a take, or a cable.
Conversion gains no more kinds of material on the way. Rejected:
keeping the loader as convert's input alone, with tests converting what
they write, which keeps two layouts' worth of code to move a song nobody
has; and keeping both layouts loadable, which keeps two loaders in step
forever.

The tests' half changed on 2026-11-29. The tests keep writing compact
one-file-per-track YAML, because it is short to write, and a test helper, `writeCompactSong` in
`src/testing/compact-song.ts`, writes it as a package through the writer
`field song convert` used, `packageFiles`. Production keeps no reader
of the old layout. The helper reads its texts in memory through the
pipeline every song loads through, `readSong`, so a test reads its song
as field-cli reads any other. Rejected: a helper for each kind of
package file, which would need a second writer kept in step with
`packageFiles`.

As built, when the loader went:

- **The compact fill moved into test code**, `compactFill` in
  `src/testing/compact-song.ts`, since only the helper reads it. The
  writer, `packageFiles`, stays in `src/package/write.ts`, because the
  commands that write a package use the module's other functions.
- **A package is known by its folder's name.** `packageVersion` answers
  for a directory whose name ends in `.field`, at the version its
  `song.yaml` and `app.yaml` give, or the newest version when they give
  none of 5 or more. So a package whose `song.yaml` isn't valid YAML is
  still a package, and its reader reports the file, where before it fell
  to the old loader. Any other directory under `songs/` is the error
  §9.16 describes, with nothing in it read.
- **What the compact form can say and a package can't** stays in the
  tests' compact form alone: an `audio:` entry's `fade_in: 0`, since a
  package's part plays the app's fade-in, and a second root, since a
  package's output places every track no other track places, so a level
  answer through more than one root comes only from a song read in
  memory.
- **Gone with the layout:** `field ui`'s edits of a track file and the
  check of an edit as it would load, `field insert add`'s prompts for
  the ids of a chain's existing instances (a package's chain refuses
  until each has one), and the check that a track's `name:` matches its
  file.

### 9.13 field-cli's own keys, read but not converted (2026-11-29)

With the old layout going (§9.12), `field song convert` gains no more
kinds of material, and the reader alone learns the keys a package needs
for what only field-cli has, so commands that edit a package in place
can write them: a track's own `time:` in `track.yaml`, a part's `pan` and
`pan_law`, a song's exact `time:` beside `time_sha256` for a tempo ramp,
and a MIDI take as the app's take of `kind: midi`, which the Field app is
to skip rather than open the song read-only. A notes part on a track with
its own time is measured by that time, as the build plays it: by its
tempo, and bar by bar through its meter changes. Before the song's time
order exists, the reach that sets how far a source plays counts such a
part at the slowest tempo and in the longest bars its track holds, so a
cut inside its notes still cuts it. A kept tempo ramp places bar-anchored
parts as well as notes, in a song of one record as in one of several.

*Updated 2026-11-29:* the package writer, which the tests write their
songs through as the old layout goes, writes these keys as well, and a
`record:` entry's takes with them. A track's own `time:` goes in its
`track.yaml`, and its placements in bars are parts anchored to their
time, since the app would count their bars in the song's meter. A build
and `field ui` keep them anchored that way. A placement's `pan` and
`pan_law` go on its part, and a tempo ramp is the song's exact `time:`
beside `time_sha256`. An audio `record:` entry is the app's takes, one
comp holding them, and a pick for the chosen take, with each other take
where it would play if it were chosen. A MIDI `record:` entry is a part
holding the entry, with each take of `kind: midi`. The writer refuses
the output's own `time:`, since the reader places the output's lanes
through the song's time. It also refuses a chosen take that is silent
where another of its takes sounds, since a pick plays another take
where its own has nothing.

### 9.14 field ui edits a package's clips (2026-11-29)

With the old layout going (§9.12), `field ui` moves, splits, and trims
a clip in the package file it comes from, so it keeps the clip edits it
had on a track file. A clip is one of three files, and the reader
records which in each track's origins, by the clip's place in its
inputs, as it records each lane's file for the mix:

- **A lane** holds field-cli's window on its child, `at`, `duration`,
  `source_offset`, `slip`, fades, and `loop`, in the entry's own units.
- **A generated part** holds its entry under `entry:`, which plays as
  it stands in a song of one time record.
- **An audio part** is a clip only where it plays as exactly one
  clip, whole: one window, from the part's own start for its own
  length. The reader records where it placed the part, in frames at its
  track's rate. A part that loops, that another part covers, or whose
  comp switches takes under it plays as several clips or as part of
  one, and maps to nothing, with the reason.

Each edit runs the arithmetic `field ui` already uses on a track file
(`applyMove`, `applySplit`, `applyStretch`) on the clip as a one-entry
track file would hold it, then writes the result back:

- A lane's window keys go back into the lane file as the edit spelled
  them, so `at: [2]` stays an array and a comment on the line stays.
- An audio part runs as an absolute entry in frames, from where the
  reader placed it, and each edge it changes goes back in flicks, so the
  part reads back at the frame the edit put it on. Its fades stay in
  samples. A part with `anchor: bar` lands on the nearest tick first, so
  the arithmetic runs on the grid, and its `bar` is set from where it
  lands, with `at` kept in step, as §9.8 says a moved bar part is.
- A generated part's entry is edited as a track file's, and its `at`,
  `duration`, and `bar` follow from the edited entry, as a build keeps
  them in step (§9.7).

A split writes its second half as a file of its own. For a lane, that's
`<child>.<n>.yaml`, the next free `n`, saying `track: <child>`, with the
first's level, pan, and place. For an audio part, it's a part under a
fresh id that places the same comp, keeps the first's `raised`, so it
plays over and under what the first does, and drops `relocated`, since
it never moved. Each half keeps the `over` ranges inside the window it
plays, which a part's `slip` moves as it moves the part's audio, since a range the first kept past the cut would choose it where it no
longer plays, and the parts raised above it would play there instead of
the second half; a move moves the ranges with the part, and a trim keeps
those inside what's left. For a generated part, it's a part whose entry has an
`id` of its own, `part-2` or the first's id and `-2`, because each
generator entry needs a name for its render. A fresh part id is one no
part, comp, or erasure in the song holds.

The stale guard is the one the mix uses: a gesture carries the track's
fingerprint, which covers its lane and part files and the origins, and
a stale one refreshes the view instead of writing. As for the mix, a
write that adds an error is put back.

`field ui` refuses, naming why, rather than guess:

- **A part in a song of several time records,** whose `at` is a
  position on its source, which the song may play anywhere, more than
  once, or nowhere. Lanes still edit there.
- **An audio part that loops,** which plays as a clip for each
  repetition.
- **An audio part another part covers,** or whose comp switches takes
  under it, which plays as more than one clip or as part of one.
- **A lane the output plays a stray track in,** which has no lane file
  to write.
- **What a track file refuses:** splitting or front-trimming a looped
  clip, or a lane placing a track at another rate.
- **Any edit to a part on a track at another rate** than the session's,
  audio or generated, whose frames, and a generated entry's samples and
  render, the view's samples don't count.
- **Splitting a `generative:` or `record:` entry,** whose takes go by
  its name, so its second half would have none.

Rejected: rewriting a part's comp to move or cut what it plays, which
the app shows as a different take; and editing the part behind a clip
that plays only some of it, which would move audio the gesture didn't
touch.

### 9.15 A stretch at another speed plays a stretched render (2026-11-29)

A segment that plays its source at another speed, which the Field app
writes when **STRETCH** is on and the tempo changes, plays in field-cli
as the app plays it: each part's audio, stretched by the segment's
speed, where the segment puts it in the song. field-cli matches the app
in sound, not bit for bit.

- **What stretches.** Only audio. A part's comp plays its takes and
  imports stretched. A generated part, a notes part, and a MIDI take
  render from the song's tempo already, so each plays unstretched from
  where the stretch puts its start, and the click follows the segment's
  tempo. A part anchored to its bar is never stretched either, as §9.8
  decided: where a stretch at another speed holds its start, it plays at
  speed 1 from where the stretch puts that start, as far as the stretch
  reaches, at each pass of that stretch that holds its start. A part's
  effective speed is its own times its segment's.
  field-cli doesn't read a part's own speed yet, so the effective speed
  is the segment's, and a part with a speed of its own still warns and
  plays nothing. A song of one addition at another speed plays through
  the full time order, like a song of several, and its time isn't plain:
  a song position there is no longer its source position less the
  addition's start, so a build's bounce leaves a generated part's place
  on its source as the file has it, and a take can't land in it yet.
- **The model.** The reader lowers a sped stretch's parts on its source
  alone, as though it played at speed 1 there, and moves each window onto
  the song. The window's start and end, its fades, and its offset into
  its file each divide by the speed, rounding a half up as the time
  order rounds. Its start and end move separately, so windows that abut
  on the source abut in the song. Each window becomes an `audio:` entry
  with `stretch: {speed, keeps_pitch}`, whose `source_offset`, `slip`,
  and fades count the frames of the audio's stretched render. `speed` is
  the exact fraction as `p/q`. The key is field-cli's alone: the
  package's time records already hold the speed, the app never reads
  the key, and the package writer refuses an entry that holds one. The
  schema refuses `stretch:` on anything but `audio:`, and on an entry
  that loops, since the reader lowers a loop to windows before it
  stretches them.
- **The graph.** An entry with `stretch:` plays
  `//songs/<song>/stretch:<audio>-<p>-<q>`, with `-tape` added where the
  pitch isn't kept: one node for each audio, speed, and choice, however
  many entries play it. It renders at the audio's own rate and converts
  at the edge like any source. Its action key holds the audio's content
  hash, the speed, `keeps_pitch`, and the stretcher's version, so the
  build cache holds each stretch once. The render is a cache entry and
  is never written into the package.
- **The daemon.** `field-audiod --render` gains a `stretch` op, and the
  render plan's version goes to 12. Frame f of the render is frame
  f × speed of the audio, and the render holds the audio's frames divided
  by the speed, rounding a half up and never to nothing.
  - With its pitch kept, Signalsmith Stretch 1.4.0 runs at its default
    preset, `configure(channels, 0.12 × rate, 0.03 × rate)`, written out
    so a later release that changes the preset can't change a cached
    stretch. Its randomness, which runs only below half speed, is
    seeded, and its input arrives in blocks of 4096 frames, so one input
    always gives one output. A seek that pre-rolls takes out its input
    and output latency, so output frame 0 lines up with input frame 0,
    and a flush reads its tail to the exact length. A sound shorter than
    twice the seek is stretched with silence after it and cut back.
  - Like tape, a Kaiser-windowed sinc reads the audio at exactly
    f × speed: 128 taps wide at the lower of the two rates, with 100 dB
    of stopband and its cutoff at that rate's Nyquist, read from a table
    of 1024 points a tap and interpolated between them. It is the rate
    converter's design, but not its polyphase code, which designs one
    phase for each step of the denominator: a speed such as 12137/12000,
    an ordinary tempo change, would need 12000.
  - `field-dsp-check stretch` measures both ways at eight speeds: each
    length, two runs giving the same bits, a tone burst landing where its
    position divided by the speed puts it, the pitch kept or following
    the speed, and nothing folded down from past the output's Nyquist.
- **The libraries.** Signalsmith Stretch and Signalsmith Linear 0.6.6,
  the FFT library it builds on, are both MIT-licensed. They come into
  `native/audiod/CMakeLists.txt` through FetchContent from their GitHub
  repositories, each pinned to its release's commit rather than its tag,
  so a moved tag can't change what a cached stretch holds. Linear's
  Accelerate backend is off, so the FFT is the library's own on every
  platform, built with the daemon's `-ffp-contract=off`. That makes a
  stretch the same every time on one build. It isn't promised across
  platforms, which the determinism policy allows for a render that
  sounds the same.
- **Seams.** Each sped stretch is lowered on its own, so a part that
  plays across the join of a sped stretch and its neighbor fades out on
  one side and in on the other over the 5 ms seam fade, divided by the
  speed on the sped side, rather than crossfading.
- **Which part plays.** Each lowering chooses the part raised last among
  its own windows, and a window of one lowering can still sound over the
  song frames of another's: a part anchored to its bar inside a sped
  stretch, which plays among the speed-1 windows, or audio a slip carries
  across a stretch's edge. There too the part raised last plays. A window
  gives way wherever another lowering chose a part raised over it, whether
  that part sounds there, is muted, or is in its loop's gap, and plays on
  past it from where it reads by then, with the 5 ms seam fade at each
  edge it gains. An `over` range, and a comp's pick of silence, choose
  only within one lowering, so neither claims or hides a window of
  another.

Rejected: stretching each part's comp as one render, as the app does.
The graph would need a node keyed on a comp's whole tree and lowering,
and a comp's windows stretched one take at a time sound the same except
within a stretcher block of a seam, and they share one cached render
across every comp that places the take. Also rejected: stretching in
the live engine as it plays, which would give a play and a bounce two
paths and make playback depend on the stretcher keeping up.

Not yet: a part's own speed, and a head or a tail past a part's window,
which the reader still warns of. A part anchored to its bar that runs on
past the end of a stretch at another speed stops there rather than
playing on into the next stretch.

### 9.16 What has a package home when the old layout goes (DECIDED, 2026-11-29)

Some of what field-cli does worked only in the one-file-per-track layout,
and the layout is going (§9.12). The decision is to give each a home in
a package: audio and MIDI takes record and land into packages,
`field choose` picks a package's take, plugin pins go in insert files,
`field fmt` covers field-cli's own files, and a song left in the old
layout is an error.

- **Recording and landing.** An audio track records with no entry, and
  its take lands as the app's, as before. Its record now also keeps the
  take's `musical_position`, `monitoring`, and `console_preset`, as the
  writer keeps them for a converted take. A track with an `instrument`
  records MIDI into its record entry, the part holding `entry:` that the
  writer writes for a MIDI `record:` entry (§9.13), and a track with
  none records into one named for the track, as an audio track records
  into a node named for it; the first take writes that part as the
  writer would. The take's notes and its entry's `takes.yaml` go in the
  entry's folder, `audio/<entry>/`, where the old layout put them, and
  its record is the app's take of `kind: midi` in
  `audio/<take>/audio.yaml`, naming `../<entry>/<take>.notes.yaml` and
  pinning its `sha256` and `bytes` where the old layout's ledger did.
  The landing writes the entry, then the notes, then the record, then the
  `takes.yaml` row, so a crash leaves files `field check` can describe,
  and a landing that stopped before its row can run again.
- **`field choose`.** A MIDI entry sets `chosen` in its `takes.yaml`, as
  in the old layout. An audio track's takes are the app's, so
  `<song>/<track>` names the track, and the take is one whose record
  names it. Each pick of a comp that one of the track's parts places and
  that holds the take moves onto the take, and the comp keeps its takes
  and its ranges, which is how the writer holds a converted entry's
  takes. A take `field record` landed is a comp of its own with no pick
  to move. Either way, the parts that place the take are raised above
  the track's other parts where any is above them, which is how the app
  plays one take over another, so a take recorded over a converted comp
  since doesn't keep playing over the take chosen in it.
- **Plugin pins.** A package keeps each insert in a file of its own, so
  `field plugins pin`, and the first `field check` after a scan, pin each
  hosted insert in its file under `tracks/<track>/inserts/`.
- **`field fmt`.** `field fmt` and `field check`'s formatting check cover
  the files field-cli keeps in a package, its parts in `notes/` and its
  `takes.yaml` and `variants.yaml` files, and leave the app's own files
  as the app wrote them.
- **A leftover old-layout song.** `songs/<name>/` without the `.field`
  extension is a `field check` error naming its directory, and nothing
  in it is read, so a package beside it is the song, and the check that
  a song can't be in both layouts goes. While the tests still wrote the
  old layout, a switch, `oldLayoutSongs.refused`, turned the error on;
  the layer that deleted the old loader removed the switch, and the
  error is unconditional.

Rejected:

- **Dropping MIDI recording in a package.** It would keep refusing what
  a keys track does in every session, when a package already holds a
  MIDI take of `kind: midi` that the writer writes and the reader reads.
- **Dropping record entries.** An audio track needs none, but a MIDI
  take needs one: its takes file chooses among takes, and the entry says
  where the chosen take plays, which the writer already keeps as a part.
- **Dropping `field choose` for a package.** Choosing among takes would
  then need the app, though a package's comp already holds every take
  and its pick says which one plays.

### 9.17 What a package holds that the old layout did (2026-11-29)

With the old layout going (§9.12), what a song could do only in a track
file needs a place in a package, and what the compact loader reported
the package reader reports too.

- **A shared asset's placement.** `audio: //shared/asset:<name>` is a
  part with no `comp` that holds the entry under `entry:`, as a render's
  part does (§9.7), named `<track>-<n>` for its place in the track's
  inputs, as an audio part is. field-cli reads it back as the same entry.
  Where the entry has no window of its own, the part plays the asset's
  file to its end. The reader measures it by the file the shared ledger
  pins now, from the ledger's facts or the WAV's header, both where a
  song of several time records reaches a source and where it places the
  part, so a longer file put in its place plays whole on the first build
  after. The part also holds that length as its `duration`, which only
  the Field app reads, and each build keeps it in step, as it renews a
  render's key. Rejected: placing the part by the `duration` written in
  it, which a build renews only after it has placed the part, so a
  replaced file played at its old length for one build.
  `field build` carries the asset's file to `renders/<sha256>.wav`,
  keyed by the SHA-256 the shared ledger pins it with, as a chosen
  variant is keyed, and records `render: <sha256>` in the part, so the
  Field app plays it as it plays any render. The writer refuses one that
  loops, as it refuses a looping render. Rejected: copying the asset
  into the package's `audio/` as an import with a comp, which puts a
  copy of the file in every song that places it and leaves each copy
  behind when the shared ledger moves on; and refusing the placement,
  which leaves no song able to use the shared library.
- **A record entry with no takes yet.** It is a part with no `comp`
  holding the entry under `entry:`, named for its generator, as a MIDI
  record entry is (§9.13), so it reads back as the same entry rather
  than as nothing. An audio take `field record` lands still lands as the
  app's take (§9.16), beside it.
- **The song's `length`.** It reaches the time order as a part's end
  does (§9.10), counted through the song's time as if each range with no
  end played on, so a tempo or meter change past what's placed still
  plays. Without it, a song whose last change has nothing placed after
  it read as if the change weren't there.
- **What a hand edit breaks.** The app reads leniently and waits for a
  file that may still be syncing; field-cli, which builds the song,
  reports each of these as an error naming its file, as the compact
  loader did, so no build goes ahead past it: a package file it reads
  that isn't valid YAML or isn't a map of keys, a part whose comp isn't
  in `comps/`, and a comp a part plays that places audio with no record
  in `audio/`. A record that leaves out a file's facts plays by the
  WAV's header, as a ledger row without them did, rather than dropping
  its placements.
- **The one namespace.** `field import` into a package refuses a name a
  generation or a record entry holds, since their takes share
  `audio/<name>/`, as it refuses one in a song directory.

## 10 Outcome

Shipped on 2026-11-30. Every song is a song package. field-cli reads a
session the Field app saves as it is, and writes a song the app opens:

- **Reading:** `field check` passes, and `field build` and `field play`
  play each track as the app plays it. That covers songs of several
  segments (§9.10), loops (§9.11), and segments at another speed
  (§9.15).
- **Writing:** `field song create` and every command that edits a song
  write a package.
- **The old layout:** its one file per track is gone (§9.12). The
  test helper alone writes its compact form, as packages.

The evidence for each criterion:

- **Version 16 sessions** with several tracks, a group, levels, pans,
  and a master section check and build. That's ten real sessions at
  versions 16 and 17 (§8), plus the reader's tests in
  `src/package/read.test.ts`.
- **Version 17's EQs:** two EQs on one track, `control: own`,
  `mode: fyra`, and the master EQ, each played in its place in the
  chain. A track with two EQs that both lack `control: own` fails
  `field check`. These are the reader's EQ tests.
- **Version 15 and older:** `tracks/main/` reads as the same song.
- **Commands write packages.** This replaces criterion 4 (§4). The
  command tests, `src/commands/*.test.ts`, now run on packages.
- **A song field-cli makes opens in the app.** This replaces
  criterion 5 (§4).
  - `field song create` writes a package (`src/commands/create.test.ts`).
  - The writer reads back as the same song (`src/package/write.test.ts`).
  - Bloom's two songs, written by it, render the same bytes from their
    packages as they did from the old layout (§9.4 step 2).

Deviations from the design:

- **No conversion survives.** §9 decided every song is a package, and
  §9.12 that the old layout goes whole. So `field song package`, which
  §2.6 designed, and `field song convert`, which §9.4 built, are both
  gone.
- **Field-cli's own material** rides keys and files the app reads past:
  §9.2's table, and §9.12 to §9.17. A few things a compact song can say,
  a package can't. §9.12 lists them.

What field-cli reads but doesn't play yet moved to
[app-playback-parity](../app-playback-parity/readme.md), with §7's open
question. That covers the app's own channel effects, the master
section's Audio Unit, sends that tap between inserts, a part's own
speed, and a group part's window.
