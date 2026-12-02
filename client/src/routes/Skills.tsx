import useWorkspacePresentation from '~/hooks/Nav/useWorkspacePresentation';
import SkillsView from '~/components/Skills/layouts/SkillsView';

/** The skill deep links, with the sidebar presentation the shell resolved. */
export default function Skills() {
  return <SkillsView workspace={useWorkspacePresentation()} />;
}
