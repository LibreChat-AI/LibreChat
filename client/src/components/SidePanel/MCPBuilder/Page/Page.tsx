import { useRef, useState } from 'react';
import cloneDeep from 'lodash/cloneDeep';
import { FormProvider } from 'react-hook-form';
import type { MCPServerFormData } from '../MCPServerDialog/hooks/useMCPServerForm';
import type { SaveState } from '~/components/Workspace/Page/Status';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import type { MCPServerDefinition } from '~/hooks';
import ConnectionSection from '../MCPServerDialog/sections/ConnectionSection';
import { useMCPServerForm } from '../MCPServerDialog/hooks/useMCPServerForm';
import BasicInfoSection from '../MCPServerDialog/sections/BasicInfoSection';
import TransportSection from '../MCPServerDialog/sections/TransportSection';
import { WorkspaceActions } from '~/components/Workspace/presentation';
import { SaveButton, SaveBar } from '~/components/Workspace/Page/Save';
import { useSaveShortcut } from '~/components/Workspace/Page/guard';
import TrustSection from '../MCPServerDialog/sections/TrustSection';
import { useMCPShare } from '../MCPServerDialog/hooks/useMCPShare';
import AuthSection from '../MCPServerDialog/sections/AuthSection';
import { rebaseForm } from '~/components/Workspace/Page/rebase';
import { useOboLocked } from '../MCPServerDialog/MCPServerForm';
import RedirectDialog from '../MCPServerDialog/RedirectDialog';
import { Section } from '~/components/Workspace/Page/Section';
import ItemUsage from '~/components/Insights/Items/Item';
import Failed from '~/components/Workspace/Page/Failed';
import Status from '~/components/Workspace/Page/Status';
import { ErrorCard, LoadError } from '~/components/ui';
import Back from '~/components/Workspace/Page/Back';
import { useLocalize } from '~/hooks';
import Loading from './Loading';
import Menu from './Menu';
import '~/components/Workspace/Page/page.css';

interface MCPServerPageProps {
  /** A stored server's name, or `null` for one that is not stored yet. Any string can be a
   *  server's name, so creating is never told apart by a name. */
  serverName: string | null;
  /** Every server the viewer can see; the page looks its own up by name. */
  servers: MCPServerDefinition[];
  isLoading: boolean;
  /** Set when the server list could not be loaded, so a missing server proves nothing. */
  loadError?: LoadFailure | null;
  /** Returns to the servers list. */
  onLeave: () => void;
}

/** One page for an MCP server: to create it and to edit it. Only the full-page workspace
 *  shows it; beside the sidebar the same fields stay in a dialog. */
export default function MCPServerPage({
  serverName,
  servers,
  isLoading,
  loadError,
  onLeave,
}: MCPServerPageProps) {
  const localize = useLocalize();
  const isNew = serverName == null;
  const server = isNew
    ? undefined
    : servers.find((candidate) => candidate.serverName === serverName);

  let content = <ServerForm key={serverName ?? ''} server={server} onLeave={onLeave} />;
  if (!isNew && loadError) {
    content = (
      <>
        <Back
          parent={localize('com_ui_mcp_servers')}
          backLabel={localize('com_ui_mcp_back')}
          name={serverName}
          unsaved={false}
          onLeave={onLeave}
          onSaveAndLeave={(leave) => leave()}
        />
        <div data-page-banner="">
          <LoadError beside title={localize('com_ui_mcp_servers_load_error')} failure={loadError} />
        </div>
      </>
    );
  } else if (!isNew && isLoading) {
    content = (
      <div data-page-panes="">
        <div data-page-form="">
          <Loading />
        </div>
      </div>
    );
  } else if (!isNew && server == null) {
    content = (
      <>
        <Back
          parent={localize('com_ui_mcp_servers')}
          backLabel={localize('com_ui_mcp_back')}
          name={localize('com_ui_mcp_server_not_found')}
          unsaved={false}
          onLeave={onLeave}
          onSaveAndLeave={(leave) => leave()}
        />
        <div data-page-banner="">
          <ErrorCard
            message={localize('com_ui_mcp_server_not_found_description')}
            action={{ label: localize('com_ui_mcp_back'), onClick: onLeave }}
          />
        </div>
      </>
    );
  }

  return (
    <div data-workspace-wide="" data-page="">
      {content}
    </div>
  );
}

function ServerForm({ server, onLeave }: { server?: MCPServerDefinition; onLeave: () => void }) {
  const localize = useLocalize();
  const formRef = useRef<HTMLFormElement>(null);
  const afterSave = useRef<(() => void) | null>(null);
  const saved = useRef<() => void>(() => undefined);
  /** What the last save sent, so edits typed while it ran stay unsaved after it lands. */
  const submitted = useRef<MCPServerFormData | null>(null);
  const [createdServer, setCreatedServer] = useState<string | null>(null);
  /** Where to go once the redirect dialog of a new OAuth server closes: a move the save was
   *  asked for, kept past the submit that clears its queue, or back to the list. */
  const afterRedirect = useRef<() => void>(onLeave);
  const canShare = useMCPShare(server);

  const formHook = useMCPServerForm({
    server,
    onSuccess: (name, isOAuth) => {
      if (isOAuth) {
        afterRedirect.current = afterSave.current ?? onLeave;
        afterSave.current = null;
        setCreatedServer(name);
        return;
      }
      if (server == null) {
        /* A save asked for by a move away goes there; a plain Create returns to the list.
           The fields were locked while it was created, so nothing typed since is lost. */
        const next = afterSave.current ?? onLeave;
        afterSave.current = null;
        next();
        return;
      }
      saved.current();
    },
    onClose: onLeave,
  });
  const { methods, isEditMode, isSubmitting, isDeleting, failed, dismissFailed, onSubmit } =
    formHook;
  const {
    reset,
    watch,
    formState: { isDirty, isSubmitted, errors },
  } = methods;
  /* Stays on the page after a save: the secrets typed in are spent, so they are not kept. */
  saved.current = () => {
    const sent = submitted.current ?? methods.getValues();
    const kept = rebaseForm(methods, sent, {
      ...sent,
      auth: { ...sent.auth, api_key: '', oauth_client_secret: '' },
    });
    /* Edits made while the save ran are still unsaved; a queued close would lose them. */
    if (!kept) {
      afterSave.current?.();
    }
    afterSave.current = null;
  };
  const locked = useOboLocked(methods.control, isEditMode);
  const name = watch('title');
  const invalid = isSubmitted && Object.keys(errors).length > 0;
  const formId = 'mcp-server-form';
  const heading = localize(isEditMode ? 'com_ui_edit_mcp_server' : 'com_ui_add_mcp_server');

  useSaveShortcut(formRef, true, isSubmitting);

  let state: SaveState = 'saved';
  if (isSubmitting) {
    state = 'saving';
  } else if (failed) {
    state = 'failed';
  } else if (invalid) {
    state = 'invalid';
  } else if (isDirty) {
    state = 'unsaved';
  } else if (!isEditMode) {
    state = 'new';
  }
  const saveDisabled = !formHook.filled || (isEditMode && !isDirty);
  const creating = isSubmitting && !isEditMode;

  return (
    <FormProvider {...methods}>
      <Back
        parent={localize('com_ui_mcp_servers')}
        backLabel={localize('com_ui_mcp_back')}
        name={server?.config?.title || name || localize('com_ui_mcp_new')}
        unsaved={isDirty}
        description={localize('com_ui_mcp_leave_desc')}
        onLeave={onLeave}
        onSaveAndLeave={(leave) => {
          afterSave.current = leave;
          formRef.current?.requestSubmit();
        }}
      />
      <WorkspaceActions>
        {/* Not shown: Save and the messages carry it. It stays as the live region that tells
          a screen reader the server is saving, saved or not saved. */}
        <Status state={state} className="sr-only" />
        {server != null && (
          <Menu
            server={server}
            canShare={canShare}
            dirty={isDirty}
            deleting={isDeleting}
            onDiscard={() => reset()}
            onDelete={formHook.handleDelete}
          />
        )}
        <SaveButton
          label={localize(isEditMode ? 'com_ui_save' : 'com_ui_create')}
          formId={formId}
          saving={isSubmitting}
          disabled={saveDisabled}
        />
      </WorkspaceActions>
      {failed && <Failed formId={formId} onDismiss={dismissFailed} />}
      <div data-page-panes="">
        <form
          ref={formRef}
          id={formId}
          /* Fields validate through the form and say so beside their label; the browser's
             own bubble would cover that message. */
          noValidate={true}
          onSubmit={async (event) => {
            /* A save is already running: this submit sends nothing, so it must not replace
               the snapshot of what that save sent. */
            if (isSubmitting) {
              event.preventDefault();
              return;
            }
            /* A deep copy: `getValues` shares nested objects such as `auth` with the live
               form, so an auth edit made while this save runs would read as already sent. */
            submitted.current = cloneDeep(methods.getValues());
            await onSubmit(event);
            /* A queued close belongs to this attempt: once it failed or was rejected, a later
               plain Save must not leave the page. */
            afterSave.current = null;
          }}
          aria-label={heading}
          data-page-form=""
        >
          {/* A new server leaves the page once created, so an edit typed meanwhile would be lost. */}
          <fieldset disabled={creating} className="m-0 min-w-0 border-0 p-0">
            <div data-page-columns="">
              <div data-page-main="">
                <Section title={localize('com_ui_details')}>
                  <BasicInfoSection />
                </Section>
                {server && (
                  <ItemUsage kind="mcp" itemId={server.dbId ?? 'config:' + server.serverName} />
                )}
                <fieldset disabled={locked} className="m-0 min-w-0 border-0 p-0">
                  <Section title={localize('com_ui_mcp_connection')}>
                    <div className="flex flex-col gap-2">
                      <ConnectionSection />
                      <TransportSection />
                    </div>
                  </Section>
                </fieldset>
              </div>
              <div data-page-side="">
                <fieldset
                  disabled={locked}
                  className="m-0 flex min-w-0 flex-col gap-8 border-0 p-0"
                >
                  <Section title={localize('com_ui_authentication')}>
                    <AuthSection isEditMode={isEditMode} serverName={server?.serverName} />
                  </Section>
                  <Section title={localize('com_ui_mcp_trust')}>
                    <TrustSection />
                  </Section>
                </fieldset>
              </div>
            </div>
          </fieldset>
        </form>
      </div>
      <SaveBar>
        <SaveButton
          label={localize(isEditMode ? 'com_ui_save' : 'com_ui_create')}
          formId={formId}
          saving={isSubmitting}
          disabled={saveDisabled}
          thumb={true}
        />
      </SaveBar>
      <RedirectDialog serverName={createdServer} onClose={() => afterRedirect.current()} />
    </FormProvider>
  );
}
