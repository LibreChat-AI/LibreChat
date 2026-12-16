import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { request } from 'librechat-data-provider';
import { useForm, FormProvider } from 'react-hook-form';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within, fireEvent, act } from '@testing-library/react';
import type {
  TPrompt,
  TPromptGroup,
  TResolvedLangfusePrompt,
  TPromptRevisionChoicesResponse,
} from 'librechat-data-provider';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import InstructionsPromptFields from '../InstructionsPromptFields';

let mockLangfuseEnabled = false;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
  useAuthContext: () => ({ user: { id: 'user-1', name: 'Ada' } }),
  usePromptContent: jest.requireActual('~/hooks/Prompts/usePromptContent').default,
}));

jest.mock('~/Providers/AgentPanelContext', () => ({
  useAgentPanelContext: () => ({
    agentsConfig: { linkedInstructions: { langfuse: { enabled: mockLangfuseEnabled } } },
  }),
}));

const previewLabel = 'com_agents_instructions_prompt_preview';

const nativeGroup: TPromptGroup = {
  _id: 'group1',
  name: 'Support triage',
  author: 'user-1',
  authorName: 'Ada',
  source: 'native',
  productionPrompt: { prompt: 'Production text for {{current_user}}' },
};

const langfuseGroup: TPromptGroup = {
  _id: 'group2',
  name: 'Langfuse triage',
  author: 'user-1',
  authorName: 'Ada',
  source: 'langfuse',
  productionPrompt: null,
};

const nativeRevisions: TPromptRevisionChoicesResponse = {
  source: 'native',
  groupId: 'group1',
  revisions: [
    { source: 'native', promptId: 'p2', version: 2, isProduction: true },
    { source: 'native', promptId: 'p1', version: 1, isProduction: false },
  ],
};

const langfuseRevisions: TPromptRevisionChoicesResponse = {
  source: 'langfuse',
  groupId: 'group2',
  revisions: [
    { source: 'langfuse', version: 5 },
    { source: 'langfuse', version: 4 },
  ],
};

const prompt = (_id: string, text: string): TPrompt => ({
  _id,
  groupId: 'group1',
  author: 'user-1',
  prompt: text,
  type: 'text',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const langfuseResolved = (version: number, text: string): TResolvedLangfusePrompt => ({
  source: 'langfuse',
  groupId: 'group2',
  prompt: text,
  type: 'text',
  version,
  labels: version === 5 ? ['production'] : [],
});

/** Routes each GET by URL, so a test can assert on the exact request a preview makes. */
let getSpy: jest.SpyInstance;

type Route = (url: string) => Promise<unknown> | undefined;

function routeRequests(groups: TPromptGroup[], override?: Route) {
  getSpy = jest.spyOn(request, 'get').mockImplementation((url: string) => {
    const overridden = override?.(url);
    if (overridden != null) {
      return overridden;
    }
    if (url.endsWith('/api/prompts/all')) {
      return Promise.resolve(groups);
    }
    if (url.endsWith('/groups/group1/revisions')) {
      return Promise.resolve(nativeRevisions);
    }
    if (url.endsWith('/groups/group2/revisions')) {
      return Promise.resolve(langfuseRevisions);
    }
    if (url.includes('/api/prompts?groupId=group1')) {
      return Promise.resolve([
        prompt('p2', 'Production text for {{current_user}}'),
        prompt('p1', 'Version one for {{current_user}}'),
      ]);
    }
    if (url.endsWith('/groups/group2/resolve?version=4')) {
      return Promise.resolve(langfuseResolved(4, 'Langfuse v4 text'));
    }
    if (url.endsWith('/groups/group2/resolve')) {
      return Promise.resolve({
        ...langfuseResolved(5, 'Langfuse production text'),
        sourceUrl: 'https://langfuse.example/prompts/triage',
      });
    }
    return Promise.reject(new Error(`unexpected request ${url}`));
  });
}

const requestedUrls = () => getSpy.mock.calls.map(([url]) => url as string);

function Harness({
  defaultInstructionsPrompt,
  onMethods,
}: {
  defaultInstructionsPrompt: AgentForm['instructionsPrompt'];
  onMethods?: (methods: UseFormReturn<AgentForm>) => void;
}) {
  const methods = useForm<AgentForm>({
    defaultValues: {
      instructionsSource: 'prompt',
      instructionsPrompt: defaultInstructionsPrompt,
    } as Partial<AgentForm>,
  });
  onMethods?.(methods);
  return (
    <FormProvider {...methods}>
      <InstructionsPromptFields />
    </FormProvider>
  );
}

function renderFields(
  defaultInstructionsPrompt: AgentForm['instructionsPrompt'],
  onMethods?: (methods: UseFormReturn<AgentForm>) => void,
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <Harness defaultInstructionsPrompt={defaultInstructionsPrompt} onMethods={onMethods} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const previewSlot = () => screen.findByRole('group', { name: 'com_ui_preview' });
const queryPreviewSlot = () => screen.queryByRole('group', { name: 'com_ui_preview' });

/** Waits for the slot to show `text`. The section remounts when the text reader takes over
 *  from the list-loading state, so the slot is looked up on each try. */
async function slotWith(text: string): Promise<HTMLElement> {
  let slot: HTMLElement | null = null;
  await waitFor(() => {
    slot = queryPreviewSlot();
    expect(slot).toHaveTextContent(text);
  });
  return slot as unknown as HTMLElement;
}

async function openPreview() {
  fireEvent.click(await screen.findByRole('button', { name: previewLabel }));
  return screen.findByRole('dialog');
}

const nativeLink = (selection: object = { type: 'production' }) =>
  ({ source: 'native', groupId: 'group1', selection }) as AgentForm['instructionsPrompt'];

beforeEach(() => {
  mockLangfuseEnabled = false;
});

afterEach(() => {
  getSpy.mockRestore();
});

describe('Instructions prompt preview slot', () => {
  it('shows a placeholder with no buttons before a prompt is picked', async () => {
    routeRequests([nativeGroup]);
    renderFields(null);

    const slot = await previewSlot();
    await waitFor(() =>
      expect(slot).toHaveTextContent('com_agents_instructions_prompt_preview_no_group'),
    );
    expect(within(slot).queryAllByRole('button')).toHaveLength(0);
  });

  it('shows a spinner in the card frame while the versions load', async () => {
    routeRequests([nativeGroup], (url) =>
      url.endsWith('/revisions') ? new Promise(() => {}) : undefined,
    );
    renderFields(nativeLink());

    const slot = await slotWith('com_ui_loading');
    expect(within(slot).queryAllByRole('button')).toHaveLength(0);
  });

  it('loads the selected revision as a raw template as soon as it is picked', async () => {
    routeRequests([nativeGroup]);
    renderFields(nativeLink({ type: 'exact', promptId: 'p1' }));

    const slot = await slotWith('Version one for');
    expect(slot).toHaveTextContent('{{current_user}}');
    expect(slot).not.toHaveTextContent('Ada');
    expect(within(slot).getByRole('button', { name: 'com_ui_copy_to_clipboard' })).toBeVisible();
    expect(within(slot).getByRole('button', { name: previewLabel })).toBeVisible();
  });

  it('follows an unsaved selection change', async () => {
    routeRequests([nativeGroup]);
    let methods: UseFormReturn<AgentForm> | undefined;
    renderFields(nativeLink(), (m) => {
      methods = m;
    });

    const slot = await slotWith('Production text for');
    await act(async () => {
      methods!.setValue('instructionsPrompt', nativeLink({ type: 'exact', promptId: 'p1' }));
    });

    await waitFor(() => expect(slot).toHaveTextContent('Version one for'));
  });

  it('reads native Production from the revision the version list marks, not the cached group', async () => {
    routeRequests([{ ...nativeGroup, productionPrompt: { prompt: 'Stale listing text' } }]);
    renderFields(nativeLink());

    const slot = await slotWith('Production text for');
    expect(slot).not.toHaveTextContent('Stale listing text');
    expect(requestedUrls().some((url) => url.includes('/api/prompts?groupId=group1'))).toBe(true);
  });

  it('resolves a pinned Langfuse version by that version', async () => {
    mockLangfuseEnabled = true;
    routeRequests([langfuseGroup]);
    renderFields({
      source: 'langfuse',
      groupId: 'group2',
      selection: { type: 'exact', version: 4 },
    });

    await slotWith('Langfuse v4 text');
    expect(requestedUrls()).toContain('/api/prompts/groups/group2/resolve?version=4');
  });

  it('shows a text-load error Retry can fix in the card, with Retry and no copy or expand', async () => {
    routeRequests([nativeGroup], (url) =>
      url.includes('/api/prompts?groupId=group1') ? Promise.reject(new Error('down')) : undefined,
    );
    renderFields(nativeLink({ type: 'exact', promptId: 'p1' }));

    await screen.findByRole('button', { name: 'com_ui_retry' });
    const slot = queryPreviewSlot()!;
    expect(within(slot).getAllByRole('button')).toHaveLength(1);
    expect(within(slot).queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('replaces the section with a warning for a blocked revision', async () => {
    routeRequests([nativeGroup], (url) =>
      url.includes('/api/prompts?groupId=group1')
        ? Promise.resolve([{ ...prompt('p1', 'Blocked'), contentFilterBlocked: true }])
        : undefined,
    );
    renderFields(nativeLink({ type: 'exact', promptId: 'p1' }));

    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent('com_ui_prompt_resolve_error_blocked');
    expect(note.className).toContain('status-warning');
    expect(queryPreviewSlot()).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });

  it('replaces the section with a warning when Langfuse blocks the text', async () => {
    mockLangfuseEnabled = true;
    const blocked = Object.assign(new Error('blocked'), {
      isAxiosError: true,
      response: { status: 400, data: { error: 'content_filter_block' } },
    });
    routeRequests([langfuseGroup], (url) =>
      url.endsWith('/groups/group2/resolve') ? Promise.reject(blocked) : undefined,
    );
    renderFields({ source: 'langfuse', groupId: 'group2', selection: { type: 'production' } });

    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent('com_ui_prompt_resolve_error_blocked');
    expect(queryPreviewSlot()).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });

  it('shows the versions load error in the placeholder, leaving Retry to the Version field', async () => {
    routeRequests([nativeGroup], (url) =>
      url.endsWith('/groups/group1/revisions') ? Promise.reject(new Error('down')) : undefined,
    );
    renderFields(nativeLink());

    const slot = await previewSlot();
    await waitFor(() =>
      expect(slot).toHaveTextContent('com_agents_instructions_prompt_preview_unavailable'),
    );
    expect(within(slot).queryAllByRole('button')).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: 'com_ui_retry' })).toHaveLength(1);
  });

  describe('link problems replace the section with a note', () => {
    it('restricted: a neutral note with the title and description', async () => {
      routeRequests([nativeGroup]);
      renderFields({ source: 'native', restricted: true } as AgentForm['instructionsPrompt']);

      const note = await screen.findByRole('note');
      expect(note).toHaveTextContent('com_agents_instructions_prompt_restricted_title');
      expect(note).toHaveTextContent('com_agents_instructions_prompt_restricted_description');
      expect(note.className).toContain('status-neutral');
      expect(queryPreviewSlot()).not.toBeInTheDocument();
    });

    it('Langfuse off: a warning with the disabled-source text', async () => {
      routeRequests([langfuseGroup]);
      renderFields({ source: 'langfuse', groupId: 'group2', selection: { type: 'production' } });

      const note = await screen.findByRole('note');
      expect(note).toHaveTextContent('com_agents_instructions_prompt_source_disabled');
      expect(note.className).toContain('status-warning');
      expect(screen.getAllByRole('note')).toHaveLength(1);
      expect(queryPreviewSlot()).not.toBeInTheDocument();
    });

    it('prompt not found: a warning, and no note under the Prompt field', async () => {
      routeRequests([{ ...nativeGroup, _id: 'group_other' }]);
      renderFields(nativeLink());

      const note = await screen.findByRole('note');
      expect(note).toHaveTextContent('com_agents_instructions_prompt_preview_not_found');
      expect(screen.getAllByRole('note')).toHaveLength(1);
      expect(queryPreviewSlot()).not.toBeInTheDocument();
    });

    it('version missing: a warning', async () => {
      routeRequests([nativeGroup]);
      renderFields(nativeLink({ type: 'exact', promptId: 'p_gone' }));

      const note = await screen.findByRole('note');
      expect(note).toHaveTextContent('com_agents_instructions_prompt_preview_version_missing');
      expect(note.className).toContain('status-warning');
      expect(queryPreviewSlot()).not.toBeInTheDocument();
    });
  });

  describe('expand', () => {
    it('opens the dialog with the same selection, read-only, with the Prompts link in the header', async () => {
      routeRequests([nativeGroup]);
      renderFields(nativeLink({ type: 'exact', promptId: 'p1' }));
      await slotWith('Version one for');

      const dialog = await openPreview();

      await waitFor(() => expect(dialog).toHaveTextContent('Version one for'));
      expect(dialog).toHaveTextContent('com_ui_version_var:{"0":"1"}');
      expect(screen.queryByRole('button', { name: 'com_ui_use_prompt' })).not.toBeInTheDocument();
      const link = within(dialog).getByRole('link', {
        name: 'com_agents_instructions_prompt_open',
      });
      expect(link).toHaveTextContent('com_ui_prompts');
      expect(link).toHaveAttribute('href', '/prompts/group1');
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    });

    it('labels Langfuse Production with its resolved version and shows the Langfuse link once, in the header', async () => {
      mockLangfuseEnabled = true;
      routeRequests([langfuseGroup]);
      renderFields({ source: 'langfuse', groupId: 'group2', selection: { type: 'production' } });
      await slotWith('Langfuse production text');

      const dialog = await openPreview();

      await waitFor(() => expect(dialog).toHaveTextContent('Langfuse production text'));
      expect(dialog).toHaveTextContent(
        'com_agents_instructions_prompt_production_version:{"0":"5"}',
      );
      const links = within(dialog).getAllByRole('link', {
        name: 'com_ui_prompt_open_in_langfuse',
      });
      expect(links).toHaveLength(1);
      expect(links[0]).toHaveTextContent('com_ui_langfuse');
      expect(links[0]).toHaveAttribute('href', 'https://langfuse.example/prompts/triage');
      expect(dialog).toHaveTextContent('com_ui_prompt_version');
    });

    /** Answers the first revision-list read and holds every later one open. */
    function holdReloads() {
      let reads = 0;
      routeRequests([nativeGroup], (url) => {
        if (!url.includes('/api/prompts?groupId=group1')) {
          return undefined;
        }
        reads += 1;
        return reads === 1
          ? Promise.resolve([prompt('p1', 'Version one for {{current_user}}')])
          : new Promise(() => {});
      });
    }

    it('keeps the inline text and the expand button while the dialog reloads the revision', async () => {
      holdReloads();
      renderFields(nativeLink({ type: 'exact', promptId: 'p1' }));
      const slot = await slotWith('Version one for');

      const dialog = await openPreview();

      await waitFor(() => expect(dialog).toHaveTextContent('com_ui_loading'));
      expect(dialog).not.toHaveTextContent('Version one for');
      expect(slot).toHaveTextContent('Version one for');
      expect(slot).not.toHaveTextContent('com_ui_loading');
      // The open modal hides the page behind it from the accessibility tree.
      expect(
        within(slot).getByRole('button', { name: previewLabel, hidden: true }),
      ).toBeInTheDocument();
    });

    it('returns focus to the expand button when the dialog closes during its reload', async () => {
      holdReloads();
      renderFields(nativeLink({ type: 'exact', promptId: 'p1' }));
      await slotWith('Version one for');

      const dialog = await openPreview();
      await waitFor(() => expect(dialog).toHaveTextContent('com_ui_loading'));
      fireEvent.keyDown(dialog, { key: 'Escape' });

      await waitFor(() => expect(screen.getByRole('button', { name: previewLabel })).toHaveFocus());
    });

    it('keeps focus in the preview when the dialog closes after its reload failed', async () => {
      let reads = 0;
      routeRequests([nativeGroup], (url) => {
        if (!url.includes('/api/prompts?groupId=group1')) {
          return undefined;
        }
        reads += 1;
        return reads === 1
          ? Promise.resolve([prompt('p1', 'Version one for {{current_user}}')])
          : Promise.reject(new Error('down'));
      });
      renderFields(nativeLink({ type: 'exact', promptId: 'p1' }));
      await slotWith('Version one for');

      const dialog = await openPreview();
      await waitFor(() =>
        expect(within(dialog).getByRole('button', { name: 'com_ui_retry' })).toBeVisible(),
      );
      fireEvent.keyDown(dialog, { key: 'Escape' });

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      const slot = queryPreviewSlot()!;
      expect(within(slot).queryByRole('button', { name: previewLabel })).not.toBeInTheDocument();
      await waitFor(() => expect(document.activeElement).not.toBe(document.body));
      expect(document.activeElement?.contains(slot)).toBe(true);
    });

    it('returns focus to the expand button when the dialog closes', async () => {
      routeRequests([nativeGroup]);
      renderFields(nativeLink({ type: 'exact', promptId: 'p1' }));
      await slotWith('Version one for');

      const dialog = await openPreview();
      fireEvent.keyDown(dialog, { key: 'Escape' });

      await waitFor(() => expect(screen.getByRole('button', { name: previewLabel })).toHaveFocus());
    });
  });
});
