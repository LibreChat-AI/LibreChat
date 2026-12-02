import type { TSkillFile } from 'librechat-data-provider';

export interface TreeEntry {
  name: string;
  type: 'file' | 'folder';
  path: string;
  children?: TreeEntry[];
}

/** Build a nested tree from flat TSkillFile paths. Always includes SKILL.md. */
export function buildFileTree(files: TSkillFile[]): TreeEntry[] {
  const root: TreeEntry[] = [];
  const folderMap = new Map<string, TreeEntry>();

  root.push({ name: 'SKILL.md', type: 'file', path: 'SKILL.md' });

  const sorted = [...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  for (const file of sorted) {
    const segments = file.relativePath.split('/').filter(Boolean);
    if (segments.length === 0) {
      continue;
    }
    if (segments.length === 1) {
      root.push({ name: segments[0], type: 'file', path: file.relativePath });
    } else {
      let parentList = root;
      let parentPath = '';
      for (let i = 0; i < segments.length - 1; i++) {
        const folderName = segments[i];
        const folderPath = parentPath ? `${parentPath}/${folderName}` : folderName;
        let folder = folderMap.get(folderPath);
        if (!folder) {
          folder = { name: folderName, type: 'folder', path: folderPath, children: [] };
          folderMap.set(folderPath, folder);
          parentList.push(folder);
        }
        parentList = folder.children!;
        parentPath = folderPath;
      }
      parentList.push({
        name: segments[segments.length - 1],
        type: 'file',
        path: file.relativePath,
      });
    }
  }

  return root;
}
