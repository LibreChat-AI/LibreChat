import { AppWindow, Atom, FileText, Workflow } from 'lucide-react';
import type { TArtifactKind } from 'librechat-data-provider';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks/useLocalize';

export const KINDS: Record<TArtifactKind, { label: TranslationKeys; icon: LucideIcon }> = {
  html: { label: 'com_ui_artifact_format_html', icon: AppWindow },
  react: { label: 'com_ui_artifact_format_react', icon: Atom },
  document: { label: 'com_ui_artifact_format_document', icon: FileText },
  diagram: { label: 'com_ui_artifact_format_diagram', icon: Workflow },
};
