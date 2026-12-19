import React from 'react';
import * as Ariakit from '@ariakit/react';
import { FileSpreadsheet, Mail, Video, CheckCircle2, XCircle } from 'lucide-react';
import { useBadgeRowContext } from '~/Providers';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export const IntegrationsMenuContent = ({
  onIntegrationConnected,
  menuStore,
}: {
  onIntegrationConnected?: () => void;
  menuStore?: any;
}) => {
  const localize = useLocalize();
  const { integrations } = useBadgeRowContext() ?? {};
  if (!integrations) {
    return null;
  }
  const { connectedSources, handleSourceClick, handleDisconnect } = integrations;

  const handleConnectionSuccess = async (sourceId: string) => {
    await handleSourceClick(sourceId);
    // Delay slightly to ensure state updates before closing
    setTimeout(() => {
      if (menuStore?.hide) {
        menuStore.hide();
      }
      if (onIntegrationConnected) {
        onIntegrationConnected();
      }
    }, 100);
  };

  const integrationsList = [
    { name: 'Gmail', icon: <Mail size={16} className="text-red-500" />, id: 'gmail' },
    {
      name: 'Google Sheets',
      icon: <FileSpreadsheet size={16} className="text-green-600" />,
      id: 'google-sheets',
    },
    {
      name: localize('com_ui_integration_youtube_channel'),
      icon: <Video size={16} className="text-red-600" />,
      id: 'youtube',
    },
  ];

  return (
    <div className="px-2 py-1.5">
      <div className="text-text-secondary mb-2 text-xs font-medium">
        {localize('com_ui_integration_options')}
      </div>

      {integrationsList.map((source, index) => {
        return (
          <React.Fragment key={source.id}>
            <Ariakit.MenuItem
              hideOnClick={false}
              onClick={async (event) => {
                event.preventDefault();
                event.stopPropagation();
                await handleConnectionSuccess(source.id);
              }}
              className={cn(
                'flex items-center justify-between rounded-lg px-2 py-2',
                'transition-colors outline-none',
                'text-text-primary cursor-pointer hover:bg-black/[0.075] data-[active-item]:bg-black/[0.075] dark:hover:bg-white/10 dark:data-[active-item]:bg-white/10',
              )}
            >
              <div className="flex w-full flex-col gap-1">
                <div className="flex w-full items-center gap-2">
                  <div>{source.icon}</div>

                  <div className="flex min-w-0 flex-grow flex-col justify-center">
                    <span className="text-sm leading-none">{source.name}</span>
                  </div>

                  {connectedSources[source.id] ? (
                    <div className="ml-auto flex items-center gap-1">
                      <CheckCircle2 size={14} className="text-green-500" />
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDisconnect(source.id, connectedSources[source.id]!);
                        }}
                        className="rounded-full p-0.5 text-red-500 transition-colors hover:bg-red-100 hover:text-red-700 dark:hover:bg-red-900/20"
                        title={localize('com_ui_integration_disconnect')}
                      >
                        <XCircle size={14} />
                      </button>
                    </div>
                  ) : null}
                </div>
                {connectedSources[source.id]?.metadata &&
                  ((source.id === 'google-sheets' &&
                    connectedSources[source.id]?.metadata?.userEmail) ||
                    (source.id === 'gmail' && connectedSources[source.id]?.metadata?.userEmail) ||
                    (source.id === 'youtube' &&
                      (connectedSources[source.id]?.metadata?.userEmail ||
                        connectedSources[source.id]?.metadata?.channelTitle))) && (
                    <div className="text-text-secondary mt-1 rounded bg-black/[0.03] px-2 py-1 pl-6 text-xs dark:bg-white/[0.05]">
                      {source.id === 'google-sheets' && (
                        <>
                          {connectedSources[source.id]?.metadata?.userEmail && (
                            <div
                              className="cursor-default truncate"
                              title={connectedSources[source.id]?.metadata?.userEmail}
                            >
                              {connectedSources[source.id]?.metadata?.userEmail}
                            </div>
                          )}
                          {connectedSources[source.id]?.metadata?.spreadsheetName && (
                            <div
                              className="mt-0.5 cursor-default truncate text-[11px] opacity-80"
                              title={`${connectedSources[source.id]?.metadata?.spreadsheetName}${
                                connectedSources[source.id]?.metadata?.worksheetName
                                  ? ` › ${connectedSources[source.id]?.metadata?.worksheetName}`
                                  : ''
                              }`}
                            >
                              {connectedSources[source.id]?.metadata?.spreadsheetName}
                              {connectedSources[source.id]?.metadata?.worksheetName &&
                                ` › ${connectedSources[source.id]?.metadata?.worksheetName}`}
                            </div>
                          )}
                        </>
                      )}
                      {source.id === 'gmail' &&
                        connectedSources[source.id]?.metadata?.userEmail && (
                          <div
                            className="cursor-default truncate"
                            title={connectedSources[source.id]?.metadata?.userEmail}
                          >
                            {connectedSources[source.id]?.metadata?.userEmail}
                          </div>
                        )}
                      {source.id === 'youtube' && (
                        <>
                          {connectedSources[source.id]?.metadata?.userEmail && (
                            <div
                              className="cursor-default truncate"
                              title={connectedSources[source.id]?.metadata?.userEmail}
                            >
                              {connectedSources[source.id]?.metadata?.userEmail}
                            </div>
                          )}
                          {connectedSources[source.id]?.metadata?.channelTitle && (
                            <div
                              className="mt-0.5 cursor-default truncate text-[11px] opacity-80"
                              title={connectedSources[source.id]?.metadata?.channelTitle}
                            >
                              {connectedSources[source.id]?.metadata?.channelTitle}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
              </div>
            </Ariakit.MenuItem>
            {index < integrationsList.length - 1 && (
              <div className="mx-2 my-0.5 h-px bg-black/[0.1] dark:bg-white/[0.1]" />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
};
