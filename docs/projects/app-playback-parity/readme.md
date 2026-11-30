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

## 6. Where to start

This project begins where song-packages ended. That work landed on
2026-11-30, and then work on parity with the Field app paused until there
was more time for it. To resume:

1. **Settle §5's two questions with the person** before designing §2,
   because the channel effects can't be planned until the first one is
   answered.
2. **Read what song-packages built**, which this project builds on:
   - [the song-packages plan](../song-packages/readme.md), especially §9
     and its §10 outcome;
   - [project-model.md](../../project-model.md) on song packages: what
     field-cli reads, writes, and warns of;
   - `src/testing/compact-song.ts`, the helper every test writes its song
     through.
3. **Check the two bugs found along the way**, which aren't parity work
   but sit in the same code:
   - [#288](https://github.com/audiofield/field/issues/288): a late take
     plays past its record entry's window.
   - [#289](https://github.com/audiofield/field/issues/289): a seeded
     SuperCollider render can differ under load.
4. **Check what the Field app has done on its side.** Song-packages left
   it four changes, tracked in its own repository: play a generated part
   by its render's key, apply a hidden loop's seams only where the loop
   plays, fade out a looped sound that ends inside its slot, and skip a
   take of `kind: midi` rather than open the song read-only. Each one the
   app hasn't made yet is a place where the two programs still differ.
