import { useId } from 'react';
import { Radio, ChoiceCards } from '@librechat/client';
import { useFormContext, useWatch } from 'react-hook-form';
import { Ban, Bot, Layers, BookOpen, PencilLine } from 'lucide-react';
import {
  Tools,
  MemoryScope,
  MemoryAccess,
  ArtifactModes,
  AgentCapabilities,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { AgentForm, ExtendedFile } from '~/common';
import type { MemoryChoice } from '../../items/memory';
import type { BuiltinId } from '../../items/types';
import Choices, { useToolSecrets } from '~/components/Secrets/Choices';
import { getMemoryChoice, getMemoryFields } from '../../items/memory';
import OrchestrationHub from '../../../Advanced/OrchestrationHub';
import { replaceOtherArtifacts } from '../../items/mutations';
import { useVerifyAgentToolAuth } from '~/data-provider';
import CodingSecrets from '~/components/Secrets/Coding';
import CodeBackground from '../../../Code/Background';
import CodeSettings from '../../../Code/Settings';
import SearchAction from '../../../Search/Action';
import AutomationLimits from './AutomationLimits';
import FileContext from '../../../FileContext';
import FileSearch from '../../../FileSearch';
import CodeFiles from '../../../Code/Files';
import { useLocalize } from '~/hooks';

interface Props {
  builtinId: BuiltinId;
  agentId: string;
  contextFiles: Array<[string, ExtendedFile]>;
  knowledgeFiles: Array<[string, ExtendedFile]>;
  codeFiles: Array<[string, ExtendedFile]>;
  description?: string;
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

function ArtifactsConfig({ value, onChange }: ArtifactsConfigProps) {
  const localize = useLocalize();
  const options = ARTIFACT_MODES.map((mode) => ({
    value: mode.value,
    label: localize(mode.labelKey),
  }));
  const active = ARTIFACT_MODES.find((mode) => mode.value === value);

  return (
    <div className="flex flex-col gap-3">
      <span id="artifacts-mode-label" className="text-text-primary text-sm font-medium">
        {localize('com_ui_artifacts_mode')}
      </span>
      <Radio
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
        fullWidth
        aria-labelledby="artifacts-mode-label"
      />
      {active?.infoKey ? (
        <p className="text-text-secondary text-sm leading-relaxed">
          {localize(active.infoKey)}
          {active.docs ? (
            <>
              {' '}
              <a
                href={active.docs.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={localize(active.docs.labelKey)}
                className="text-link hover:text-link-hover underline"
              >
                {localize('com_ui_learn_more')}
              </a>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

function isMemoryChoice(value: string): value is MemoryChoice {
  return value === 'update' || value === MemoryAccess.read || value === MemoryAccess.none;
}

interface MemoryUseProps {
  value: MemoryChoice | undefined;
  onChange: (next: MemoryChoice) => void;
}

function MemoryUse({ value, onChange }: MemoryUseProps) {
  const localize = useLocalize();
  const titleId = useId();

  return (
    <div className="flex flex-col gap-3">
      <h3 id={titleId} className="text-text-primary text-sm font-medium">
        {localize('com_agents_memory_access_title')}
      </h3>
      {value == null && (
        <p className="text-text-secondary text-sm leading-relaxed">
          {localize('com_agents_memory_access_unset_info')}
        </p>
      )}
      <ChoiceCards
        aria-labelledby={titleId}
        value={value ?? ''}
        onChange={(next) => {
          if (isMemoryChoice(next)) onChange(next);
        }}
        options={[
          {
            value: 'update',
            label: localize('com_agents_memory_access_update'),
            description: localize('com_agents_memory_access_update_info'),
            icon: <PencilLine className="size-5" strokeWidth={1.5} />,
          },
          {
            value: MemoryAccess.read,
            label: localize('com_agents_memory_access_read'),
            description: localize('com_agents_memory_access_read_info'),
            icon: <BookOpen className="size-5" strokeWidth={1.5} />,
          },
          {
            value: MemoryAccess.none,
            label: localize('com_agents_memory_access_none'),
            description: localize('com_agents_memory_access_none_info'),
            icon: <Ban className="size-5" strokeWidth={1.5} />,
          },
        ]}
      />
    </div>
  );
}

interface MemoryPlaceProps {
  value: string;
  onChange: (next: MemoryScope) => void;
}

function MemoryPlace({ value, onChange }: MemoryPlaceProps) {
  const localize = useLocalize();
  const titleId = useId();

  return (
    <div className="flex flex-col gap-3">
      <h3 id={titleId} className="text-text-primary text-sm font-medium">
        {localize('com_agents_memory_scope_title')}
      </h3>
      <ChoiceCards
        aria-labelledby={titleId}
        value={value === MemoryScope.agent ? MemoryScope.agent : MemoryScope.user}
        onChange={(next) => onChange(next as MemoryScope)}
        options={[
          {
            value: MemoryScope.user,
            label: localize('com_agents_memory_scope_shared'),
            description: localize('com_agents_memory_scope_shared_info'),
            icon: <Layers className="size-5" strokeWidth={1.5} />,
          },
          {
            value: MemoryScope.agent,
            label: localize('com_agents_memory_scope_agent'),
            description: localize('com_agents_memory_scope_info'),
            icon: <Bot className="size-5" strokeWidth={1.5} />,
          },
        ]}
      />
    </div>
  );
}

function WebSearchConfig({ agentId, onUse }: { agentId: string; onUse: () => void }) {
  const { data } = useVerifyAgentToolAuth({ toolId: Tools.web_search }, { retry: 1 });
  /** With a secret of the agent, nobody's own keys are used. */
  const { isUsed } = useToolSecrets(agentId, Tools.web_search);
  return (
    <div className="flex flex-col gap-5">
      {!isUsed && (
        <SearchAction
          authTypes={data?.authTypes}
          isToolAuthenticated={data?.authenticated}
          searchProvider={data?.searchProvider}
          scraperProvider={data?.scraperProvider}
          rerankerType={data?.rerankerType}
        />
      )}
      <Choices agentId={agentId} toolKey={Tools.web_search} onUse={onUse} />
    </div>
  );
}

export default function BuiltinSection({
  builtinId,
  agentId,
  contextFiles,
  knowledgeFiles,
  codeFiles,
  description,
}: Props) {
  const localize = useLocalize();
  const { control, getValues, setValue } = useFormContext<AgentForm>();

  const artifactsValue = useWatch({ control, name: AgentCapabilities.artifacts }) ?? '';
  const memoryChoice = getMemoryChoice({
    memory: useWatch({ control, name: 'memory' }),
    memory_access: useWatch({ control, name: 'memory_access' }),
  });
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
        <CodingSecrets agentId={agentId} />
      </div>
    );
  } else if (builtinId === 'web_search') {
    body = (
      <WebSearchConfig
        agentId={agentId}
        onUse={() => setValue(AgentCapabilities.web_search, true, { shouldDirty: true })}
      />
    );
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
  } else if (builtinId === 'schedule') {
    body = <AutomationLimits capability={AgentCapabilities.schedule} />;
  } else if (builtinId === 'subscribe') {
    body = <AutomationLimits capability={AgentCapabilities.subscribe} />;
  } else if (builtinId === 'context') {
    body = <FileContext agent_id={agentId} files={contextFiles} showHeader={false} />;
  } else if (builtinId === 'memory') {
    body = (
      <>
        <MemoryUse
          value={memoryChoice}
          onChange={(next) => {
            const fields = getMemoryFields(next);
            setValue(AgentCapabilities.memory, fields.memory, { shouldDirty: true });
            setValue('memory_access', fields.memory_access, { shouldDirty: true });
          }}
        />
        {memoryChoice !== MemoryAccess.none && (
          <MemoryPlace
            value={memoryScope}
            onChange={(next) => setValue('memory_scope', next, { shouldDirty: true })}
          />
        )}
      </>
    );
  }

  /** The tool picker offers memory as a tool that saves; here an agent may also only read, or never. */
  const info = builtinId === 'memory' ? 'com_agents_memory_access_info' : description;
  const localizedDescription =
    info && builtinId !== 'subagents' && builtinId !== 'subagent_graphs' && builtinId !== 'handoffs'
      ? localize(info as TranslationKeys)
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
