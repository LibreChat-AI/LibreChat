import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TSkillFileContentResponse } from 'librechat-data-provider';
import File from '../File';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/Providers/ActivePanelContext', () => ({
  usePanelShown: () => false,
}));

jest.mock('../Preview', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <div data-testid="preview">{content}</div>,
}));

const mockRefetch = jest.fn();
let mockQuery: {
  data?: TSkillFileContentResponse | null;
  error?: unknown;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: jest.Mock;
};

jest.mock('~/data-provider', () => ({
  useGetSkillFileContentQuery: () => mockQuery,
}));

const loadedFile: TSkillFileContentResponse = {
  filename: 'notes.txt',
  relativePath: 'notes.txt',
  mimeType: 'text/plain',
  bytes: 20,
  isBinary: false,
  content: 'Loaded file contents',
};

describe('Skill File', () => {
  beforeEach(() => {
    mockRefetch.mockReset();
    mockQuery = {
      data: undefined,
      error: undefined,
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
    };
  });

  it('shows LoadError on first-load failure and retries with cancelRefetch false', () => {
    mockQuery = {
      data: undefined,
      error: { isAxiosError: true, response: { status: 503 } },
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch: mockRefetch,
    };

    render(<File skillId="s1" path="notes.txt" canEdit={false} onBack={jest.fn()} />);

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_skill_file_load_error');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(mockRefetch).toHaveBeenCalledWith({ cancelRefetch: false });
  });

  it('keeps an already-loaded file visible below the error card when a refresh fails', () => {
    mockQuery = {
      data: loadedFile,
      error: { isAxiosError: true, response: { status: 500 } },
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch: mockRefetch,
    };

    render(<File skillId="s1" path="notes.txt" canEdit={false} onBack={jest.fn()} />);

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_skill_file_load_error');
    expect(screen.getByText('Loaded file contents')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it.each([403, 404])('offers no Retry for HTTP %i file failures', (status) => {
    mockQuery = {
      data: loadedFile,
      error: { isAxiosError: true, response: { status } },
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch: mockRefetch,
    };

    render(<File skillId="s1" path="notes.txt" canEdit={false} onBack={jest.fn()} />);

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_skill_file_load_error');
    expect(screen.getByText('Loaded file contents')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });

  it('shows the unavailable-file notice without Retry when the query maps 403/404/410 to null data', () => {
    mockQuery = {
      data: null,
      error: null,
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
    };

    render(<File skillId="s1" path="notes.txt" canEdit={false} onBack={jest.fn()} />);

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_skill_file_load_error');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });
});
