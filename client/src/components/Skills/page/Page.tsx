import { useState } from 'react';
import { LockKeyhole } from 'lucide-react';
import { FormProvider } from 'react-hook-form';
import { Alert, Skeleton } from '@librechat/client';
import { isUserEditableSkillSource } from 'librechat-data-provider';
import type { TSkill } from 'librechat-data-provider';
import {
  WorkspaceActions,
  WorkspaceActionsContext,
  WorkspaceSearchContext,
  useWorkspace,
} from '~/components/Workspace/presentation';
import { LoadError, NotFound, useUnopened } from '~/components/Workspace/Page/Unopened';
import { useLocalize, useClockFormat, useSkillPermissions } from '~/hooks';
import { SaveButton, SaveBar } from '~/components/Workspace/Page/Save';
import { Section } from '~/components/Workspace/Page/Section';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { NEW_SKILL } from '~/components/Skills/utils/links';
import ItemUsage from '~/components/Insights/Items/Item';
import Failed from '~/components/Workspace/Page/Failed';
import Status from '~/components/Workspace/Page/Status';
import Back from '~/components/Workspace/Page/Back';
import { useGetSkillQuery } from '~/data-provider';
import Suggestions from './Suggestions';
import useSkillForm from './form';
import Settings from './Settings';
import Details from './Details';
import Loading from './Loading';
import History from './History';
import Fields from './Fields';
import Files from './Files';
import Menu from './Menu';
import Body from './Body';
import File from './File';
import '~/components/Workspace/Page/page.css';

interface SkillPageProps {
  /** A stored skill's id, or `new` for one that is not stored yet. */
  skillId: string;
  /** Returns to the skills list. */
  onLeave: () => void;
  /** Called with the id of a skill that has just been created, to show it in place of the
   *  empty page. */
  onOpen: (id: string) => void;
}

/** One page for a skill: to read it, to edit it and to create it. It is a form for whoever
 *  may edit and the same page, read-only and without Save, for whoever may not. */
export default function SkillPage({ skillId, onLeave, onOpen }: SkillPageProps) {
  const workspace = useWorkspace();
  const mobile = useDrawerViewport();
  const localize = useLocalize();
  const [search, setSearch] = useState<HTMLDivElement | null>(null);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const isNew = skillId === NEW_SKILL;
  const query = useGetSkillQuery(isNew ? null : skillId);
  const permissions = useSkillPermissions(query.data);
  const unopened = useUnopened(query, skillId);

  let content = (
    <SkillForm
      key={isNew ? NEW_SKILL : skillId}
      skill={query.data}
      permissions={permissions}
      onLeave={onLeave}
      onOpen={onOpen}
      onRefetch={() => void query.refetch()}
    />
  );
  if (!isNew && !unopened.settled && (query.isLoading || permissions.isLoading)) {
    content = (
      <>
        <Back
          parent={localize('com_ui_skills')}
          backLabel={localize('com_ui_skill_back')}
          name={localize('com_ui_skill')}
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
  } else if (!isNew && !query.data) {
    /* A refresh that fails over a skill already on screen keeps the editor and its edits. */
    content = (
      <>
        <Back
          parent={localize('com_ui_skills')}
          backLabel={localize('com_ui_skill_back')}
          name={localize(unopened.failed ? 'com_ui_skill' : 'com_ui_skill_not_found')}
          unsaved={false}
          onLeave={onLeave}
          onSaveAndLeave={(leave) => leave()}
        />
        {unopened.failed ? (
          <div data-page-banner="">
            <LoadError message={localize('com_ui_skill_load_error')} retry={unopened.retry} />
          </div>
        ) : (
          <NotFound />
        )}
      </>
    );
  }

  if (workspace) {
    return (
      <div data-workspace-wide="" data-page="">
        {content}
      </div>
    );
  }

  /* Beside the sidebar there is no workspace bar, so the page carries one of its own and
     hands it to the same slots, which keeps every part of the header written once. */
  return (
    <WorkspaceSearchContext.Provider value={search}>
      <WorkspaceActionsContext.Provider value={actions}>
        <div data-page="" className="bg-surface-primary-alt text-text-primary h-full">
          <h1 className="sr-only">
            {localize(isNew ? 'com_ui_skill_create_title' : 'com_ui_skill_edit_title')}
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

function SkillForm({
  skill,
  permissions,
  onLeave,
  onOpen,
  onRefetch,
}: {
  skill?: TSkill;
  permissions: ReturnType<typeof useSkillPermissions>;
  onLeave: () => void;
  onOpen: (id: string) => void;
  onRefetch: () => void;
}) {
  const localize = useLocalize();
  const hour12 = useClockFormat();
  const workspace = useWorkspace();
  const f = useSkillForm({ skill, permissions, onOpen, onRefetch });
  const { formId, isNew, readOnly, openFile, saving, failed, warnings, saveLabel, saveDisabled } =
    f;
  const heading = localize(isNew ? 'com_ui_skill_create_title' : 'com_ui_skill_edit_title');

  return (
    <FormProvider {...f.methods}>
      <Back
        parent={localize('com_ui_skills')}
        backLabel={localize('com_ui_skill_back')}
        name={skill?.name || f.name || localize('com_ui_skill_new')}
        unsaved={f.isDirty}
        description={localize('com_ui_skill_leave_desc')}
        onLeave={onLeave}
        onSaveAndLeave={f.saveThen}
      />
      <WorkspaceActions>
        {/* Not shown: Save and the messages carry it. It stays as the live region that tells
          a screen reader the skill is saving, saved or not saved. */}
        <Status state={f.state} version={skill?.version} className="sr-only" />
        {skill != null && (
          <Menu
            skill={skill}
            canShare={f.canShare}
            canDelete={permissions.canDelete}
            dirty={f.isDirty && !readOnly}
            onDiscard={f.reset}
            onDeleted={onLeave}
          />
        )}
        {readOnly ? (
          <span className="text-text-secondary flex items-center gap-2 text-sm max-sm:hidden">
            <LockKeyhole className="size-4" aria-hidden="true" />
            {localize('com_agents_editor_view_only')}
          </span>
        ) : (
          <SaveButton label={saveLabel} formId={formId} saving={saving} disabled={saveDisabled} />
        )}
      </WorkspaceActions>
      {(failed || (warnings != null && warnings.length > 0)) && (
        <>
          {failed && <Failed formId={formId} onDismiss={f.dismissFailed} />}
          {warnings != null && warnings.length > 0 && (
            <div data-page-banner="">
              <Alert variant="warning">
                <div role="alert" className="flex flex-col gap-1">
                  <p className="font-semibold">{localize('com_ui_skill_warnings')}</p>
                  <ul className="ms-4 list-disc">
                    {warnings.map((warning) => (
                      <li key={`${warning.field}:${warning.code}`}>{warning.message}</li>
                    ))}
                  </ul>
                </div>
              </Alert>
            </div>
          )}
        </>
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
          <div data-page-columns="">
            <div data-page-main="">
              <Section title={localize('com_ui_skill')} data-page-fill="">
                <div className="mb-4">
                  <Fields readOnly={f.locked} />
                  {skill && <ItemUsage kind="skill" itemId={skill._id} />}
                </div>
                <div data-page-field="">
                  {/* A file opens in the instructions' place: the same wide, tall box, so
                    nothing else on the page moves, and the file list is the way back. */}
                  {openFile != null && skill != null ? (
                    <File
                      key={openFile}
                      skillId={skill._id}
                      path={openFile}
                      canEdit={permissions.canEdit && isUserEditableSkillSource(skill.source)}
                      onBack={() => f.setFile(null)}
                    />
                  ) : (
                    <Body skillId={skill?._id ?? ''} readOnly={f.locked} />
                  )}
                </div>
              </Section>
            </div>
            <div data-page-side="">
              <Settings skill={skill} readOnly={f.locked} />
              {/* Beside the sidebar its own tree already lists, opens and adds the files, so
                  the page keeps this section for full-page mode only. */}
              {skill != null && workspace && (
                <Files
                  skillId={skill._id}
                  active={openFile}
                  editable={permissions.canEdit && isUserEditableSkillSource(skill.source)}
                  onOpen={f.setFile}
                />
              )}
              {skill != null && <Details skill={skill} />}
              {/* Revisions keep earlier copies of the skill, which only its author may read. */}
              {skill != null && permissions.isOwner && !readOnly && (
                <>
                  <Suggestions skill={skill} hour12={hour12} />
                  <History skill={skill} hour12={hour12} />
                </>
              )}
            </div>
          </div>
        </form>
      </div>
      {!readOnly && (
        <SaveBar>
          <SaveButton
            label={saveLabel}
            formId={formId}
            saving={saving}
            disabled={saveDisabled}
            thumb={true}
          />
        </SaveBar>
      )}
    </FormProvider>
  );
}
