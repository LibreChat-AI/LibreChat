import { useMemo, useCallback, useRef } from 'react';
import { HatGlasses } from 'lucide-react';
import { EModelEndpoint } from 'librechat-data-provider';
import { BirthdayIcon, TooltipAnchor, SplitText } from '@librechat/client';
import { useChatContext, useAgentsMapContext, useAssistantsMapContext } from '~/Providers';
import AgentContact, { resolveAgentContact } from '~/components/Agents/AgentContact';
import Description, { isHtmlDescription } from '~/components/ui/Description';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { getIconEndpoint, getEntity, getModelSpec } from '~/utils';
import { useLocalize, useAuthContext, useGreeting } from '~/hooks';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import ConvoIcon from '~/components/Endpoints/ConvoIcon';
import { announceGreetingSettled } from './welcome';

const containerClassName =
  'relative flex h-full items-center justify-center rounded-full bg-presentation text-text-primary';

const USER_NAME_TOKEN = /\{\{user\.name\}\}/g;

/** Stable references so SplitText does not restart its entrance across re-renders. */
const greetingAnimationFrom = { opacity: 0, transform: 'translate3d(0, 10px, 0)' };
const greetingAnimationTo = { opacity: 1, transform: 'translate3d(0, 0, 0)' };

/**
 * Resolves `interface.customWelcome`, replacing `{{user.name}}` with the
 * provided name. When no name is available, strips the placeholder and any
 * orphaned separator punctuation so raw template syntax never renders, falling
 * back to `fallback` if no readable text remains.
 */
export function resolveCustomWelcome(
  customWelcome: string | undefined,
  name?: string,
  fallback?: string,
): string | undefined {
  if (customWelcome == null) {
    return undefined;
  }

  const trimmedWelcome = customWelcome.trim();
  if (!trimmedWelcome) {
    return undefined;
  }

  USER_NAME_TOKEN.lastIndex = 0;
  if (!USER_NAME_TOKEN.test(trimmedWelcome)) {
    return trimmedWelcome;
  }

  const trimmedName = name?.trim();
  if (trimmedName) {
    USER_NAME_TOKEN.lastIndex = 0;
    return trimmedWelcome.replace(USER_NAME_TOKEN, () => trimmedName);
  }

  const stripped = trimmedWelcome
    .replace(/[,،、]\s*\{\{user\.name\}\}\s*[,،、]/gu, ' ')
    .replace(/[,،、;:]?\s*\{\{user\.name\}\}\s*(?=[!?.؟。]|$)/gu, '')
    .replace(/^\s*\{\{user\.name\}\}\s*[,،、;:\-–—]?\s*/gu, '')
    .replace(/[,،、]?\s*\{\{user\.name\}\}\s*/gu, ' ')
    .replace(/\s+([!?.؟。,،、;:])/gu, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (/[\p{L}\p{N}]/u.test(stripped)) {
    return stripped;
  }

  return fallback?.trim() || undefined;
}

function getTextSizeClass(text: string | undefined | null) {
  if (!text) {
    return 'text-xl sm:text-2xl';
  }

  if (text.length < 56) {
    return 'text-2xl sm:text-4xl';
  }

  if (text.length < 70) {
    return 'text-xl sm:text-2xl';
  }

  return 'text-lg sm:text-base';
}

export default function Landing({ centerFormOnLanding }: { centerFormOnLanding: boolean }) {
  const { conversation } = useChatContext();
  const agentsMap = useAgentsMapContext();
  const assistantMap = useAssistantsMapContext();
  const { data: startupConfig } = useGetStartupConfig();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const { user } = useAuthContext();
  const localize = useLocalize();
  const { isTemporary } = useChatSettings();

  const contentRef = useRef<HTMLDivElement>(null);

  const endpointType = useMemo(() => {
    let ep = conversation?.endpoint ?? '';
    if (ep === EModelEndpoint.azureOpenAI) {
      ep = EModelEndpoint.openAI;
    }
    return getIconEndpoint({
      endpointsConfig,
      iconURL: conversation?.iconURL,
      endpoint: ep,
    });
  }, [conversation?.endpoint, conversation?.iconURL, endpointsConfig]);

  const { entity, isAgent } = getEntity({
    endpoint: endpointType,
    agentsMap,
    assistantMap,
    agent_id: conversation?.agent_id,
    assistant_id: conversation?.assistant_id,
  });

  const modelSpec = useMemo(
    () => getModelSpec({ specName: conversation?.spec, startupConfig }),
    [conversation?.spec, startupConfig],
  );

  const brandedSpecLabel = modelSpec?.showOnLanding ? modelSpec.label : '';
  const brandedSpecDescription = (modelSpec?.showOnLanding && modelSpec.description) || '';
  const isGreetingHeading = startupConfig?.interface?.landingHeading === 'greeting';
  /** Greeting mode drops the entity icon: the header selector already shows it. */
  const showIcon = isTemporary || !isGreetingHeading;
  const name = isTemporary || isGreetingHeading ? '' : (entity?.name ?? brandedSpecLabel);
  const description = isTemporary
    ? localize('com_ui_temporary_description')
    : ((entity?.description || brandedSpecDescription || conversation?.greeting) ?? '');
  const descriptionIsHTML = isHtmlDescription(description);
  const selectedAgent =
    isAgent && conversation?.agent_id != null ? agentsMap?.[conversation.agent_id] : undefined;

  const customWelcome =
    typeof startupConfig?.interface?.customWelcome === 'string'
      ? startupConfig.interface.customWelcome
      : undefined;

  const trimmedName = user?.name?.trim() || undefined;
  const welcomeName = trimmedName ?? (user?.username?.trim() || undefined);
  const scheduledGreeting = useGreeting(trimmedName);

  /** When the greeting finishes settling, the screen comes alive from its final
   * segment (the composer takes focus, and a welcome backdrop can answer). Once
   * per visit: the title remounts when its text changes, such as an agent's name
   * arriving after the time-based greeting has settled, and the screen has
   * already come alive by then. */
  const settledAnnounced = useRef(false);
  const handleTitleSettled = useCallback(() => {
    if (settledAnnounced.current) {
      return;
    }
    const segments = contentRef.current?.querySelectorAll<HTMLElement>(
      '.split-parent [data-split-segment]',
    );
    const lastSegment = segments?.[segments.length - 1];
    if (!lastSegment) {
      return;
    }
    settledAnnounced.current = true;
    const { left, top, width, height } = lastSegment.getBoundingClientRect();
    announceGreetingSettled(left + width / 2, top + height / 2);
  }, []);

  const resolvedWelcome = resolveCustomWelcome(customWelcome, welcomeName, scheduledGreeting);

  const greetingText = isTemporary
    ? localize('com_ui_temporary')
    : (resolvedWelcome ?? scheduledGreeting);
  const headingText = name || greetingText;
  const hasHeading = headingText.length > 0;

  return (
    <div
      className={`flex w-full min-w-0 flex-col items-center justify-center pt-14 ${
        centerFormOnLanding ? 'h-full pb-16 sm:h-auto sm:pb-7' : 'h-full pb-16'
      }`}
    >
      <div
        ref={contentRef}
        className="flex max-w-full min-w-0 flex-col items-center gap-0 px-4 py-2 md:max-w-3xl xl:max-w-4xl"
      >
        <div
          className={`flex max-w-full min-w-0 flex-col items-center justify-center gap-2 md:flex-row ${
            showIcon ? 'min-h-20 md:min-h-11' : 'min-h-9 sm:min-h-11'
          }`}
        >
          {showIcon && hasHeading && (
            <div className="relative size-10 shrink-0 justify-center">
              <div className="avatar-stroke size-full rounded-full dark:after:shadow-none">
                {isTemporary ? (
                  <div className={containerClassName}>
                    <HatGlasses className="text-text-primary h-2/3 w-2/3" aria-hidden="true" />
                  </div>
                ) : (
                  <ConvoIcon
                    agentsMap={agentsMap}
                    assistantMap={assistantMap}
                    conversation={conversation}
                    endpointsConfig={endpointsConfig}
                    containerClassName={containerClassName}
                    context="landing"
                    className="text-text-primary h-2/3 w-2/3"
                    size={41}
                  />
                )}
              </div>
              {startupConfig?.showBirthdayIcon && (
                <TooltipAnchor
                  className="absolute inset-e-2 bottom-[1.6875rem]"
                  description={localize('com_ui_happy_birthday')}
                  aria-label={localize('com_ui_happy_birthday')}
                >
                  <BirthdayIcon />
                </TooltipAnchor>
              )}
            </div>
          )}
          {hasHeading && (
            <SplitText
              key={
                name
                  ? `split-text-${name}`
                  : `split-text-${greetingText}${welcomeName ? '-user' : ''}`
              }
              text={headingText}
              className={`${getTextSizeClass(headingText)} text-text-primary font-medium`}
              delay={25}
              textAlign="center"
              animationFrom={greetingAnimationFrom}
              animationTo={greetingAnimationTo}
              threshold={0}
              rootMargin="0px"
              onLetterAnimationComplete={handleTitleSettled}
            />
          )}
        </div>
        {description && (
          <div className="animate-in fade-in-0 mt-4 max-w-full min-w-0 duration-200 motion-reduce:animate-none sm:max-w-md">
            <Description
              allowMedia
              description={description}
              className={
                descriptionIsHTML
                  ? 'text-text-primary flex max-w-full min-w-0 flex-wrap items-center justify-center gap-2 text-center text-sm font-normal wrap-anywhere [&_img]:inline-block [&_img]:h-4 [&_img]:w-4'
                  : `max-w-full min-w-0 text-center text-sm font-normal wrap-anywhere ${isTemporary ? 'text-text-secondary' : 'text-text-primary'}`
              }
            />
          </div>
        )}
        {!isTemporary && resolveAgentContact(selectedAgent) != null && (
          <AgentContact
            agent={selectedAgent}
            className="animate-in fade-in-0 mt-2 max-w-full min-w-0 justify-center text-center text-sm duration-200 motion-reduce:animate-none sm:max-w-md"
          />
        )}
      </div>
    </div>
  );
}
