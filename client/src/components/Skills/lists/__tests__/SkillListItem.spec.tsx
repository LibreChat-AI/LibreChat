import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { FileSources } from 'librechat-data-provider';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TSkillFile, TSkillSummary } from 'librechat-data-provider';
import SkillListItem from '../SkillListItem';

const mockListSkillFiles = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      listSkillFiles: (...args: unknown[]) => mockListSkillFiles(...args),
    },
  };
});

const NESTED_FILE_NAME = 'compliance-audit-checklist-2026-quarterly-verification-guide.md';

const baseSkill = (overrides: Partial<TSkillSummary> = {}): TSkillSummary =>
  ({
    _id: 'skill-1',
    name: 'benachrichtigungseinstellungen-enterprise-compliance-onboarding-v12',
    description: 'Compliance onboarding workflow',
    fileCount: 1,
    alwaysApply: false,
    ...overrides,
  }) as TSkillSummary;

const sampleFile = (): TSkillFile => ({
  _id: 'sf-1',
  skillId: 'skill-1',
  relativePath: `guides/${NESTED_FILE_NAME}`,
  file_id: 'f-1',
  filename: NESTED_FILE_NAME,
  filepath: `/uploads/guides/${NESTED_FILE_NAME}`,
  source: FileSources.local,
  mimeType: 'text/markdown',
  bytes: 1200,
  category: 'reference',
  isExecutable: false,
  author: 'u-1',
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:00:00.000Z',
});

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
}

describe('SkillListItem RTL chevron and overflow tooltips', () => {
  beforeEach(() => {
    mockListSkillFiles.mockReset().mockResolvedValue({
      files: [sampleFile()],
    });
  });

  it('mirrors collapsed chevron in RTL and keeps expanded chevron unrotated', () => {
    const queryClient = createQueryClient();
    const onToggleExpand = jest.fn();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SkillListItem
            skill={baseSkill()}
            isActive={false}
            isExpanded={false}
            activeFile={null}
            onToggleExpand={onToggleExpand}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const toggle = screen.getByRole('button', { name: /Toggle files for/i });
    const chevron = toggle.querySelector('svg');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(chevron).toHaveAttribute('aria-hidden', 'true');
    expect(chevron?.getAttribute('class')).toContain('-rotate-90');
    expect(chevron?.getAttribute('class')).toContain('rtl:rotate-90');
    expect(chevron?.getAttribute('class')).toContain('motion-reduce:transition-none');

    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SkillListItem
            skill={baseSkill()}
            isActive={false}
            isExpanded={true}
            activeFile={null}
            onToggleExpand={onToggleExpand}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(chevron?.getAttribute('class')).not.toContain('-rotate-90');
    expect(chevron?.getAttribute('class')).not.toContain('rtl:rotate-90');
    queryClient.clear();
  });

  it('sets dir=auto on skill rows and gates TooltipAnchor to overflow', async () => {
    jest.useFakeTimers();
    const queryClient = createQueryClient();
    const settle = (ms: number) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      });
    try {
      const skill = baseSkill();
      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <SkillListItem
              skill={skill}
              isActive={false}
              isExpanded={false}
              activeFile={null}
              onToggleExpand={jest.fn()}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      const skillSpan = screen.getByText(skill.name);
      expect(skillSpan).toHaveAttribute('dir', 'auto');
      const skillBtn = skillSpan.closest('button')!;

      // Unclipped skill label: silent on hover and keyboard focus.
      Object.defineProperty(skillSpan, 'clientWidth', { value: 200, configurable: true });
      Object.defineProperty(skillSpan, 'scrollWidth', { value: 200, configurable: true });
      fireEvent.mouseEnter(skillBtn);
      fireEvent.mouseMove(skillBtn, { screenX: 10, screenY: 10 });
      await settle(600);
      expect(screen.queryByRole('tooltip')).toBeNull();

      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => {
        skillBtn.focus();
      });
      await settle(100);
      expect(screen.queryByRole('tooltip')).toBeNull();

      // Clipped skill label: shows tooltip on hover.
      Object.defineProperty(skillSpan, 'clientWidth', { value: 100, configurable: true });
      Object.defineProperty(skillSpan, 'scrollWidth', { value: 360, configurable: true });
      fireEvent.mouseLeave(skillBtn);
      fireEvent.mouseEnter(skillBtn);
      fireEvent.mouseMove(skillBtn, { screenX: 25, screenY: 10 });
      await settle(600);
      expect(screen.getByRole('tooltip')).toHaveTextContent(skill.name);
    } finally {
      queryClient.clear();
      jest.useRealTimers();
    }
  });

  it('expands the real virtualized FixedSizeTree folder and gates nested file-row tooltips on hover and keyboard focus', async () => {
    const queryClient = createQueryClient();
    const settle = (ms: number) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      });
    try {
      const skill = baseSkill();
      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <SkillListItem
              skill={skill}
              isActive={false}
              isExpanded={true}
              activeFile={null}
              onToggleExpand={jest.fn()}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      // Wait for the mocked HTTP query so the real FixedSizeTree mounts the folder row.
      const folderBtn = await screen.findByRole('button', { name: 'guides' });
      expect(folderBtn).toHaveAttribute('aria-expanded', 'false');
      expect(folderBtn.style.position).toBe('absolute');
      expect(screen.queryByText(NESTED_FILE_NAME)).toBeNull();

      fireEvent.click(folderBtn);

      const fileSpan = await screen.findByText(NESTED_FILE_NAME);
      expect(folderBtn).toHaveAttribute('aria-expanded', 'true');
      expect(fileSpan).toHaveAttribute('dir', 'auto');
      const fileBtn = fileSpan.closest('button')!;
      expect(fileBtn.style.position).toBe('absolute');

      jest.useFakeTimers();

      // Unclipped nested file row: silent on hover and keyboard focus.
      Object.defineProperty(fileSpan, 'clientWidth', { value: 260, configurable: true });
      Object.defineProperty(fileSpan, 'scrollWidth', { value: 260, configurable: true });
      fireEvent.mouseEnter(fileBtn);
      fireEvent.mouseMove(fileBtn, { screenX: 40, screenY: 20 });
      await settle(600);
      expect(screen.queryByRole('tooltip')).toBeNull();

      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => {
        fileBtn.focus();
      });
      await settle(100);
      expect(screen.queryByRole('tooltip')).toBeNull();

      // Clipped nested file row: shows tooltip on keyboard focus and hover.
      Object.defineProperty(fileSpan, 'clientWidth', { value: 110, configurable: true });
      Object.defineProperty(fileSpan, 'scrollWidth', { value: 420, configurable: true });
      act(() => {
        fileBtn.blur();
      });
      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => {
        fileBtn.focus();
      });
      await settle(100);
      expect(screen.getByRole('tooltip')).toHaveTextContent(NESTED_FILE_NAME);
    } finally {
      queryClient.clear();
      jest.useRealTimers();
    }
  });
});
