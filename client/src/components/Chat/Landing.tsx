import { useMemo, useCallback, useState, useEffect, useRef } from 'react';
import { HatGlasses } from 'lucide-react';
import { easings } from '@react-spring/web';
import { EModelEndpoint, resolveLocalizedString } from 'librechat-data-provider';
import { BirthdayIcon, TooltipAnchor, SplitText, useRemScale } from '@librechat/client';
import AgentContact, { resolveAgentContact } from '~/components/Agents/AgentContact';
import Description, { isHtmlDescription } from '~/components/ui/Description';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { useLocalize, useAuthContext, useGreeting } from '~/hooks';
import { getIconEndpoint, getEntity, getModelSpec } from '~/utils';
import { useChatContext, useAgentsMapContext } from '~/Providers';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import ConvoIcon from '~/components/Endpoints/ConvoIcon';
import { announceGreetingSettled } from './welcome';
import { insertUserName } from '~/utils/name';

const containerClassName =
  'relative flex h-full items-center justify-center rounded-full bg-presentation text-text-primary';

/** Stable references: fresh literals re-initialized SplitText's springs and
 * re-rendered every grapheme span on each Landing render. */
const greetingAnimationFrom = { opacity: 0, transform: 'translate3d(0,50px,0)' };
const greetingAnimationTo = { opacity: 1, transform: 'translate3d(0,0,0)' };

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
  const { data: startupConfig, isError: startupFailed } = useGetStartupConfig();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const { user } = useAuthContext();
  const localize = useLocalize();
  const remScale = useRemScale();
  const { isTemporary, lang } = useChatSettings();

  const [textHasMultipleLines, setTextHasMultipleLines] = useState(false);
  const [lineCount, setLineCount] = useState(1);
  const [contentHeight, setContentHeight] = useState(0);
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
    agent_id: conversation?.agent_id,
  });

  const modelSpec = useMemo(
    () => getModelSpec({ specName: conversation?.spec, startupConfig }),
    [conversation?.spec, startupConfig],
  );

  const brandedSpecLabel = modelSpec?.showOnLanding
    ? resolveLocalizedString(modelSpec.label, lang, modelSpec.name) || modelSpec.name
    : '';
  const brandedSpecDescription =
    modelSpec?.showOnLanding && modelSpec.description != null
      ? resolveLocalizedString(modelSpec.description, lang, '')
      : '';
  const isGreetingHeading = startupConfig?.interface?.landingHeading === 'greeting';
  /** `customWelcome` and `landingHeading` reach the client only with the authenticated startup
   * config, so the welcome waits for it instead of painting the defaults that answer replaces.
   * A failed request releases it, so the screen still greets. */
  const awaitingConfig = startupConfig == null && !startupFailed;
  /** Greeting mode drops the entity icon: the header selector already shows it. */
  const showIcon = isTemporary || (!awaitingConfig && !isGreetingHeading);
  const name = isTemporary || isGreetingHeading ? '' : (entity?.name ?? brandedSpecLabel);
  const description = isTemporary
    ? localize('com_ui_temporary_description')
    : ((entity?.description || brandedSpecDescription || conversation?.greeting) ?? '');
  const descriptionIsHTML = isHtmlDescription(description);
  const selectedAgent =
    isAgent && conversation?.agent_id != null ? agentsMap?.[conversation.agent_id] : undefined;

  const configuredWelcome = startupConfig?.interface?.customWelcome;
  /* A plain string is taken as written; a map with no usable entry counts as unset. */
  const customWelcome =
    typeof configuredWelcome === 'string'
      ? configuredWelcome
      : resolveLocalizedString(configuredWelcome, lang) || undefined;

  const scheduledGreeting = useGreeting(user?.name);

  /** The greeting animates a grapheme at a time; when the last one settles the
   * screen comes alive from that character (the composer takes focus, and a
   * welcome backdrop can answer) instead of the title simply stopping. Once per
   * visit: the title remounts when its text changes, such as an agent's name
   * arriving after the time-based greeting has settled, and the screen has
   * already come alive by then. */
  const settledAnnounced = useRef(false);
  const handleTitleSettled = useCallback(() => {
    if (settledAnnounced.current) {
      return;
    }
    const graphemes = contentRef.current?.querySelectorAll<HTMLElement>(
      '.split-parent .will-change-transform',
    );
    const lastGrapheme = graphemes?.[graphemes.length - 1];
    if (!lastGrapheme) {
      return;
    }
    settledAnnounced.current = true;
    const { left, top, width, height } = lastGrapheme.getBoundingClientRect();
    announceGreetingSettled(left + width / 2, top + height / 2);
  }, []);

  const handleLineCountChange = useCallback((count: number) => {
    setTextHasMultipleLines(count > 1);
    setLineCount(count);
  }, []);

  useEffect(() => {
    if (contentRef.current) {
      setContentHeight(contentRef.current.offsetHeight);
    }
  }, [lineCount, description, selectedAgent, remScale]);

  const getDynamicMargin = useMemo(() => {
    let margin = 'mb-0';

    if (lineCount > 2 || (description && description.length > 100)) {
      margin = 'mb-10';
    } else if (lineCount > 1 || (description && description.length > 0)) {
      margin = 'mb-6';
    } else if (textHasMultipleLines) {
      margin = 'mb-4';
    }

    if (contentHeight > 200) {
      margin = 'mb-16';
    } else if (contentHeight > 150) {
      margin = 'mb-12';
    }

    return margin;
  }, [lineCount, description, textHasMultipleLines, contentHeight]);

  /* A welcome that was only the placeholder, with no name to fill it, leaves the default. */
  const resolvedWelcome = customWelcome
    ? insertUserName(customWelcome, user?.name) || undefined
    : customWelcome;

  const defaultGreeting = awaitingConfig ? '' : scheduledGreeting;

  const greetingText = isTemporary
    ? localize('com_ui_temporary')
    : (resolvedWelcome ?? defaultGreeting);

  /** The space above the greeting never gets smaller than the header, which floats over it. The
   *  pane's own trailing spacer balances this one, so with room to spare the greeting and the
   *  composer sit centred. Over the centred composer the greeting overhangs its box by half its
   *  height, which the space above has to hold too. */
  return (
    <>
      {centerFormOnLanding && (
        <div
          aria-hidden="true"
          className="hidden shrink-0 grow basis-0 sm:block"
          style={{ minHeight: `calc(3.25rem + ${contentHeight / 2}px)` }}
        />
      )}
      <div
        className={`flex h-full w-full transform-gpu flex-col items-center justify-center pb-16 transition-all duration-200 before:min-h-[3.25rem] before:flex-1 before:content-[''] after:flex-1 after:content-[''] ${centerFormOnLanding ? 'max-h-full sm:max-h-0 sm:before:hidden sm:after:hidden' : 'max-h-full'} ${getDynamicMargin}`}
      >
        <div ref={contentRef} className="flex max-w-full min-w-0 flex-col items-center gap-0 p-2">
          <div
            className={`flex max-w-full min-w-0 ${textHasMultipleLines ? 'flex-col' : 'flex-col md:flex-row'} items-center justify-center gap-2`}
          >
            {showIcon && (
              <div
                className={`relative size-10 shrink-0 justify-center ${textHasMultipleLines ? 'mb-2' : ''}`}
              >
                <div className="avatar-stroke size-full rounded-full dark:after:shadow-none">
                  {isTemporary ? (
                    <div className={containerClassName}>
                      <HatGlasses className="text-text-primary h-2/3 w-2/3" aria-hidden="true" />
                    </div>
                  ) : (
                    <ConvoIcon
                      agentsMap={agentsMap}
                      conversation={conversation}
                      endpointsConfig={endpointsConfig}
                      context="landing"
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
            {name ? (
              <div className="flex max-w-full min-w-0 flex-col items-center gap-0 p-2">
                <SplitText
                  key={`split-text-${name}`}
                  as="h2"
                  text={name}
                  className={`${getTextSizeClass(name)} text-text-primary font-medium`}
                  delay={50}
                  textAlign="center"
                  animationFrom={greetingAnimationFrom}
                  animationTo={greetingAnimationTo}
                  easing={easings.easeOutCubic}
                  threshold={0}
                  rootMargin="0px"
                  onLineCountChange={handleLineCountChange}
                  onLetterAnimationComplete={handleTitleSettled}
                />
              </div>
            ) : (
              <SplitText
                key={`split-text-${greetingText}${user?.name ? '-user' : ''}`}
                as="h2"
                text={greetingText}
                className={`${getTextSizeClass(greetingText)} text-text-primary font-medium`}
                delay={50}
                textAlign="center"
                animationFrom={greetingAnimationFrom}
                animationTo={greetingAnimationTo}
                easing={easings.easeOutCubic}
                threshold={0}
                rootMargin="0px"
                onLineCountChange={handleLineCountChange}
                onLetterAnimationComplete={handleTitleSettled}
              />
            )}
          </div>
          <Description
            allowMedia
            description={description}
            viewer={{ name: user?.name }}
            className={
              descriptionIsHTML
                ? 'animate-fadeIn text-text-primary mt-4 flex max-w-full min-w-0 flex-wrap items-center justify-center gap-2 text-center text-sm font-normal wrap-anywhere sm:max-w-md [&_img]:inline-block [&_img]:h-4 [&_img]:w-4'
                : `animate-fadeIn mt-4 max-w-full min-w-0 text-center text-sm font-normal wrap-anywhere sm:max-w-md ${isTemporary ? 'text-text-secondary' : 'text-text-primary'}`
            }
          />
          {!isTemporary && resolveAgentContact(selectedAgent) != null && (
            <AgentContact
              agent={selectedAgent}
              className="animate-fadeIn mt-2 max-w-full min-w-0 justify-center text-center text-sm sm:max-w-md"
            />
          )}
        </div>
      </div>
    </>
  );
}
