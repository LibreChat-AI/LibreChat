import React from 'react';
import { ToastProvider } from '@librechat/client';
import { FormProvider, useForm } from 'react-hook-form';
import { render, screen } from '@testing-library/react';
import type { AgentForm } from '~/common';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import AgentConfig from '../AgentConfig';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAgentCapabilities: () => ({ contextEnabled: false }),
  useAgentCategories: () => ({
    categories: [
      { label: 'General', value: 'general' },
      { label: 'Research', value: 'research' },
    ],
  }),
}));

jest.mock('~/hooks/Endpoint', () => ({
  useProviderIcon: () => ({ provider: 'openai', imageURL: undefined }),
}));

jest.mock('~/Providers', () => ({
  useAgentPanelContext: () => ({
    setActivePanel: jest.fn(),
    endpointsConfig: {},
    agentsConfig: { capabilities: [] },
  }),
}));

jest.mock('~/components/Endpoints/ResolvedProviderIcon', () => ({
  ResolvedProviderIcon: () => null,
}));

jest.mock('../Tools/hooks', () => ({
  useAgentFileEntries: () => ({ contextFiles: [], knowledgeFiles: [], codeFiles: [] }),
}));

jest.mock('../Tools/ToolsSection', () => ({
  __esModule: true,
  default: () => <div data-testid="tools-section" />,
}));
jest.mock('../Instructions', () => ({
  __esModule: true,
  default: () => <div data-testid="instructions-section" />,
}));
jest.mock('../FileContext', () => ({
  __esModule: true,
  default: () => <div data-testid="file-context-section" />,
}));
jest.mock('../AgentAvatar', () => ({
  __esModule: true,
  default: () => <div data-testid="agent-avatar" />,
}));
jest.mock('../Starters', () => ({
  __esModule: true,
  default: () => <div data-testid="starters-section" />,
}));
jest.mock('../Advanced/AdvancedPanel', () => ({
  __esModule: true,
  default: () => <div data-testid="advanced-panel" />,
}));
jest.mock('../Version/VersionPanel', () => ({
  __esModule: true,
  default: () => <div data-testid="version-panel" />,
}));
jest.mock('../ModelSelect', () => ({
  __esModule: true,
  default: ({ id = 'provider', labelledBy }: { id?: string; labelledBy?: string }) => (
    <button
      type="button"
      id={id}
      aria-labelledby={labelledBy ? `${labelledBy} ${id}-value` : undefined}
    >
      <span id={`${id}-value`}>{'gpt-4o'}</span>
    </button>
  ),
}));

function renderConfig(workspace: boolean) {
  function Harness() {
    const methods = useForm<AgentForm>({
      defaultValues: {
        id: 'agent-1',
        name: 'Test Agent',
        description: '',
        provider: 'openai',
        model: 'gpt-4o',
        category: 'general',
        support_contact: { name: '', email: '' },
      } as Partial<AgentForm>,
    });

    return (
      <ToastProvider>
        <WorkspaceContext.Provider value={workspace}>
          <FormProvider {...methods}>
            <AgentConfig />
          </FormProvider>
        </WorkspaceContext.Provider>
      </ToastProvider>
    );
  }

  return render(<Harness />);
}

describe('AgentConfig accessible labels and groups', () => {
  it.each([
    ['side panel', false],
    ['workspace page', true],
  ])('associates every rendered label with a valid control in %s mode', (_mode, workspace) => {
    const { container } = renderConfig(workspace);

    const labels = Array.from(container.querySelectorAll('label'));
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      expect(label.control).not.toBeNull();
    }

    const modelButton = screen.getByRole('button', { name: 'com_ui_model gpt-4o' });
    expect(modelButton).toHaveAttribute('id', 'provider');

    const categoryTrigger = screen.getByRole('combobox', { name: 'com_ui_category' });
    expect(categoryTrigger).toHaveAttribute('id', 'category-selector');
    expect(categoryTrigger).toHaveAttribute('aria-required', 'true');
    const categoryLabel = container.querySelector(
      'label[for="category-selector"]',
    ) as HTMLLabelElement;
    expect(categoryLabel.control).toBe(categoryTrigger);

    const supportGroup = screen.getByRole('group', { name: 'com_ui_support_contact' });
    expect(supportGroup).toContainElement(screen.getByLabelText('com_ui_support_contact_name'));
    expect(supportGroup).toContainElement(screen.getByLabelText('com_ui_support_contact_email'));
  });
});
