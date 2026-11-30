import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import SchedulePanel from '../SchedulePanel';

let mockQuery: Record<string, unknown> = {};
const mockRefetch = jest.fn();

const loaded = {
  schedules: [],
  limits: { maxPerUser: 10, minIntervalMinutes: 0, requireProject: false, mcpConsent: false },
};

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => true,
}));

jest.mock('~/data-provider', () => ({
  useSchedulesQuery: () => mockQuery,
}));

jest.mock('../useRunSync', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../useScheduleProjects', () => ({ useChatProjectNames: () => new Map() }));
jest.mock('../SchedulePage', () => ({
  __esModule: true,
  default: () => <input aria-label="schedule draft name" defaultValue="Draft" />,
}));

const renderPanel = () =>
  render(
    <MemoryRouter initialEntries={['/?schedule=new']}>
      <WorkspaceContext.Provider value={true}>
        <SchedulePanel />
      </WorkspaceContext.Provider>
    </MemoryRouter>,
  );

describe('SchedulePanel new schedule page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('keeps the draft editor when a background refresh fails with the list cached', () => {
    mockQuery = {
      data: loaded,
      dataUpdatedAt: 1,
      isLoading: false,
      isError: true,
      refetch: mockRefetch,
    };
    renderPanel();
    expect(screen.getByRole('textbox', { name: 'schedule draft name' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
  });

  it('shows the error with Retry when the first load failed', () => {
    mockQuery = {
      data: undefined,
      dataUpdatedAt: 0,
      isLoading: false,
      isError: true,
      refetch: mockRefetch,
    };
    renderPanel();
    expect(screen.queryByRole('textbox', { name: 'schedule draft name' })).toBeNull();
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
  });
});
