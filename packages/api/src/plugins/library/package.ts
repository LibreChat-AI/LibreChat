import fs from 'fs';
import path from 'path';
import JSZip from 'jszip';
import { createHash } from 'crypto';
import type {
  TPluginLibraryConfig,
  FiltersConfig,
  PluginErrorCode,
  PluginNotice,
  PluginChoice,
  PluginError,
} from 'librechat-data-provider';
import { assertSkillFileContentAllowed } from '~/skills/protection';
import { inspectZip, readZipEntry } from '~/skills/archive';
import { createConcurrencyLimiter } from '~/utils/promise';
import { PLUGIN_MANIFEST_FILE } from '../constants';
import { validateManifest } from '../manifest';

export type PackageLimits = Pick<TPluginLibraryConfig, 'maxFiles' | 'maxUnpackedBytes'>;

/** Still compressed files of one archive or package, by path. */
export type PackageFiles = Map<string, JSZip.JSZipObject>;

/** Says why a package cannot be used, in the words the person's screen knows. */
export class PackageError extends Error {
  readonly error: PluginError;

  constructor(code: PluginErrorCode, details: Omit<PluginError, 'code'> = {}) {
    super(code);
    this.name = 'PackageError';
    this.error = { code, ...details };
  }
}

export interface OpenedArchive {
  files: PackageFiles;
  /** Git writes the commit into the comment of the archives it makes. */
  comment: string;
}

/** Read of all `plugin.json` files of one archive together. */
const MANIFESTS_BYTES = 16 * 1024 * 1024;
const LINK_BYTES = 4096;
const PATH_LENGTH = 1000;
/** What file systems allow for the name of one file or folder. */
const isLongName = (part: string): boolean => Buffer.byteLength(part) > 255;
/** Links that lead to links are followed this often. */
const LINK_ROUNDS = 8;
const WRITERS = 8;
/** What macOS adds to a ZIP file beside the files. */
const isClutter = (name: string): boolean =>
  name.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(name);

const isLink = ({ unixPermissions }: JSZip.JSZipObject): boolean =>
  (Number(unixPermissions) & 0o170000) === 0o120000;
const isProgram = ({ unixPermissions }: JSZip.JSZipObject): boolean =>
  (Number(unixPermissions) & 0o111) !== 0;

/** A path that names the same file inside its folder on every system. */
const isPlainPath = (name: string): boolean =>
  !/[\\:\0]/.test(name) &&
  name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

/** Lists an archive without unpacking it. `wrapped` drops the one folder that Git puts around. */
export async function openArchive(
  buffer: Buffer,
  { maxFiles }: Pick<PackageLimits, 'maxFiles'>,
  wrapped = false,
): Promise<OpenedArchive> {
  try {
    const comment = await inspectZip(buffer, maxFiles);
    const zip = await JSZip.loadAsync(buffer);
    const files: PackageFiles = new Map();
    for (const entry of Object.values(zip.files)) {
      if (entry.dir || isClutter(entry.name)) {
        continue;
      }
      const name = wrapped ? entry.name.slice(entry.name.indexOf('/') + 1) : entry.name;
      if (entry.unsafeOriginalName !== entry.name || !isPlainPath(name)) {
        throw new PackageError('invalid_archive');
      }
      files.set(name, entry);
    }
    return { files, comment };
  } catch (error) {
    throw error instanceof PackageError ? error : new PackageError('invalid_archive');
  }
}

async function readText(entry: JSZip.JSZipObject, limit: number): Promise<string | null> {
  const { buffer } = await readZipEntry(entry, limit);
  return buffer?.toString('utf8') ?? null;
}

function readManifest(text: string) {
  try {
    return validateManifest(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Every package in `folder` and below it, or with `isExact` only the one in it. */
export async function findPackages(
  files: PackageFiles,
  folder = '',
  isExact = false,
): Promise<PluginChoice[]> {
  const suffix = `/${PLUGIN_MANIFEST_FILE}`;
  const choices: PluginChoice[] = [];
  const notices: PluginNotice[] = [];
  let found = 0;
  let left = MANIFESTS_BYTES;
  for (const [name, entry] of files) {
    if (name !== PLUGIN_MANIFEST_FILE && !name.endsWith(suffix)) {
      continue;
    }
    const place = name.slice(0, -suffix.length);
    const isBelow =
      (folder === '' || place.startsWith(`${folder}/`)) &&
      !place.split('/').includes('node_modules');
    if (place !== folder && (isExact || !isBelow)) {
      continue;
    }
    found += 1;
    const { buffer, bytesRead } = await readZipEntry(entry, left);
    if (!buffer) {
      throw new PackageError('plugin_too_large');
    }
    left -= bytesRead;
    const result = readManifest(buffer.toString('utf8'));
    if (result?.status === 'ok') {
      choices.push({ path: place, name: result.manifest.name });
      continue;
    }
    const reasons = result?.diagnostics ?? [
      { code: 'manifest_invalid_json', message: 'plugin.json is not valid JSON' },
    ];
    notices.push(...reasons.map(({ code, message }) => ({ code, message, location: name })));
  }
  if (choices.length > 0) {
    return choices.sort((a, b) => a.path.localeCompare(b.path));
  }
  /** Other tools have a `plugin.json` too, so several that do not fit say nothing useful. */
  throw found === 1
    ? new PackageError('plugin_invalid', { notices })
    : new PackageError('plugin_not_found');
}

/** The files a link stands for: one file, or everything in a folder. */
function followLink(files: PackageFiles, from: string, target: string): PackageFiles | null {
  const place = path.posix.join(path.posix.dirname(from), target);
  if (path.posix.isAbsolute(target) || place === '.' || place.startsWith('..')) {
    return null;
  }
  const file = files.get(place);
  if (file) {
    return new Map([[from, file]]);
  }
  const prefix = `${place.replace(/\/$/, '')}/`;
  const inside: PackageFiles = new Map();
  /** A folder that holds the link itself would never end. */
  if (from.startsWith(prefix)) {
    return null;
  }
  for (const [name, entry] of files) {
    if (name.startsWith(prefix)) {
      inside.set(`${from}/${name.slice(prefix.length)}`, entry);
    }
  }
  return inside.size > 0 ? inside : null;
}

/**
 * The files of one package. Links inside it become the files they lead to, so that nothing after
 * this has to follow one; any other link is left out and reported.
 */
export async function selectPackage(
  archive: PackageFiles,
  folder: string,
  { maxFiles }: Pick<PackageLimits, 'maxFiles'>,
): Promise<{ files: PackageFiles; notices: PluginNotice[] }> {
  const prefix = folder && `${folder}/`;
  const files: PackageFiles = new Map();
  for (const [name, entry] of archive) {
    if (name.startsWith(prefix)) {
      files.set(name.slice(prefix.length), entry);
    }
  }
  const notices: PluginNotice[] = [];
  for (let round = 0; round <= LINK_ROUNDS; round += 1) {
    const links = [...files].filter(([, entry]) => isLink(entry));
    for (const [name, entry] of links) {
      const target = await readText(entry, LINK_BYTES);
      files.delete(name);
      const followed = target && round < LINK_ROUNDS ? followLink(files, name, target) : null;
      if (!followed) {
        notices.push({
          code: 'link_skipped',
          message: 'A link that leads out of the package, to nothing or in a circle was left out',
          location: name,
        });
        continue;
      }
      for (const [place, file] of followed) {
        files.set(place, file);
      }
      if (files.size > maxFiles) {
        throw new PackageError('plugin_too_large');
      }
    }
  }
  return { files, notices };
}

export interface UnpackedPackage {
  /** Of paths, contents and execute bits. The same files always give the same one. */
  checksum: string;
  /** The same for everything that is not Markdown: what a program of the package may consist of. */
  programs: string;
  size: number;
}

function digest(lines: string[]): string {
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

/** Writes the package into an empty folder. Nothing in it is run. */
export async function unpackPackage(
  files: PackageFiles,
  directory: string,
  { maxUnpackedBytes }: Pick<PackageLimits, 'maxUnpackedBytes'>,
  filters?: FiltersConfig,
): Promise<UnpackedPackage> {
  let size = 0;
  const lines: string[] = [];
  const programs: string[] = [];
  const write = async (name: string, entry: JSZip.JSZipObject): Promise<void> => {
    if (name.length > PATH_LENGTH || name.split('/').some(isLongName)) {
      throw new PackageError('plugin_invalid', {
        notices: [{ code: 'path_invalid', message: 'This file name is too long', location: name }],
      });
    }
    const { buffer } = await readZipEntry(entry, maxUnpackedBytes - size);
    size += buffer?.length ?? 0;
    if (!buffer || size > maxUnpackedBytes) {
      throw new PackageError('plugin_too_large');
    }
    assertSkillFileContentAllowed(filters, {
      buffer,
      originalName: path.posix.basename(name),
      relativePath: name,
    });
    const target = path.join(directory, ...name.split('/'));
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    /** `wx`: two names that are one file on this disk are an error, not a silent choice. */
    await fs.promises.writeFile(target, buffer, {
      flag: 'wx',
      mode: isProgram(entry) ? 0o700 : 0o600,
    });
    const hash = createHash('sha256').update(buffer).digest('hex');
    const line = `${JSON.stringify(name)} ${isProgram(entry) ? 'x' : '-'} ${hash}`;
    lines.push(line);
    if (!name.toLowerCase().endsWith('.md')) {
      programs.push(line);
    }
  };
  const limit = createConcurrencyLimiter(WRITERS);
  const results = await Promise.allSettled(
    [...files].map(([name, entry]) => limit(() => write(name, entry))),
  );
  /** Only once every writer has ended, so that the caller can delete the folder. */
  for (const result of results) {
    if (result.status === 'rejected') {
      throw (result.reason as NodeJS.ErrnoException).code === 'EEXIST'
        ? new PackageError('invalid_archive')
        : result.reason;
    }
  }
  return { checksum: digest(lines), programs: digest(programs), size };
}

/** One archive with only the files of the package. Files stay compressed as they are. */
export async function packPackage(files: PackageFiles): Promise<Buffer> {
  const zip = new JSZip();
  zip.files = Object.fromEntries(files);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', platform: 'UNIX' });
}

/** Reads one text file from a packed package. */
export async function readPackedFile(
  archive: Buffer,
  name: string,
  limit: number,
): Promise<string | null> {
  const zip = await JSZip.loadAsync(archive);
  const entry = zip.file(name);
  return entry ? readText(entry, limit) : null;
}
