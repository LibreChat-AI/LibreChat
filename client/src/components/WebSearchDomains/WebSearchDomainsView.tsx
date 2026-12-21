import { useMemo, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { AlertCircle, Info, Plus, RefreshCw, Search } from 'lucide-react';
import {
  Tag,
  Input,
  Label,
  Table,
  Button,
  Switch,
  Spinner,
  TableRow,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TooltipAnchor,
  useMediaQuery,
  useToastContext,
} from '@librechat/client';
import type { TTspiWebDomainsResponse } from 'librechat-data-provider';
import type { FormEvent } from 'react';
import {
  useTspiWebDomainsQuery,
  useAddTspiWebDomainMutation,
  useUpdateTspiWebDomainMutation,
} from '~/data-provider';
import { useAuthContext, useDocumentTitle, useLocalize } from '~/hooks';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import { NotificationSeverity } from '~/common';
import { canManageWebDomains } from './access';
import { webDomainErrorKey } from './errors';
import { getAppTitle } from '~/utils';

/** One row of the table: a managed site, or a server default while nothing is managed yet. */
type Row = { domain: string; label: string | null; active: boolean; isDefault: boolean };

/** While no site has been managed yet, the server defaults are listed and can be disabled by name. */
export function domainRows(data: TTspiWebDomainsResponse | undefined): Row[] {
  if (!data) {
    return [];
  }
  if (data.domains.length === 0) {
    return data.environmentDefault.map((domain) => ({
      domain,
      label: null,
      active: true,
      isDefault: true,
    }));
  }
  return data.domains.map((d) => ({
    domain: d.domain,
    label: d.label,
    active: d.active,
    isDefault: false,
  }));
}

function Notice({ tone, children }: { tone: 'info' | 'warning'; children: string }) {
  const Icon = tone === 'warning' ? AlertCircle : Info;
  return (
    <div
      role="status"
      className={
        tone === 'warning'
          ? 'flex items-start gap-2 rounded-lg border border-status-warning-border bg-status-warning-subtle p-3 text-sm text-text-secondary'
          : 'flex items-start gap-2 rounded-lg border border-border-light bg-surface-secondary p-3 text-sm text-text-secondary'
      }
    >
      <Icon
        className={`mt-0.5 size-4 shrink-0 ${tone === 'warning' ? 'text-status-warning' : 'text-text-secondary'}`}
        aria-hidden="true"
      />
      <span>{children}</span>
    </div>
  );
}

export default function WebSearchDomainsView() {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const isSmallScreen = useMediaQuery('(max-width: 768px)');
  const allowed = canManageWebDomains(user?.tspiRole);
  const query = useTspiWebDomainsQuery(allowed);
  const add = useAddTspiWebDomainMutation();
  const update = useUpdateTspiWebDomainMutation();
  const [domain, setDomain] = useState('');
  const [label, setLabel] = useState('');
  const [search, setSearch] = useState('');
  const [pendingDomain, setPendingDomain] = useState<string | null>(null);

  useDocumentTitle(`${localize('com_tspi_web_domains_title')} | ${getAppTitle()}`);

  const data = query.data;
  const allRows = useMemo(() => domainRows(data), [data]);
  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return term
      ? allRows.filter((r) => `${r.domain} ${r.label ?? ''}`.toLowerCase().includes(term))
      : allRows;
  }, [allRows, search]);

  if (user == null) {
    return null;
  }
  if (!allowed) {
    return <Navigate to="/c/new" replace />;
  }

  const fail = (error: unknown) =>
    showToast({
      message: localize(webDomainErrorKey(error)),
      severity: NotificationSeverity.ERROR,
    });

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = domain.trim();
    if (!value) {
      return;
    }
    try {
      const added = await add.mutateAsync({ domain: value, label: label.trim() || undefined });
      showToast({ message: localize('com_tspi_web_domains_added', { domain: added.domain }) });
      setDomain('');
      setLabel('');
    } catch (error) {
      fail(error);
    }
  };

  const toggle = async (row: Row, active: boolean) => {
    setPendingDomain(row.domain);
    try {
      await update.mutateAsync({ domain: row.domain, update: { active } });
      showToast({
        message: localize(
          active ? 'com_tspi_web_domains_enabled' : 'com_tspi_web_domains_disabled',
          { domain: row.domain },
        ),
      });
    } catch (error) {
      fail(error);
    } finally {
      setPendingDomain(null);
    }
  };

  const activeCount = allRows.filter((r) => r.active).length;

  return (
    <div className="flex h-full w-full min-w-0 flex-col bg-presentation text-text-primary">
      <header className="z-20 flex min-h-14 w-full flex-shrink-0 flex-col gap-3 border-b border-border-light bg-presentation px-4 py-3 sm:px-5 md:flex-row md:items-center md:justify-between md:px-6 lg:px-8">
        <div className="flex min-w-0 items-center gap-3">
          {isSmallScreen && <OpenSidebar />}
          <h1 className="text-base font-semibold">{localize('com_tspi_web_domains_title')}</h1>
          {data && (
            <span className="text-sm text-text-secondary">
              {localize('com_tspi_web_domains_count', {
                active: activeCount,
                total: allRows.length,
              })}
            </span>
          )}
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2 md:flex-nowrap">
          <div className="relative w-full sm:w-72">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-text-secondary"
            />
            <Input
              type="search"
              value={search}
              aria-label={localize('com_tspi_web_domains_search')}
              placeholder={localize('com_tspi_web_domains_search')}
              className="pl-9"
              maxLength={200}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <TooltipAnchor
            description={localize('com_tspi_web_domains_refresh')}
            render={
              <Button
                size="icon"
                variant="ghost"
                aria-label={localize('com_tspi_web_domains_refresh')}
                disabled={query.isFetching}
                onClick={() => query.refetch()}
              >
                <RefreshCw className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        </div>
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <div className="flex w-full min-w-0 max-w-5xl flex-col gap-4 px-4 pb-4 pt-6 sm:px-8">
          <p className="text-sm text-text-secondary">
            {localize('com_tspi_web_domains_description')}
          </p>

          <form
            onSubmit={submit}
            aria-label={localize('com_tspi_web_domains_add_title')}
            className="flex flex-col gap-3 rounded-lg border border-border-light p-4 md:flex-row md:items-end"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <Label htmlFor="tspi-web-domain">{localize('com_tspi_web_domains_domain')}</Label>
              <Input
                id="tspi-web-domain"
                value={domain}
                autoComplete="off"
                spellCheck={false}
                maxLength={300}
                placeholder={localize('com_tspi_web_domains_domain_placeholder')}
                onChange={(e) => setDomain(e.target.value)}
              />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <Label htmlFor="tspi-web-domain-label">
                {localize('com_tspi_web_domains_label')}
              </Label>
              <Input
                id="tspi-web-domain-label"
                value={label}
                autoComplete="off"
                maxLength={200}
                placeholder={localize('com_tspi_web_domains_label_placeholder')}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={!domain.trim() || add.isLoading || !data}>
              {add.isLoading ? (
                <Spinner className="size-4" />
              ) : (
                <Plus className="size-4" aria-hidden="true" />
              )}
              <span className="ml-1">{localize('com_tspi_web_domains_add')}</span>
            </Button>
          </form>

          {query.isLoading && (
            <div className="flex min-h-52 flex-col items-center justify-center gap-3" role="status">
              <Spinner className="size-7 text-text-secondary" />
              <span className="text-sm text-text-secondary">
                {localize('com_tspi_web_domains_loading')}
              </span>
            </div>
          )}
          {query.isError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-lg border border-status-error-border bg-status-error-subtle p-4 text-sm"
            >
              <AlertCircle className="size-4 text-status-error" aria-hidden="true" />
              {localize(webDomainErrorKey(query.error))}
            </div>
          )}
          {data && !data.webSearchEnabled && (
            <Notice tone="warning">{localize('com_tspi_web_domains_search_off')}</Notice>
          )}
          {data && data.webSearchEnabled && !data.siteSearchEnabled && (
            <Notice tone="warning">{localize('com_tspi_web_domains_site_search_off')}</Notice>
          )}
          {data && data.source === 'environment' && (
            <Notice tone="info">
              {localize(
                data.domains.length === 0
                  ? 'com_tspi_web_domains_using_defaults'
                  : 'com_tspi_web_domains_all_disabled',
              )}
            </Notice>
          )}
          {data && rows.length === 0 && (
            <div className="flex min-h-40 items-center justify-center text-sm text-text-secondary">
              {localize('com_tspi_web_domains_empty')}
            </div>
          )}
          {data && rows.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-border-light">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{localize('com_tspi_web_domains_col_domain')}</TableHead>
                    <TableHead>{localize('com_tspi_web_domains_col_label')}</TableHead>
                    <TableHead>{localize('com_tspi_web_domains_col_status')}</TableHead>
                    <TableHead className="text-right">
                      {localize('com_tspi_web_domains_col_enabled')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <TableRow key={row.domain}>
                      <TableCell className="max-w-72">
                        <span className="break-all font-medium">{row.domain}</span>
                      </TableCell>
                      <TableCell className="text-sm text-text-secondary">
                        {row.label ?? ''}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          <Tag
                            label={localize(
                              row.active
                                ? 'com_tspi_web_domains_status_active'
                                : 'com_tspi_web_domains_status_disabled',
                            )}
                            variant={row.active ? 'success' : 'neutral'}
                          />
                          {row.isDefault && (
                            <Tag label={localize('com_tspi_web_domains_default')} variant="info" />
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex justify-end">
                          {pendingDomain === row.domain ? (
                            <Spinner className="size-5 text-text-secondary" />
                          ) : (
                            <Switch
                              checked={row.active}
                              disabled={update.isLoading}
                              aria-label={localize(
                                row.active
                                  ? 'com_tspi_web_domains_disable_site'
                                  : 'com_tspi_web_domains_enable_site',
                                { domain: row.domain },
                              )}
                              onCheckedChange={(checked) => toggle(row, checked)}
                            />
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
