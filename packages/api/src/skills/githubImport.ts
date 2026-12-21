import { z } from 'zod';
import JSZip from 'jszip';
import yauzl from 'yauzl';
import { SKILL_NAME_MAX_LENGTH } from 'librechat-data-provider';
import type { GitHubSkillChoices } from 'librechat-data-provider';
import type { AxiosInstance } from 'axios';
import type { ImportLimits } from './limits';
import { createSSRFSafeAgents } from '~/auth/agent';
import { parseSkillMarkdown } from './parse';
import { readZipEntry } from './archive';

const request = z.object({
  source: z.string().max(2048),
  selection: z
    .object({ path: z.string().max(4096), commit: z.string().regex(/^[a-f0-9]{40}$/) })
    .optional(),
});

type Source = {
  owner: string;
  repo: string;
  ref: string;
  folder: string;
  skill?: string;
};

export function parseGitHubSkillSource(input: string): Source | null {
  if (input.length > 2048) {
    return null;
  }
  const command = input.trim().replace(/^(?:npx\s+)?skills\s+add\s+/, '');
  const [source, flag, value, ...extra] = command.split(/\s+/);
  if (extra.length || (flag && (!['-s', '--skill'].includes(flag) || !value))) {
    return null;
  }
  const [location, suffix, ...rest] = source.split('@');
  const skill = suffix ?? value;
  if (rest.length || (suffix != null && flag) || (skill != null && !/^[\w.-]+$/.test(skill))) {
    return null;
  }
  const [owner, repository, tree, ref, ...folder] = location
    .replace(/^https:\/\/github\.com\//i, '')
    .replace(/\/$/, '')
    .split('/');
  const repo = repository?.replace(/\.git$/, '');
  if (
    !/^[a-z\d][a-z\d-]{0,38}$/i.test(owner) ||
    !repo ||
    !/^[\w.-]{1,100}$/.test(repo) ||
    (tree != null && (tree !== 'tree' || !ref)) ||
    [repo, ref ?? 'HEAD', ...folder].some(
      (part) => !/^[\w.-]+$/.test(part) || part === '.' || part === '..',
    )
  ) {
    return null;
  }
  return { owner, repo, ref: ref ?? 'HEAD', folder: folder.join('/'), skill };
}

function isLink(entry: JSZip.JSZipObject) {
  return (Number(entry.unixPermissions) & 0o170000) === 0o120000;
}

export type SkillRepoDownload = (path: string, limit: number, timeout: number) => Promise<Buffer>;

export function createSkillRepoDownload(client: Pick<AxiosInstance, 'get'>): SkillRepoDownload {
  const { httpsAgent } = createSSRFSafeAgents();
  return async (path, limit, timeout) => {
    const response = await client.get<Buffer>(`https://codeload.github.com/${path}`, {
      httpsAgent,
      proxy: false,
      maxRedirects: 0,
      decompress: false,
      maxContentLength: limit,
      responseType: 'arraybuffer',
      signal: AbortSignal.timeout(timeout),
    });
    return response.data;
  };
}

// Git writes the commit to the ZIP comment. Bound the directory before JSZip
// materializes it, allowing one directory entry per file in addition to files.
function inspect(buffer: Buffer, maxFiles: number): Promise<string> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error) {
        return reject(error);
      }
      const commit = String(zip.comment);
      if (zip.entryCount > 2 * maxFiles || !/^[a-f0-9]{40}$/.test(commit)) {
        zip.close();
        return reject(new Error('Invalid repository archive'));
      }
      let files = 0;
      const paths = new Set<string>();
      zip.on('error', reject);
      zip.on('end', () => resolve(commit));
      zip.on('entry', (entry: yauzl.Entry) => {
        const path = entry.fileName;
        if (
          (!path.endsWith('/') && ++files > maxFiles) ||
          paths.has(path) ||
          path.split('/').includes('.') ||
          path.includes('//')
        ) {
          zip.close();
          reject(new Error('Invalid repository entry'));
          return;
        }
        paths.add(path);
        zip.readEntry();
      });
      zip.readEntry();
    });
  });
}

type Result =
  | { error: string; status: number }
  | GitHubSkillChoices
  | { zip: JSZip; originalname: string };

export async function resolveGitHubSkill(
  body: unknown,
  limits: ImportLimits,
  download: SkillRepoDownload,
  timeout = 30_000,
): Promise<Result> {
  const input = request.safeParse(body);
  const source = input.success && parseGitHubSkillSource(input.data.source);
  if (!input.success || !source) {
    return { status: 400, error: 'invalid_skill_source' };
  }
  const { selection } = input.data;
  const { owner, repo, ref, folder, skill } = source;
  const archive = `${owner}/${repo}/zip/${selection?.commit ?? ref}`;
  let buffer: Buffer;
  try {
    buffer = await download(archive, limits.maxZipBytes, timeout);
  } catch {
    return { status: 502, error: 'skill_download_failed' };
  }
  try {
    const commit = await inspect(buffer, limits.maxEntries);
    if (selection && selection.commit !== commit) {
      return { status: 400, error: 'invalid_skill_source' };
    }
    const zip = await JSZip.loadAsync(buffer);
    const entries = Object.values(zip.files).filter((entry) => !entry.dir);
    const root = entries[0]?.name.split('/')[0] + '/';
    const choices: GitHubSkillChoices['choices'] = [];
    const folders = new Set<string>();
    let remaining = limits.maxContentInspectionBytes;
    for (const entry of entries) {
      if (!entry.name.startsWith(root) || entry.unsafeOriginalName !== entry.name) {
        return { status: 400, error: 'invalid_skill_archive' };
      }
      const relative = entry.name.slice(root.length);
      if (!/(^|\/)SKILL\.md$/i.test(relative) || isLink(entry)) {
        continue;
      }
      const path = relative.split('/').slice(0, -1).join('/');
      if (folders.has(path)) {
        return { status: 400, error: 'invalid_skill_archive' };
      }
      folders.add(path);
      if (
        (folder && path !== folder && !path.startsWith(folder + '/')) ||
        (selection && selection.path !== path)
      ) {
        continue;
      }
      const result = await readZipEntry(entry, Math.min(remaining, limits.maxSingleFileBytes));
      if (!result.buffer) {
        return { status: 400, error: 'invalid_skill_archive' };
      }
      remaining -= result.bytesRead;
      const name =
        parseSkillMarkdown(result.buffer.toString('utf8')).name || path.split('/').pop() || repo;
      if (name.length > SKILL_NAME_MAX_LENGTH || path.length > 4096) {
        continue;
      }
      if (!skill || skill === name || skill === path.split('/').pop()) {
        choices.push({ path, name });
      }
    }
    if (!choices.length) {
      return { status: 404, error: 'skill_not_found' };
    }
    if (choices.length > 1) {
      return { commit, choices };
    }
    const [{ path, name }] = choices;
    const prefix = root + (path ? path + '/' : '');
    // Scope the upload to the chosen folder, excluding nested skills. Keep
    // compressed entries intact for the upload handler's bounded stream reads.
    const files: JSZip['files'] = Object.create(null);
    for (const entry of entries) {
      if (!entry.name.startsWith(prefix)) {
        continue;
      }
      const relative = entry.name.slice(prefix.length);
      const repoPath = entry.name.slice(root.length);
      let parent = repoPath.lastIndexOf('/');
      while (parent > path.length && !folders.has(repoPath.slice(0, parent))) {
        parent = repoPath.lastIndexOf('/', parent - 1);
      }
      if (parent <= path.length) {
        // Never follow or store symlinks. Links outside this skill are irrelevant.
        if (isLink(entry)) {
          return { status: 400, error: 'invalid_skill_archive' };
        }
        files[relative] = entry;
      }
    }
    zip.files = files;
    return { zip, originalname: `${name}.zip` };
  } catch {
    return { status: 400, error: 'invalid_skill_archive' };
  }
}
