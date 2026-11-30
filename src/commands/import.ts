import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { parseDocument } from 'yaml';
import { hasWavSignature, readWavHeader, type WavHeader } from '../audio/wav.js';
import { PROJECT_MANIFEST, DEFAULT_SAMPLE_RATE } from '../constants.js';
import { sha256File } from '../hash.js';
import { isSlug } from '../ids.js';
import { RESERVED_LABEL_NAME } from '../labels.js';
import { projectSchema } from '../schema/index.js';
import { takenSongNames } from '../model/namespace.js';
import { loadProject, songDirOf, songNamed } from '../model/project.js';
import { addPackageImport } from '../package/edit.js';

export interface ImportOptions {
  // A rate that differs from the project's is a conversion cost, not an
  // error (multi-rate.md decision 5) — but it must be acknowledged:
  // `--allow-mismatch` in scripts, or an interactive yes through
  // `confirmMismatch`. With neither, a mismatch refuses.
  allowMismatch?: boolean | undefined;
  confirmMismatch?: ((message: string) => Promise<boolean>) | undefined;
}

export interface ImportResult {
  name: string;
  file: string; // song-relative path of the copied asset
  sha256: string;
  bytes: number;
  header?: WavHeader | undefined; // recorded facts, when the source is a readable WAV
  headerProblem?: string | undefined; // a .wav whose header would not parse
}

function defaultName(file: string): string {
  return basename(file, extname(file))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Copy a file into the song's audio/<name>/ folder and pin it in the
// audio.yaml beside it: its file, sha256 (= Git LFS OID), and size, with
// the WAV's facts.
export async function importAsset(
  root: string,
  song: string,
  sourcePath: string,
  name?: string,
  options: ImportOptions = {},
): Promise<ImportResult> {
  const songDir = songDirOf(root, song);
  if (!existsSync(join(songDir, 'song.yaml'))) {
    throw new Error(`song "${song}" does not exist`);
  }
  if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
    throw new Error(`no such file: ${sourcePath}`);
  }

  // The first content validation import has ever had (multi-rate.md
  // decision 5): read the WAV header before any write, record the facts,
  // and make a rate mismatch acknowledged rather than fatal — it fires
  // at the moment the mistake is cheap to fix, not at first build. A
  // .wav whose header will not parse records nothing; the problem is
  // reported for the caller to surface, because import has always been
  // willing to carry bytes it does not understand.
  let header: WavHeader | undefined;
  let headerProblem: string | undefined;
  // Content decides, not the filename: a WAV named .wave (or nothing)
  // must not bypass the acknowledgement by spelling alone, so the
  // signature is probed wherever the extension does not already claim it.
  if (extname(sourcePath).toLowerCase() === '.wav' || hasWavSignature(sourcePath)) {
    try {
      header = readWavHeader(sourcePath);
    } catch (err) {
      headerProblem = (err as Error).message;
    }
    // A structurally parseable header can still declare the impossible —
    // readWavHeader trusts fmt's sample rate, and 0 would sail through
    // the mismatch prompt into a ledger row the schema refuses. Facts
    // that cannot be true are a header problem, recorded as nothing.
    if (header !== undefined && header.sampleRate <= 0) {
      headerProblem = `header declares a sample rate of ${header.sampleRate} — nothing recorded`;
      header = undefined;
    }
    if (header !== undefined) {
      const manifest = projectSchema.safeParse(
        parseDocument(readFileSync(join(root, PROJECT_MANIFEST), 'utf8')).toJS(),
      );
      const projectRate = manifest.success ? manifest.data.sample_rate : DEFAULT_SAMPLE_RATE;
      // Against the song's effective rate, not the project's: this
      // import lands in the song's ledger, and the conversions the
      // warning exposes are paid at this song's placements. The rate is
      // the one the package's reader reads, as a build plays it.
      const songRate = songNamed(loadProject(root), song)?.song?.data.rate ?? projectRate;
      if (header.sampleRate !== songRate && options.allowMismatch !== true) {
        const message =
          `${basename(sourcePath)} is ${header.sampleRate} Hz against the song's ` +
          `${songRate} — placements will pay a conversion (multi-rate.md §2.4)`;
        const acknowledged =
          options.confirmMismatch !== undefined && (await options.confirmMismatch(message));
        if (!acknowledged) {
          throw new Error(`${message}; import it anyway with --allow-mismatch`);
        }
      }
    }
  }

  const assetName = name ?? defaultName(sourcePath);
  if (!isSlug(assetName)) {
    throw new Error(`asset name "${assetName}" must be a lowercase-slug (use --name)`);
  }
  if (assetName === RESERVED_LABEL_NAME) {
    throw new Error(`"${RESERVED_LABEL_NAME}" is reserved by the label grammar (use --name)`);
  }

  const ext = extname(sourcePath).toLowerCase();
  // Forward slashes always: the manifest format is platform-neutral.
  //
  // Every audio item is a directory (project-layout.md §4.11): the
  // original goes in as audio/<name>/<name>.<ext>, one shape for both
  // halves of audio/ — generative items have lived this way since the
  // takes moved in beside their WAVs. Consumers resolve through the
  // manifest's `file`, so a ledger written before this rule keeps
  // working as declared.
  const file = `audio/${assetName}/${assetName}${ext}`;
  const destPath = join(songDir, 'audio', assetName, `${assetName}${ext}`);

  // An import is complete once its audio.yaml is written, last, so a
  // folder without one is a failed attempt the next one may reuse.
  const folder = join(songDir, 'audio', assetName);
  if (existsSync(join(folder, 'audio.yaml'))) {
    throw new Error(`audio "${assetName}" already exists in "${song}" (use --name)`);
  }
  // One namespace per song (project-layout.md §4.3): a generation's or a
  // record entry's takes live in audio/<name>/ too, with no audio.yaml of
  // their own, so the folder alone doesn't say the name is free.
  if (takenSongNames(songDir).has(assetName)) {
    throw new Error(
      `"${assetName}" is already a generator's name in ` +
        `"${song}" — a song's names are one namespace (use --name)`,
    );
  }
  const made = !existsSync(folder);
  mkdirSync(folder, { recursive: true });
  try {
    copyFileSync(sourcePath, destPath);
  } catch (err) {
    if (made) rmSync(folder, { recursive: true, force: true });
    throw err;
  }
  const sha256 = await sha256File(destPath);
  const bytes = statSync(destPath).size;
  addPackageImport(songDir, assetName, `${assetName}${ext}`, { sha256, bytes, header });
  return { name: assetName, file, sha256, bytes, header, headerProblem };
}
