import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { isSlug } from '../ids.js';
import { RESERVED_LABEL_NAME, RETIRED_OUTPUT_NAME, SONG_OUTPUT_NAME } from '../labels.js';
import { projectSchema } from '../schema/index.js';
import { PROJECT_MANIFEST } from '../constants.js';
import { songDirOf } from '../model/project.js';
import { addPackageTrack } from '../package/edit.js';
import { stableSongId, timeRecords, VERSION, yamlText } from '../package/write.js';

// `field song create <name>`: a new song, as a song package the Field app
// opens (song-packages.md §9.1), holding the output track and the default
// time.
export function createSong(root: string, name: string): string {
  if (!isSlug(name)) throw new Error(`song name "${name}" must be a lowercase-slug`);
  if (existsSync(join(songDirOf(root, name), 'song.yaml'))) throw new Error(`song "${name}" already exists`);
  const dir = songDirOf(root, name);
  const time = { tempo: [{ at: 0, bpm: 120 }], meter: [{ at: 0, numerator: 4, denominator: 4 as const }] };
  mkdirSync(join(dir, 'tracks', SONG_OUTPUT_NAME), { recursive: true });
  mkdirSync(join(dir, 'audio'), { recursive: true });
  mkdirSync(join(dir, 'time'), { recursive: true });
  writeFileSync(join(dir, 'audio', '.gitkeep'), '');
  writeFileSync(join(dir, 'tracks', SONG_OUTPUT_NAME, 'track.yaml'), yamlText({ name: SONG_OUTPUT_NAME }));
  for (const [path, record] of timeRecords(time)) writeFileSync(join(dir, path), yamlText(record));
  writeFileSync(join(dir, 'app.yaml'), yamlText({ version: VERSION }));
  // song.yaml is what marks the song as existing, so it's written last.
  writeFileSync(
    join(dir, 'song.yaml'),
    yamlText({
      name,
      id: stableSongId(name),
      created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      version: VERSION,
      rate: projectRate(root),
    }),
  );
  return dir;
}

// The project's rate, which a new song takes, from field.yaml.
function projectRate(root: string): number {
  const parsed = projectSchema.safeParse(parseDocument(readFileSync(join(root, PROJECT_MANIFEST), 'utf8')).toJS());
  return parsed.success ? (parsed.data.sample_rate ?? 48000) : 48000;
}

export function createTrack(root: string, song: string, name: string): string {
  if (!isSlug(name)) throw new Error(`track name "${name}" must be a lowercase-slug`);
  if (name === RESERVED_LABEL_NAME) {
    throw new Error(`"${RESERVED_LABEL_NAME}" is reserved by the label grammar`);
  }
  if (name === RETIRED_OUTPUT_NAME) {
    throw new Error(`"${RETIRED_OUTPUT_NAME}" is reserved — the song's output is "${SONG_OUTPUT_NAME}"`);
  }
  const songDir = songDirOf(root, song);
  if (!existsSync(join(songDir, 'song.yaml'))) {
    throw new Error(`song "${song}" does not exist (field song create ${song})`);
  }
  return addPackageTrack(songDir, name);
}
