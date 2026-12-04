import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { FileSources } from 'librechat-data-provider';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { TSkillFile, TSkillSummary } from 'librechat-data-provider';
import SkillListItem from '../SkillListItem';

jest.mock(
  'react-vtree',
  () => ({
    FixedSizeTree: ({
      treeWalker,
      itemData,
      children: Node,
    }: {
      treeWalker: () => Generator<{ data: Record<string, unknown> }, void, unknown>;
      itemData: unknown;
      children: React.ComponentType<{
        data: Record<string, unknown>;
        isOpen: boolean;
        setOpen: (state: boolean) => Promise<void>;
        style?: React.CSSProperties;
        treeData?: unknown;
      }>;
    }) => {
      const items: Array<Record<string, unknown>> = [];
      const gen = treeWalker();
      for (let next = gen.next(); !next.done && next.value != null; next = gen.next()) {
        items.push(next.value.data);
      }
      return (
        <div>
          {items.map((data) => (
            <Node
              key={String(data.id)}
              data={data}
              isOpen={false}
              setOpen={async () => {}}
              treeData={itemData}
            />
          ))}
        </div>
      );
    },
  }),
  { virtual: true },
);

const mockNavigate = jest.fn();
let mockFiles: TSkillFile[] = [];

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('~/data-provider', () => ({
  useListSkillFilesQuery: () => ({ data: { files: mockFiles } }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));

const baseSkill = (overrides: Partial<TSkillSummary> = {}): TSkillSummary =>
  ({
    _id: 'skill-1',
    name: 'benachrichtigungseinstellungen-enterprise-compliance-onboarding-v12',
    description: 'Compliance onboarding workflow',
    fileCount: 1,
    alwaysApply: false,
    ...overrides,
  }) as TSkillSummary;

describe('SkillListItem RTL chevron and overflow tooltips', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFiles = [
      {
        _id: 'sf-1',
        skillId: 'skill-1',
        relativePath: 'guides/compliance-audit-checklist-2026-quarterly-verification-guide.md',
        file_id: 'f-1',
        filename: 'compliance-audit-checklist-2026-quarterly-verification-guide.md',
        filepath: '/uploads/guides/compliance-audit-checklist-2026-quarterly-verification-guide.md',
        source: FileSources.local,
        mimeType: 'text/markdown',
        bytes: 1200,
        category: 'reference',
        isExecutable: false,
        author: 'u-1',
        createdAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      },
    ];
  });

  it('mirrors collapsed chevron in RTL and keeps expanded chevron unrotated', () => {
    const onToggleExpand = jest.fn();
    const { rerender } = render(
      <MemoryRouter>
        <SkillListItem
          skill={baseSkill()}
          isActive={false}
          isExpanded={false}
          activeFile={null}
          onToggleExpand={onToggleExpand}
        />
      </MemoryRouter>,
    );

    const toggleButton = screen.getByRole('button', {
      name: /com_ui_skills_toggle_files/,
    });
    expect(toggleButton).toHaveAttribute('aria-expanded', 'false');
    const chevron = toggleButton.querySelector('svg');
    expect(chevron).toHaveAttribute('aria-hidden', 'true');
    expect(chevron?.getAttribute('class')).toContain('-rotate-90');
    expect(chevron?.getAttribute('class')).toContain('rtl:rotate-90');
    expect(chevron?.getAttribute('class')).toContain('motion-reduce:transition-none');

    rerender(
      <MemoryRouter>
        <SkillListItem
          skill={baseSkill()}
          isActive={false}
          isExpanded={true}
          activeFile={null}
          onToggleExpand={onToggleExpand}
        />
      </MemoryRouter>,
    );
    expect(toggleButton).toHaveAttribute('aria-expanded', 'true');
    expect(toggleButton.querySelector('svg')?.getAttribute('class')).not.toContain('rotate-90');
  });

  it('sets dir=auto on skill and file labels and shows TooltipAnchor only when overflowing', async () => {
    jest.useFakeTimers();
    const settle = (ms: number) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      });
    try {
      const skill = baseSkill();
      render(
        <MemoryRouter>
          <SkillListItem
            skill={skill}
            isActive={true}
            isExpanded={true}
            activeFile={null}
            onToggleExpand={jest.fn()}
          />
        </MemoryRouter>,
      );

      const skillSpan = screen.getByText(skill.name);
      expect(skillSpan).toHaveAttribute('dir', 'auto');
      expect(skillSpan).not.toHaveAttribute('title');

      const folderSpan = screen.getByText('guides');
      expect(folderSpan).toHaveAttribute('dir', 'auto');

      const skillButton = skillSpan.closest('button')!;
      // Unclipped: no tooltip on hover or focus.
      Object.defineProperty(skillSpan, 'clientWidth', { value: 200, configurable: true });
      Object.defineProperty(skillSpan, 'scrollWidth', { value: 200, configurable: true });
      fireEvent.mouseEnter(skillButton);
      fireEvent.mouseMove(skillButton, { screenX: 10, screenY: 10 });
      await settle(600);
      expect(screen.queryByRole('tooltip')).toBeNull();

      // Clipped: tooltip appears on hover and keyboard focus.
      Object.defineProperty(skillSpan, 'scrollWidth', { value: 420, configurable: true });
      fireEvent.mouseLeave(skillButton);
      fireEvent.mouseEnter(skillButton);
      fireEvent.mouseMove(skillButton, { screenX: 25, screenY: 10 });
      await settle(600);
      expect(screen.getByRole('tooltip')).toHaveTextContent(skill.name);

      fireEvent.mouseLeave(skillButton);
      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => {
        skillButton.focus();
      });
      await settle(100);
      expect(screen.getByRole('tooltip')).toHaveTextContent(skill.name);
    } finally {
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
    }
  });
});
