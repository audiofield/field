import { recordRefName, sharedAssetName, trackRefName } from '../labels.js';
import { chosenTake, type LoadedProject, type LoadedSong } from '../model/project.js';
import { entryRef } from '../generators/stem.js';
import { isHostedInsert } from '../schema/index.js';

// Whether a source renders mono, the one case `pan_law: equal_power`
// changes: a one-channel file or chosen take, or a track that sums only
// mono sources, each centred, through a chain that keeps them so. A
// panned placement gives its track two different sides. An effect that
// may widen a track, a hosted plugin or a reverb, or a cable arriving,
// makes it stereo, and so does anything this can't tell, such as a
// generator. Muted placements and silent cables are left out, because
// the plan leaves them out (graph.ts planFor).
//
// The graph plans with this and `explain` reports levels with it, so
// the law a route is said to pan by is the law its render pans by.
export function monoSources(project: LoadedProject, song: LoadedSong): (ref: string) => boolean {
  const channelsOf = new Map<string, number | undefined>();
  for (const asset of song.assets?.data.assets ?? []) channelsOf.set(asset.name, asset.channels);
  const sharedChannels = new Map(project.shared?.data.assets.map((a) => [a.name, a.channels]) ?? []);
  const trackByName = new Map(song.tracks.map((f) => [f.data.name, f.data]));
  const memo = new Map<string, boolean>();
  const mono = (ref: string): boolean => {
    const known = memo.get(ref);
    if (known !== undefined) return known;
    memo.set(ref, false); // a cycle, which validate refuses, is never mono
    const shared = sharedAssetName(ref);
    const placed = trackRefName(ref);
    const rec = recordRefName(ref);
    let result = false;
    if (shared !== undefined) result = sharedChannels.get(shared) === 1;
    else if (channelsOf.has(ref)) result = channelsOf.get(ref) === 1;
    else if (rec !== undefined) {
      const take = chosenTake(song.recordTakes.get(rec)?.data);
      result = take !== undefined && channelsOf.get(take.asset) === 1;
    } else if (placed !== undefined) {
      const child = trackByName.get(placed);
      const audible = child?.inputs.filter((e) => e.receive === undefined && !e.mute) ?? [];
      result =
        child !== undefined &&
        audible.length > 0 &&
        !song.cables.some((c) => c.receiver === child.name && c.arrivals.length > 0) &&
        child.inserts.every((i) => !isHostedInsert(i) && (i.effect === 'eq' || i.effect === 'limit' || i.effect === 'gain')) &&
        audible.every((e) => e.pan === 0 && mono(entryRef(e, child.name)));
    }
    memo.set(ref, result);
    return result;
  };
  return mono;
}
