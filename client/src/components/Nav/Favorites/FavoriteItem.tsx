import React from 'react';
import { EModelEndpoint, getEndpointField, resolveLocalizedString } from 'librechat-data-provider';
import type { Agent, TModelSpec, TEndpointsConfig } from 'librechat-data-provider';
import type { FavoriteModel } from '~/store/favorites';
import SpecIcon from '~/components/Chat/Menus/Endpoints/components/SpecIcon';
import OfficialAgentIcon from '~/components/Agents/OfficialAgentIcon';
import UnpinButton from '~/components/Conversations/UnpinButton';
import MinimalIcon from '~/components/Endpoints/MinimalIcon';
import { getModelLabel, renderAgentAvatar } from '~/utils';
import { useLocale } from '~/Providers/LocaleContext';
import { useFavorites, useLocalize } from '~/hooks';

type Kwargs = {
  model?: string;
  agent_id?: string;
  assistant_id?: string;
  spec?: string | null;
};

type FavoriteItemBaseProps = {
  onRemoveFocus?: () => void;
  endpointsConfig?: TEndpointsConfig;
  /** Shortcuts an owning list handles for this row, declared here because this
   *  is the element that takes focus. */
  keyShortcuts?: string;
};

type AgentFavoriteProps = FavoriteItemBaseProps & {
  type: 'agent';
  item: Agent;
  onSelectEndpoint?: (endpoint?: EModelEndpoint | string | null, kwargs?: Kwargs) => void;
};

type ModelFavoriteProps = FavoriteItemBaseProps & {
  type: 'model';
  item: FavoriteModel;
  onSelectEndpoint?: (endpoint?: EModelEndpoint | string | null, kwargs?: Kwargs) => void;
  endpointsConfig?: TEndpointsConfig;
};

type SpecFavoriteProps = FavoriteItemBaseProps & {
  type: 'spec';
  item: TModelSpec;
  onSelectSpec?: (spec: TModelSpec) => void;
  /** Avatar of the agent the spec targets, used when the spec defines no icon of its own. */
  agentAvatarURL?: string;
};

type FavoriteItemProps = AgentFavoriteProps | ModelFavoriteProps | SpecFavoriteProps;

export default function FavoriteItem(props: FavoriteItemProps) {
  const { onRemoveFocus, keyShortcuts } = props;
  const localize = useLocalize();
  const lang = useLocale();
  const { removeFavoriteAgent, removeFavoriteModel, removeFavoriteSpec } = useFavorites();

  const handleSelect = () => {
    if (props.type === 'agent') {
      props.onSelectEndpoint?.(EModelEndpoint.agents, { agent_id: props.item.id });
    } else if (props.type === 'spec') {
      props.onSelectSpec?.(props.item);
    } else {
      props.onSelectEndpoint?.(props.item.endpoint, { model: props.item.model });
    }
  };

  const handleClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-testid="favorite-unpin-button"]')) {
      return;
    }
    handleSelect();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) {
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleSelect();
    }
  };

  const handleRemove = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (props.type === 'agent') {
      removeFavoriteAgent(props.item.id);
    } else if (props.type === 'spec') {
      removeFavoriteSpec(props.item.name);
    } else {
      removeFavoriteModel(props.item.model, props.item.endpoint);
    }
    requestAnimationFrame(() => {
      onRemoveFocus?.();
    });
  };

  const renderIcon = () => {
    if (props.type === 'agent') {
      return renderAgentAvatar(props.item, { size: 'icon', className: 'me-2' });
    }
    if (props.type === 'spec') {
      return (
        <div className="me-2 h-5 w-5">
          <SpecIcon
            currentSpec={props.item}
            endpointsConfig={props.endpointsConfig}
            agentAvatarURL={props.agentAvatarURL}
          />
        </div>
      );
    }
    return (
      <div className="me-2 h-5 w-5">
        <MinimalIcon
          endpoint={props.item.endpoint}
          endpointsConfig={props.endpointsConfig}
          model={props.item.model}
          size={20}
          isCreatedByUser={false}
        />
      </div>
    );
  };

  let name: string;
  let typeLabel: string;
  if (props.type === 'agent') {
    name = props.item.name ?? '';
    typeLabel = localize('com_ui_agent');
  } else if (props.type === 'spec') {
    name = resolveLocalizedString(props.item.label, lang, props.item.name) || props.item.name;
    typeLabel = localize('com_ui_model_spec');
  } else {
    const modelLabels = getEndpointField(props.endpointsConfig, props.item.endpoint, 'modelLabels');
    name = getModelLabel(modelLabels, props.item.model) ?? props.item.model;
    typeLabel = localize('com_ui_model');
  }
  const ariaLabel = `${name} (${typeLabel})`;

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-keyshortcuts={keyShortcuts}
      className="group text-text-primary hover:bg-surface-nav-hover focus-visible:ring-text-primary relative flex w-full cursor-pointer items-center justify-between rounded-lg p-2 text-sm outline-hidden focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset"
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      data-testid="favorite-item"
    >
      <div className="flex min-w-0 flex-1 items-center pe-6">
        {renderIcon()}
        {props.type === 'agent' && props.item.is_official === true ? (
          <>
            <span className="ms-0 min-w-0 truncate">{name}</span>
            <OfficialAgentIcon className="ms-1.5" />
            <span className="flex-1" aria-hidden="true" />
          </>
        ) : (
          <span className="min-w-0 flex-1 truncate">{name}</span>
        )}
      </div>

      {/* Inset by the same 4px the 28px control leaves above and below it in a
          36px row, which is also where a pinned chat keeps its last control, so
          the two row kinds line up. Clicks are swallowed here rather than
          reaching the row underneath. */}
      <div className="absolute inset-e-1 flex items-center" onClick={(e) => e.stopPropagation()}>
        <UnpinButton
          testId="favorite-unpin-button"
          onClick={handleRemove}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.stopPropagation();
            }
          }}
        />
      </div>
    </div>
  );
}
