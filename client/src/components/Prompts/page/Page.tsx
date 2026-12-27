import { useState } from 'react';
import { LockKeyhole } from 'lucide-react';
import { useAtom, useAtomValue } from 'jotai';
import { FormProvider } from 'react-hook-form';
import { PanelRightClose, PanelRightOpen } from 'lucide';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import {
  Alert,
  Button,
  Skeleton,
  MorphIcon,
  TooltipAnchor,
  useMediaQuery,
} from '@librechat/client';
import type { TPromptGroup } from 'librechat-data-provider';
import {
  WorkspaceActions,
  WorkspaceActionsContext,
  WorkspaceSearchContext,
  useWorkspace,
} from '~/components/Workspace/presentation';
import { LoadError, NotFound, useUnopened } from '~/components/Workspace/Page/Unopened';
import usePromptGroupPermissions from '~/hooks/Prompts/usePromptGroupPermissions';
import PromptResolvedBody from '~/components/Prompts/display/PromptResolvedBody';
import LangfusePromptMeta from '~/components/Prompts/display/LangfusePromptMeta';
import { SaveButton, SaveBar } from '~/components/Workspace/Page/Save';
import { Section } from '~/components/Workspace/Page/Section';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { NEW_PROMPT } from '~/components/Prompts/utils/links';
import { usePromptsHost } from '~/components/Prompts/host';
import ItemUsage from '~/components/Insights/Items/Item';
import Failed from '~/components/Workspace/Page/Failed';
import Status from '~/components/Workspace/Page/Status';
import Back from '~/components/Workspace/Page/Back';
import { useHasAccess, useLocalize } from '~/hooks';
import { useGetPromptGroup } from '~/data-provider';
import { promptHistoryOpenAtom } from './state';
import { ErrorCard } from '~/components/ui';
import Variables from './Variables';
import usePromptForm from './form';
import Settings from './Settings';
import Loading from './Loading';
import History from './History';
import Replace from './Replace';
import Create from './Create';
import Fields from './Fields';
import Menu from './Menu';
import Body from './Body';
import '~/components/Workspace/Page/page.css';
import './page.css';

interface PromptPageProps {
  /** The stored prompt group's id. */
  promptId: string;
  /** Returns to the prompts list. */
  onLeave: () => void;
  /** Called with the id of a prompt that has just been created, to show it in place of the
   *  empty page. */
  onOpen: (id: string) => void;
}

/** One page for a prompt: to create it, and to edit it. It is a form for whoever may edit and
 *  the same page, read-only and without Save, for whoever may not or when another service owns
 *  its content. */
export default function PromptPage({ promptId, onLeave, onOpen }: PromptPageProps) {
  const workspace = useWorkspace();
  const mobile = useDrawerViewport();
  const localize = useLocalize();
  const [search, setSearch] = useState<HTMLDivElement | null>(null);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  /* Where the pane fits: a page has the screen to itself, a route beside the sidebar has less. */
  const wide = useMediaQuery(workspace ? '(min-width: 64rem)' : '(min-width: 80rem)');
  const hasAccess = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });
  const isNew = promptId === NEW_PROMPT;
  const query = useGetPromptGroup(promptId, {
    enabled: hasAccess && promptId !== '' && !isNew,
  });
  const permissions = usePromptGroupPermissions(query.data);
  const unopened = useUnopened(query, promptId);

  const group = query.data;
  const readOnly = !permissions.canEdit || permissions.isExternal;
  const showHistory = !isNew && group != null && !readOnly;
  let history = 'none';
  if (showHistory) {
    history = wide ? 'beside' : 'inline';
  }
  const historyOpen = useAtomValue(promptHistoryOpenAtom);
  const historyState = historyOpen ? 'open' : 'closed';

  let content = (
    <PromptForm
      key={promptId}
      group={group as TPromptGroup}
      permissions={permissions}
      readOnly={readOnly}
      showHistory={showHistory}
      beside={history === 'beside'}
      onLeave={onLeave}
    />
  );
  if (isNew) {
    content = <Create key={NEW_PROMPT} onLeave={onLeave} onOpen={onOpen} />;
  } else if (!unopened.settled && (query.isLoading || permissions.isLoading)) {
    content = (
      <>
        <Back
          parent={localize('com_ui_prompts')}
          backLabel={localize('com_ui_back_to_prompts')}
          name={localize('com_ui_prompt')}
          unsaved={false}
          onLeave={onLeave}
          onSaveAndLeave={(leave) => leave()}
        />
        {/* As wide as the page's actions, so on a phone the row they take is there from the start. */}
        <WorkspaceActions>
          <Skeleton className="h-9 w-48 rounded-lg" aria-hidden="true" />
        </WorkspaceActions>
        <div data-page-panes="">
          <div data-page-form="">
            <Loading />
          </div>
        </div>
      </>
    );
  } else if (group == null || group._id == null) {
    /* A refresh that fails over a prompt already on screen keeps the editor and its edits. */
    content = (
      <>
        <Back
          parent={localize('com_ui_prompts')}
          backLabel={localize('com_ui_back_to_prompts')}
          name={localize(unopened.failed ? 'com_ui_prompt' : 'com_ui_prompt_not_found')}
          unsaved={false}
          onLeave={onLeave}
          onSaveAndLeave={(leave) => leave()}
        />
        {unopened.failed ? (
          <div data-page-banner="">
            <LoadError message={localize('com_ui_prompt_load_error')} retry={unopened.retry} />
          </div>
        ) : (
          <NotFound />
        )}
      </>
    );
  }

  if (workspace) {
    return (
      <div
        data-workspace-wide=""
        data-page=""
        data-prompt-page=""
        data-history={history}
        data-history-state={historyState}
      >
        {content}
      </div>
    );
  }

  /* Beside the sidebar there is no workspace bar, so the page carries one of its own and
     hands it to the same slots, which keeps every part of the header written once. */
  return (
    <WorkspaceSearchContext.Provider value={search}>
      <WorkspaceActionsContext.Provider value={actions}>
        <div
          data-page=""
          data-prompt-page=""
          data-history={history}
          data-history-state={historyState}
          className="bg-surface-primary-alt text-text-primary h-full"
        >
          <h1 className="sr-only">
            {localize(isNew ? 'com_ui_prompt_new' : 'com_ui_edit_prompt_page')}
          </h1>
          <header data-page-bar="" className="border-border-light border-b">
            {mobile && <OpenSidebar />}
            <div ref={setSearch} className="flex max-w-sm min-w-0 flex-1 items-center gap-2" />
            <div ref={setActions} className="ms-auto flex shrink-0 items-center gap-2" />
          </header>
          {content}
        </div>
      </WorkspaceActionsContext.Provider>
    </WorkspaceSearchContext.Provider>
  );
}

function PromptForm({
  group,
  permissions,
  readOnly,
  showHistory,
  beside,
  onLeave,
}: {
  group: TPromptGroup;
  permissions: ReturnType<typeof usePromptGroupPermissions>;
  readOnly: boolean;
  showHistory: boolean;
  /** Whether the history has a pane of its own; otherwise it is a section of the form. */
  beside: boolean;
  onLeave: () => void;
}) {
  const localize = useLocalize();
  const { alwaysMakeProd } = usePromptsHost();
  const f = usePromptForm({ group, permissions, alwaysMakeProd });
  const { formId, content, promptsQuery, prompts, selected, saving, failed, loadingText } = f;
  const { versionsFailed } = f;
  const { methods, isDirty, state } = f;
  const resolving = readOnly && (content.isLoading || content.error != null);
  const [historyOpen, setHistoryOpen] = useAtom(promptHistoryOpenAtom);
  const historyId = 'prompt-history-pane';
  const historyLabel = localize(
    historyOpen ? 'com_ui_prompt_version_history_hide' : 'com_ui_prompt_version_history_show',
  );
  /* Only where the history has a pane of its own; a narrow page keeps it in the form. */
  const historyToggle =
    showHistory && beside ? (
      <TooltipAnchor
        description={historyLabel}
        side="bottom"
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={historyLabel}
            aria-expanded={historyOpen}
            aria-controls={historyId}
            onClick={() => setHistoryOpen(!historyOpen)}
          >
            <MorphIcon icon={historyOpen ? PanelRightClose : PanelRightOpen} className="size-4" />
          </Button>
        }
      />
    ) : undefined;
  /* Read only, the settings are a couple of values: they follow the name instead of
     holding a column of their own, and the page is one column unless there is more. */
  const side = !readOnly || f.hasVariables || (showHistory && !beside);
  const heading = localize('com_ui_edit_prompt_page');
  const dirty = isDirty && !readOnly;
  const history = (
    <History
      group={group}
      prompts={prompts}
      loading={promptsQuery.isLoading}
      selectionIndex={f.selectionIndex}
      canEdit={permissions.canEdit}
      onSelect={f.onSelect}
      onDeploy={f.deployByHand}
    />
  );

  return (
    <FormProvider {...methods}>
      <Back
        parent={localize('com_ui_prompts')}
        backLabel={localize('com_ui_back_to_prompts')}
        name={group.name || localize('com_ui_prompt_new')}
        unsaved={dirty}
        description={localize('com_ui_prompt_leave_desc')}
        onLeave={onLeave}
        onSaveAndLeave={f.saveThen}
      />
      <WorkspaceActions>
        {/* Not shown: Save and the messages carry it. It stays as the live region that tells
          a screen reader the prompt is saving, saved or not saved. */}
        <Status state={state} className="sr-only" />
        <Menu
          group={group}
          /* The only version left goes with the prompt, so it is not offered on its own. */
          version={
            !readOnly && prompts.length > 1 && selected?._id != null
              ? {
                  id: selected._id,
                  number: prompts.length - f.selectionIndex,
                  live: selected._id === group.productionId,
                }
              : undefined
          }
          canDelete={permissions.canDelete && !permissions.isExternal}
          dirty={dirty}
          onDiscard={f.reset}
          onDeleted={onLeave}
          onVersionDeleted={() => {
            if (prompts.length <= 1) {
              onLeave();
              return;
            }
            f.setSelectionIndex(0);
          }}
        />
        {readOnly ? (
          <span className="text-text-secondary flex items-center gap-2 text-sm max-sm:hidden">
            <LockKeyhole className="size-4" aria-hidden="true" />
            {localize('com_agents_editor_view_only')}
          </span>
        ) : (
          <SaveButton
            label={localize('com_ui_save')}
            formId={formId}
            saving={saving}
            disabled={!isDirty || !f.valid}
          />
        )}
      </WorkspaceActions>
      {failed && <Failed formId={formId} onDismiss={f.dismissFailed} />}
      {permissions.isExternal && (
        <div data-page-banner="">
          <Alert variant="warning">
            <p role="note" className="text-sm">
              {localize('com_ui_prompt_langfuse_read_only', { 0: group.sourcePromptName ?? '' })}
            </p>
          </Alert>
        </div>
      )}
      <div data-page-panes="">
        <form
          ref={f.formRef}
          id={formId}
          /* Fields validate through the form and say so beside their label; the browser's
             own bubble would cover that message. */
          noValidate={true}
          onSubmit={f.submit}
          aria-label={heading}
          data-page-form=""
        >
          <div data-page-columns="" data-single={side ? undefined : ''}>
            <div data-page-main="">
              <Section title={localize('com_ui_prompt')} data-page-fill="">
                <div className="mb-4">
                  <Fields readOnly={readOnly} />
                  {group._id && <ItemUsage kind="prompt" itemId={group._id} />}
                  {readOnly && (
                    <div className="mt-2">
                      <Settings readOnly={true} bare={true} />
                    </div>
                  )}
                </div>
                <div data-page-field="">
                  {resolving && (
                    <PromptResolvedBody
                      mainText=""
                      isLoading={content.isLoading}
                      error={content.error}
                      onRetry={content.refetch}
                    />
                  )}
                  {!resolving && loadingText && (
                    <Skeleton className="min-h-40 flex-1 rounded-lg" aria-hidden="true" />
                  )}
                  {!resolving && !loadingText && versionsFailed && (
                    <ErrorCard
                      message={localize('com_ui_prompt_versions_load_error')}
                      action={{
                        label: localize('com_ui_retry'),
                        onClick: () => void promptsQuery.refetch(),
                      }}
                    />
                  )}
                  {!resolving && !loadingText && !versionsFailed && <Body readOnly={readOnly} />}
                </div>
              </Section>
              {content.resolved?.source === 'langfuse' && (
                <LangfusePromptMeta resolved={content.resolved} />
              )}
            </div>
            {side && (
              <div data-page-side="">
                {!readOnly && <Settings readOnly={false} action={historyToggle} />}
                <Variables />
                {showHistory && !beside && history}
              </div>
            )}
          </div>
        </form>
        {showHistory && beside && (
          <aside
            id={historyId}
            data-prompt-history=""
            aria-label={localize('com_ui_prompt_version_history')}
            /* Put away, it slides out of reach of the keyboard and screen readers too. */
            inert={!historyOpen ? '' : undefined}
          >
            {history}
          </aside>
        )}
      </div>
      {!readOnly && (
        <SaveBar>
          <SaveButton
            label={localize('com_ui_save')}
            formId={formId}
            saving={saving}
            disabled={!isDirty || !f.valid}
            thumb={true}
          />
        </SaveBar>
      )}
      <Replace open={f.replace.open} onConfirm={f.replace.confirm} onCancel={f.replace.cancel} />
    </FormProvider>
  );
}
