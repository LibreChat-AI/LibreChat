import { useEffect, useRef } from 'react';
import { FormProvider } from 'react-hook-form';
import type { SaveState } from '~/components/Workspace/Page/Status';
import useCreatePromptForm from '~/components/Prompts/forms/useCreatePromptForm';
import { WorkspaceActions } from '~/components/Workspace/presentation';
import { SaveButton, SaveBar } from '~/components/Workspace/Page/Save';
import { Section } from '~/components/Workspace/Page/Section';
import Failed from '~/components/Workspace/Page/Failed';
import Status from '~/components/Workspace/Page/Status';
import Back from '~/components/Workspace/Page/Back';
import { useLocalize } from '~/hooks';
import Variables from './Variables';
import Settings from './Settings';
import Fields from './Fields';
import Body from './Body';

const FORM_ID = 'prompt-create-form';

/** The page that makes a prompt: the stored prompt's page without its history, read-only
 *  mode or menu, and with Create in place of Save. Once the prompt exists the page shows it. */
export default function PromptCreate({
  onLeave,
  onOpen,
}: {
  /** Returns to the prompts list. */
  onLeave: () => void;
  /** Called with the id of the prompt that has just been created. */
  onOpen: (id: string) => void;
}) {
  const localize = useLocalize();
  /* Back is allowed while the create is in flight; a prompt that lands after the page has been
     left must not pull the person back to it. */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const f = useCreatePromptForm({
    onSuccess: (id) => {
      if (mounted.current) {
        onOpen(id);
      }
    },
  });
  const { methods, isCreating, failed } = f;
  const heading = localize('com_ui_prompt_new');
  const dirty = methods.formState.isDirty && !isCreating;
  const name = methods.watch('name');

  /* The name is the first thing to type, so the page opens on it. */
  useEffect(() => {
    f.formRef.current?.querySelector<HTMLInputElement>('#prompt-name')?.focus();
  }, [f.formRef]);

  let state: SaveState = 'new';
  if (isCreating) {
    state = 'saving';
  } else if (failed) {
    state = 'failed';
  }

  return (
    <FormProvider {...methods}>
      <Back
        parent={localize('com_ui_prompts')}
        backLabel={localize('com_ui_back_to_prompts')}
        name={name.trim() || localize('com_ui_prompt_new')}
        unsaved={dirty}
        description={localize('com_ui_prompt_leave_desc')}
        onLeave={onLeave}
        onSaveAndLeave={f.saveThen}
      />
      <WorkspaceActions>
        {/* Not shown: Create and the messages carry it. It stays as the live region that tells
          a screen reader the prompt is being created or could not be. */}
        <Status state={state} className="sr-only" />
        <SaveButton
          label={localize('com_ui_create')}
          formId={FORM_ID}
          saving={isCreating}
          disabled={!f.canCreate}
        />
      </WorkspaceActions>
      {failed && <Failed formId={FORM_ID} onDismiss={f.dismissFailed} />}
      <div data-page-panes="">
        <form
          ref={f.formRef}
          id={FORM_ID}
          /* Fields validate through the form and say so beside their label; the browser's
             own bubble would cover that message. */
          noValidate={true}
          onSubmit={f.submit}
          aria-label={heading}
          data-page-form=""
        >
          {/* Off while the prompt is created: the page moves on once it lands, so an edit
             typed meanwhile would be lost. */}
          <fieldset disabled={isCreating} className="contents">
            <div data-page-columns="">
              <div data-page-main="">
                <Section title={localize('com_ui_prompt')} data-page-fill="">
                  <div className="mb-4">
                    <Fields readOnly={false} />
                  </div>
                  <div data-page-field="">
                    <Body readOnly={false} />
                  </div>
                </Section>
              </div>
              <div data-page-side="">
                <Settings readOnly={false} />
                <Variables />
              </div>
            </div>
          </fieldset>
        </form>
      </div>
      <SaveBar>
        <SaveButton
          label={localize('com_ui_create')}
          formId={FORM_ID}
          saving={isCreating}
          disabled={!f.canCreate}
          thumb={true}
        />
      </SaveBar>
    </FormProvider>
  );
}
