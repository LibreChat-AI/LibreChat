import InlinePromptsView from '~/components/Prompts/layouts/InlinePromptsView';
import useWorkspacePresentation from '~/hooks/Nav/useWorkspacePresentation';

/** The prompt deep link, with the sidebar presentation the shell resolved. */
export default function Prompts() {
  return <InlinePromptsView workspace={useWorkspacePresentation()} />;
}
