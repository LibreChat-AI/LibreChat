import { renderHook } from '@testing-library/react';
import { DEFAULT_COMPOSER_RECENT_FILES } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import useRecentFiles from '../useRecentFiles';

let mockRecent: TFile[] | undefined;
let mockPreview: TFile[] | undefined;
let mockRecentEnabled: boolean | undefined;
let mockSearch: string;
let mockPreviewEnabled: boolean | undefined;
let mockLimit: number | undefined;
let mockComposerRecentFiles: number | undefined;

jest.mock('~/data-provider', () => ({
  useGetRecentFiles: (limit: number, config?: { enabled?: boolean }) => {
    mockLimit = limit;
    mockRecentEnabled = config?.enabled;
    return { data: mockRecent };
  },
  useFileCatalogPreview: (search: string, enabled: boolean) => {
    mockPreviewEnabled = enabled;
    mockSearch = search;
    return { data: { files: mockPreview } };
  },
  useGetStartupConfig: () => ({
    data: { interface: { composerRecentFiles: mockComposerRecentFiles } },
  }),
}));

jest.mock('~/hooks/Files/useAttachExisting', () => ({
  __esModule: true,
  default: () => jest.fn(),
}));

const file = (over: Partial<TFile>): TFile => ({ file_id: 'f', ...over }) as TFile;

const context = {
  files: new Map(),
  setFiles: jest.fn(),
  conversation: null,
};

const recent = (enabled = true, search = '') =>
  renderHook(() => useRecentFiles(enabled, context, search)).result.current;

describe('useRecentFiles', () => {
  beforeEach(() => {
    mockRecent = undefined;
    mockPreview = undefined;
    mockRecentEnabled = undefined;
    mockPreviewEnabled = undefined;
    mockLimit = undefined;
    mockComposerRecentFiles = undefined;
  });

  it('fetches the recent page only while the palette is open and unsearched', () => {
    recent(false);
    expect(mockRecentEnabled).toBe(false);
    expect(mockPreviewEnabled).toBe(false);

    recent(true);
    expect(mockRecentEnabled).toBe(true);
    expect(mockPreviewEnabled).toBe(false);
    expect(mockLimit).toBe(DEFAULT_COMPOSER_RECENT_FILES);
  });

  it('@scenario:recent requests the deployment-configured recent-files limit when set', () => {
    mockComposerRecentFiles = 12;
    recent(true);
    expect(mockLimit).toBe(12);
  });

  it('@scenario:preview requests the first catalog page for the search text', () => {
    recent(true, ' Report ');
    expect(mockSearch).toBe('report');
    expect(mockRecentEnabled).toBe(false);
    expect(mockPreviewEnabled).toBe(true);
  });

  it('lists nothing before the files have loaded', () => {
    expect(recent().files).toEqual([]);
  });

  it('returns the server-sorted recent page as-is when unsearched', () => {
    mockRecent = [
      file({ file_id: 'newest' }),
      file({ file_id: 'middle' }),
      file({ file_id: 'older' }),
    ];
    expect(recent().files.map((item) => item.file_id)).toEqual(['newest', 'middle', 'older']);
  });

  it('returns the server-filtered preview in catalog order', () => {
    mockPreview = [
      file({ file_id: 'a', filename: 'alpha.pdf' }),
      file({ file_id: 'b', filename: 'report-final.pdf' }),
      file({ file_id: 'c', filename: 'notes.txt' }),
    ];
    expect(recent(true, 'report').files.map((item) => item.file_id)).toEqual(['a', 'b', 'c']);
  });
});
