import { useSearchParams } from 'react-router-dom';
import { SystemRoles } from 'librechat-data-provider';
import type { AutoSend } from '../buttons/AutoSendPrompt';
import { useWorkspace } from '~/components/Workspace/presentation';
import PromptPage from '~/components/Prompts/page/Page';
import { AdminSettings } from '~/components/Prompts';
import PromptSidePanel from './GroupSidePanel';
import { PanelFooter } from '~/components/ui';
import FilterPrompts from './FilterPrompts';
import { useAuthContext } from '~/hooks';

/** The prompts panel. The auto-send preference is app-wide, so the host passes it in. */
export default function PromptsAccordion({ autoSend }: { autoSend?: AutoSend }) {
  const { user } = useAuthContext();
  const workspace = useWorkspace();
  const [params, setParams] = useSearchParams();
  const selected = params.get('prompt');
  /* On a page a prompt opens in the section itself, so the list steps aside for it. */
  if (workspace && selected != null && selected !== '') {
    return <PromptPage key={selected} promptId={selected} onLeave={() => setParams({})} />;
  }
  return (
    <PromptSidePanel
      className={workspace ? 'space-y-2' : 'space-y-2 pt-2'}
      footer={
        user?.role === SystemRoles.ADMIN && !workspace ? (
          <PanelFooter>
            <AdminSettings />
          </PanelFooter>
        ) : null
      }
    >
      <FilterPrompts autoSend={autoSend} />
    </PromptSidePanel>
  );
}
