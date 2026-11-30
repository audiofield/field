---
status: draft
priority: next
---

# App playback parity

A song package the Field app plays sounds the same in field-cli: every
effect, send, and part the app plays, field-cli plays too, rather than
warning that it doesn't yet.

## 1. Problem

field-cli reads every song as a song package and writes every package
the Field app opens ([song-packages](../song-packages/readme.md), §9).
Some of what the app plays, field-cli reads but doesn't play. `field
check` warns of each one, naming its file, and the song builds without
it ([project-model.md](../../project-model.md)). So a song that uses one
sounds different in field-cli than in the app:

- **Channel effects other than EQ, gain, a fader, and a send**: the
  app's compressor, delay, filter, and reverb. They're the app's own
  effects, not Audio Units.
- **The master section's band dynamics and bus compressor**, which the
  app plays through the Fyra Mastering Audio Unit.
- **A send that taps between the inserts field-cli plays**, which
  field-cli taps after them, or that taps after a pan, or that only
  some of its track's lanes send from.
- **A part that plays at a speed of its own, or backwards**, or past its
  window with a head or a tail. A segment at another speed already
  plays (song-packages §9.15); a part's own speed would multiply it.
- **A group part that windows its group's mix.**
- **An import that isn't a WAV file.**

Two limits that song-packages §9.15 records belong here too: an `over`
range and a comp's pick of silence choose a part only within one pass
of a song's stretches, not across a stretch at another speed and its
neighbour.

## 2. Solution

Not designed yet. Each item above is its own layer, and the channel
effects need §5's question settled first.

## 3. Why this design

Not designed yet.

## 4. Acceptance criteria

- A package using each item above plays in field-cli as the Field app
  plays it, and `field check` no longer warns of it.

## 5. Open questions

- **Channel effects with no Audio Unit** (from song-packages §7). The
  app's filter, compressor, delay, and reverb aren't Audio Units.
  field-cli can wait for units, or build effects of its own that play
  the same.
- **The master section's Audio Unit.** Its band dynamics and bus
  compressor play through the Fyra Mastering Audio Unit, which field-cli
  hosts only once plugin hosting reaches it
  ([plugin-hosting](../plugin-hosting/readme.md)). Decide whether this
  project waits for that, or leaves the master section to plugin
  hosting.
