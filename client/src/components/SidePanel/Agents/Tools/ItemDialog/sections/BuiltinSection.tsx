import { ExternalLink } from 'lucide-react';
import { Radio, Button } from '@librechat/client';
import { useFormContext, useWatch } from 'react-hook-form';
import {
  Tools,
  AuthType,
  MemoryScope,
  ArtifactModes,
  AgentCapabilities,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { AgentForm, ExtendedFile } from '~/common';
import type { BuiltinId } from '../../items/types';
import OrchestrationHub from '../../../Advanced/OrchestrationHub';
import { replaceOtherArtifacts } from '../../items/mutations';
import { useVerifyAgentToolAuth } from '~/data-provider';
import CodeBackground from '../../../Code/Background';
import CodeSettings from '../../../Code/Settings';
import SearchAction from '../../../Search/Action';
import FileContext from '../../../FileContext';
import FileSearch from '../../../FileSearch';
import CodeFiles from '../../../Code/Files';
import Group from '../../../Builder/Group';
import { useLocalize } from '~/hooks';

interface Props {
  builtinId: BuiltinId;
  agentId: string;
  contextFiles: Array<[string, ExtendedFile]>;
  knowledgeFiles: Array<[string, ExtendedFile]>;
  codeFiles: Array<[string, ExtendedFile]>;
  description?: string;
  onClose: () => void;
}

const ARTIFACTS_CUSTOM_DOCS_URL =
  'https://www.librechat.ai/docs/features/artifacts#custom-instructions';

const ARTIFACT_MODES: Array<{
  value: string;
  labelKey: TranslationKeys;
  infoKey?: TranslationKeys;
  docs?: { url: string; labelKey: TranslationKeys };
}> = [
  {
    value: ArtifactModes.DEFAULT,
    labelKey: 'com_ui_artifacts_mode_default',
    infoKey: 'com_ui_artifacts_mode_default_info',
  },
  {
    value: ArtifactModes.SHADCNUI,
    labelKey: 'com_ui_artifacts_mode_shadcn',
    infoKey: 'com_ui_artifacts_mode_shadcn_info',
  },
  {
    value: ArtifactModes.CUSTOM,
    labelKey: 'com_ui_artifacts_mode_custom',
    infoKey: 'com_ui_artifacts_mode_custom_info',
    docs: { url: ARTIFACTS_CUSTOM_DOCS_URL, labelKey: 'com_ui_artifacts_mode_custom_docs' },
  },
];

interface ArtifactsConfigProps {
  value: string;
  onChange: (next: ArtifactModes) => void;
}

/** Mode beside its choices; the active mode's explanation sits behind the heading's Info. */
function ArtifactsConfig({ value, onChange }: ArtifactsConfigProps) {
  const localize = useLocalize();
  const options = ARTIFACT_MODES.map((mode) => ({
    value: mode.value,
    label: localize(mode.labelKey),
  }));
  const active = ARTIFACT_MODES.find((mode) => mode.value === value);
  const radio = (
    <Radio
      size="sm"
      options={options}
      value={value}
      onChange={(next) => {
        if (
          next === ArtifactModes.DEFAULT ||
          next === ArtifactModes.SHADCNUI ||
          next === ArtifactModes.CUSTOM
        )
          onChange(next);
      }}
      aria-label={localize('com_ui_artifacts_mode')}
    />
  );

  return (
    <Group
      title={localize('com_ui_artifacts_mode')}
      info={active?.infoKey ? localize(active.infoKey) : undefined}
      action={radio}
    >
      {active?.docs ? (
        <a
          href={active.docs.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={localize(active.docs.labelKey)}
          className="text-text-primary hover:text-text-secondary inline-flex w-fit items-center gap-2 text-sm"
        >
          <ExternalLink className="size-4" aria-hidden="true" />
          {localize('com_ui_learn_more')}
        </a>
      ) : null}
    </Group>
  );
}

interface MemoryConfigProps {
  value: string;
  onChange: (next: MemoryScope) => void;
}

/** Where memories are kept. The chosen scope's consequence stays visible under the choice,
 *  since "this agent only" also hides the memories already saved. */
function MemoryConfig({ value, onChange }: MemoryConfigProps) {
  const localize = useLocalize();
  const scope = value === MemoryScope.agent ? MemoryScope.agent : MemoryScope.user;
  const title = localize('com_agents_memory_scope_title');

  return (
    <Group title={title}>
      <Radio
        fullWidth
        size="sm"
        aria-label={title}
        value={scope}
        onChange={(next) => onChange(next as MemoryScope)}
        options={[
          { value: MemoryScope.user, label: localize('com_agents_memory_scope_shared') },
          { value: MemoryScope.agent, label: localize('com_agents_memory_scope_agent') },
        ]}
      />
      <p className="text-text-secondary text-sm">
        {localize(
          scope === MemoryScope.agent
            ? 'com_agents_memory_scope_info'
            : 'com_agents_memory_scope_shared_info',
        )}
      </p>
    </Group>
  );
}

/** The keys sit in the dialog itself, which then ends in Revoke and Save; with nothing for
 *  the user to provide it ends in Done like every other capability. */
function WebSearchConfig({ onClose }: { onClose: () => void }) {
  const localize = useLocalize();
  const { data } = useVerifyAgentToolAuth({ toolId: Tools.web_search }, { retry: 1 });
  const userProvided = data?.authTypes?.some(([, type]) => type === AuthType.USER_PROVIDED);
  if (!userProvided) {
    return (
      <div className="flex">
        <Button type="button" className="ms-auto" onClick={onClose}>
          {localize('com_ui_done')}
        </Button>
      </div>
    );
  }
  return (
    <SearchAction
      onDone={onClose}
      authTypes={data?.authTypes}
      isToolAuthenticated={data?.authenticated}
      searchProvider={data?.searchProvider}
      scraperProvider={data?.scraperProvider}
      rerankerType={data?.rerankerType}
    />
  );
}

export default function BuiltinSection({
  builtinId,
  agentId,
  contextFiles,
  knowledgeFiles,
  codeFiles,
  description,
  onClose,
}: Props) {
  const localize = useLocalize();
  const { control, getValues, setValue } = useFormContext<AgentForm>();

  const artifactsValue = useWatch({ control, name: AgentCapabilities.artifacts }) ?? '';
  const memoryScope = (useWatch({ control, name: 'memory_scope' }) ?? MemoryScope.user) as string;

  let body: React.ReactNode = null;

  if (builtinId === 'subagents' || builtinId === 'subagent_graphs' || builtinId === 'handoffs') {
    body = <OrchestrationHub currentAgentId={agentId} tool={builtinId} />;
  } else if (builtinId === 'execute_code') {
    body = (
      <div className="flex flex-col gap-4">
        <CodeSettings />
        <CodeBackground />
        <CodeFiles agent_id={agentId} files={codeFiles} />
      </div>
    );
  } else if (builtinId === 'web_search') {
    body = <WebSearchConfig onClose={onClose} />;
  } else if (builtinId === 'file_search') {
    body = <FileSearch agent_id={agentId} files={knowledgeFiles} showHeader={false} />;
  } else if (builtinId === 'artifacts') {
    body = (
      <ArtifactsConfig
        value={artifactsValue}
        onChange={(value) => {
          const field = AgentCapabilities.artifacts;
          const { tools } = replaceOtherArtifacts(
            { type: 'builtin', field, value },
            { tools: getValues('tools') },
          );
          setValue(field, value, { shouldDirty: true });
          if (tools) {
            setValue('tools', tools, { shouldDirty: true });
          }
        }}
      />
    );
  } else if (builtinId === 'context') {
    body = <FileContext agent_id={agentId} files={contextFiles} showHeader={false} />;
  } else if (builtinId === 'memory') {
    body = (
      <MemoryConfig
        value={memoryScope}
        onChange={(next) => setValue('memory_scope', next, { shouldDirty: true })}
      />
    );
  }

  const localizedDescription =
    description &&
    builtinId !== 'artifacts' &&
    builtinId !== 'memory' &&
    builtinId !== 'subagents' &&
    builtinId !== 'subagent_graphs' &&
    builtinId !== 'handoffs'
      ? localize(description as TranslationKeys)
      : '';

  return (
    <div className="flex flex-col gap-5">
      {localizedDescription && (
        <p className="text-text-secondary text-sm leading-relaxed">{localizedDescription}</p>
      )}
      {body}
    </div>
  );
}
