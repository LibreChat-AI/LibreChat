import { useMemo, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { SystemRoles } from 'librechat-data-provider';
import { AlertCircle, Pencil, Power, RefreshCw, Search, Trash2 } from 'lucide-react';
import {
  Tag,
  Input,
  Label,
  Table,
  Button,
  Spinner,
  Dropdown,
  OGDialog,
  TableRow,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TooltipAnchor,
  useMediaQuery,
  OGDialogTemplate,
  useToastContext,
} from '@librechat/client';
import type { TTspiAdminUser } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useTspiAdminUsersQuery,
  useDeleteTspiAdminUserMutation,
  useSetTspiAdminUserActiveMutation,
} from '~/data-provider';
import { useAuthContext, useDocumentTitle, useLocalize } from '~/hooks';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import { NotificationSeverity } from '~/common';
import { apiErrorMessage } from './errors';
import { vocabLabel } from './labels';
import UserDialog from './UserDialog';
import { getAppTitle } from '~/utils';

type Filter = 'all' | 'active' | 'deactivated' | 'admins' | 'no_role' | 'not_in_brain';
type Pending = { kind: 'delete' | 'deactivate'; user: TTspiAdminUser };

const FILTERS: Array<{ value: Filter; labelKey: TranslationKeys }> = [
  { value: 'all', labelKey: 'com_tspi_users_filter_all' },
  { value: 'active', labelKey: 'com_tspi_users_filter_active' },
  { value: 'deactivated', labelKey: 'com_tspi_users_filter_deactivated' },
  { value: 'admins', labelKey: 'com_tspi_users_filter_admins' },
  { value: 'no_role', labelKey: 'com_tspi_users_filter_no_role' },
  { value: 'not_in_brain', labelKey: 'com_tspi_users_filter_not_in_brain' },
];

const MATCHERS: Record<Filter, (u: TTspiAdminUser) => boolean> = {
  all: () => true,
  active: (u) => !u.suspended,
  deactivated: (u) => u.suspended,
  admins: (u) => u.chatAdmin || (u.brain?.platformRoles.includes('platform_admin') ?? false),
  no_role: (u) => u.tspiRole == null,
  not_in_brain: (u) => u.brain == null,
};

function matchesSearch(user: TTspiAdminUser, search: string) {
  if (!search) {
    return true;
  }
  const haystack = [
    user.name,
    user.email,
    user.username,
    user.tspiClinicId ?? '',
    ...(user.brain?.memberships.map((m) => `${m.clinicCode} ${m.clinicName}`) ?? []),
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(search);
}

function BrainCell({ user }: { user: TTspiAdminUser }) {
  const localize = useLocalize();
  const brain = user.brain;
  if (!brain) {
    return (
      <span className="text-sm text-text-secondary">
        {localize('com_tspi_users_not_in_brain_short')}
      </span>
    );
  }
  const memberships = brain.memberships.filter((m) => m.status !== 'revoked');
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex flex-wrap gap-1">
        {brain.status !== 'active' && (
          <Tag label={vocabLabel(localize, brain.status)} variant="warning" />
        )}
        {brain.platformRoles.map((role) => (
          <Tag
            key={role}
            label={vocabLabel(localize, role)}
            variant={role === 'platform_admin' ? 'info' : 'neutral'}
          />
        ))}
      </div>
      {memberships.map((m) => (
        <span key={m.clinicCode} className="text-xs text-text-secondary">
          {m.clinicCode} · {vocabLabel(localize, m.role)}
          {m.status !== 'active' ? ` · ${vocabLabel(localize, m.status)}` : ''}
          {m.capabilities.includes('approve_treatment_plans')
            ? ` · ${localize('com_tspi_users_approver')}`
            : ''}
        </span>
      ))}
      {brain.doctor && (
        <span className="text-xs text-text-secondary">
          {brain.doctor.licenseVerified
            ? localize('com_tspi_users_licence_verified')
            : localize('com_tspi_users_licence_unverified')}
        </span>
      )}
    </div>
  );
}

export default function UsersView() {
  const localize = useLocalize();
  const { user: me } = useAuthContext();
  const { showToast } = useToastContext();
  const isSmallScreen = useMediaQuery('(max-width: 768px)');
  const isAdmin = me?.role === SystemRoles.ADMIN;
  const query = useTspiAdminUsersQuery(isAdmin);
  const setActive = useSetTspiAdminUserActiveMutation();
  const remove = useDeleteTspiAdminUserMutation();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');

  useDocumentTitle(`${localize('com_tspi_users_title')} | ${getAppTitle()}`);

  const data = query.data;
  const users = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (data?.users ?? []).filter((u) => MATCHERS[filter](u) && matchesSearch(u, term));
  }, [data?.users, filter, search]);
  const editing = data?.users.find((u) => u.id === editingId) ?? null;

  if (me == null) {
    return null;
  }
  if (!isAdmin) {
    return <Navigate to="/c/new" replace />;
  }

  const notify = (brainError: string | null, successKey: TranslationKeys) =>
    brainError
      ? showToast({
          message: localize('com_tspi_users_saved_brain_failed', { error: brainError }),
          severity: NotificationSeverity.WARNING,
        })
      : showToast({ message: localize(successKey) });

  const fail = (error: unknown) =>
    showToast({
      message: apiErrorMessage(error) ?? localize('com_tspi_users_save_failed'),
      severity: NotificationSeverity.ERROR,
    });

  const activate = async (user: TTspiAdminUser) => {
    try {
      const result = await setActive.mutateAsync({ userId: user.id, active: true });
      notify(result.brainError, 'com_tspi_users_activated');
    } catch (error) {
      fail(error);
    }
  };

  const confirmPending = async () => {
    if (!pending) {
      return;
    }
    try {
      if (pending.kind === 'deactivate') {
        const result = await setActive.mutateAsync({ userId: pending.user.id, active: false });
        notify(result.brainError, 'com_tspi_users_deactivated');
      } else {
        await remove.mutateAsync({ userId: pending.user.id });
        showToast({ message: localize('com_tspi_users_deleted') });
      }
    } catch (error) {
      fail(error);
    } finally {
      setPending(null);
      setDeleteConfirmText('');
    }
  };

  const confirmLabel =
    pending?.kind === 'delete' ? localize('com_ui_delete') : localize('com_tspi_users_deactivate');

  const deleteBlocked =
    pending?.kind === 'delete' &&
    deleteConfirmText.trim().toLowerCase() !== pending.user.email.toLowerCase();

  return (
    <div className="flex h-full w-full min-w-0 flex-col bg-presentation text-text-primary">
      <header className="z-20 flex min-h-14 w-full flex-shrink-0 flex-col gap-3 border-b border-border-light bg-presentation px-4 py-3 sm:px-5 md:flex-row md:items-center md:justify-between md:px-6 lg:px-8">
        <div className="flex min-w-0 items-center gap-3">
          {isSmallScreen && <OpenSidebar />}
          <h1 className="text-base font-semibold">{localize('com_tspi_users_title')}</h1>
          {data && (
            <span className="text-sm text-text-secondary">
              {localize('com_tspi_users_count', { count: users.length, total: data.users.length })}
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
              aria-label={localize('com_tspi_users_search')}
              placeholder={localize('com_tspi_users_search')}
              className="pl-9"
              maxLength={200}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Dropdown
            value={filter}
            ariaLabel={localize('com_tspi_users_filter')}
            onChange={(value) => setFilter(value as Filter)}
            options={FILTERS.map((f) => ({ value: f.value, label: localize(f.labelKey) }))}
          />
          <TooltipAnchor
            description={localize('com_tspi_users_refresh')}
            render={
              <Button
                size="icon"
                variant="ghost"
                aria-label={localize('com_tspi_users_refresh')}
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
        <div className="flex w-full min-w-0 flex-col gap-3 px-4 pb-4 pt-6 sm:px-8">
          {query.isLoading && (
            <div className="flex min-h-52 flex-col items-center justify-center gap-3" role="status">
              <Spinner className="size-7 text-text-secondary" />
              <span className="text-sm text-text-secondary">
                {localize('com_tspi_users_loading')}
              </span>
            </div>
          )}
          {query.isError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-lg border border-status-error-border bg-status-error-subtle p-4 text-sm"
            >
              <AlertCircle className="size-4 text-status-error" aria-hidden="true" />
              {localize('com_tspi_users_load_error')}
            </div>
          )}
          {data && !data.brain.connected && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg border border-status-warning-border bg-status-warning-subtle p-3 text-sm text-text-secondary"
            >
              <AlertCircle className="size-4 shrink-0 text-status-warning" aria-hidden="true" />
              {data.brain.error
                ? localize('com_tspi_users_brain_error', { error: data.brain.error })
                : localize('com_tspi_users_brain_not_configured')}
            </div>
          )}
          {data && users.length === 0 && (
            <div className="flex min-h-40 items-center justify-center text-sm text-text-secondary">
              {localize('com_tspi_users_empty')}
            </div>
          )}
          {data && users.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-border-light">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{localize('com_tspi_users_col_user')}</TableHead>
                    <TableHead>{localize('com_tspi_users_col_chat')}</TableHead>
                    <TableHead>{localize('com_tspi_users_col_tspi')}</TableHead>
                    <TableHead>{localize('com_tspi_users_col_brain')}</TableHead>
                    <TableHead>{localize('com_tspi_users_col_status')}</TableHead>
                    <TableHead className="text-right">
                      {localize('com_tspi_users_col_actions')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {users.map((user) => {
                    const isSelf = user.id === me.id;
                    const displayName = user.name || user.email;
                    return (
                      <TableRow key={user.id}>
                        <TableCell className="max-w-64">
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate font-medium">
                              {displayName}
                              {isSelf ? ` ${localize('com_tspi_users_you')}` : ''}
                            </span>
                            <span className="truncate text-xs text-text-secondary">
                              {user.email}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1">
                            <Tag
                              label={
                                user.chatAdmin
                                  ? localize('com_tspi_users_chat_admin')
                                  : localize('com_tspi_users_chat_user')
                              }
                              variant={user.chatAdmin ? 'info' : 'neutral'}
                            />
                            <span className="text-xs text-text-secondary">
                              {user.provider}
                              {user.twoFactorEnabled ? ' · 2FA' : ''}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col">
                            <span className="text-sm">
                              {user.tspiRole
                                ? vocabLabel(localize, user.tspiRole)
                                : localize('com_tspi_users_no_role')}
                            </span>
                            {user.tspiClinicId && (
                              <span className="text-xs text-text-secondary">
                                {user.tspiClinicId}
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="max-w-72">
                          <BrainCell user={user} />
                        </TableCell>
                        <TableCell>
                          <Tag
                            label={
                              user.suspended
                                ? localize('com_tspi_users_status_deactivated')
                                : localize('com_tspi_users_status_active')
                            }
                            variant={user.suspended ? 'error' : 'success'}
                          />
                        </TableCell>
                        <TableCell>
                          <div className="flex justify-end gap-1">
                            <TooltipAnchor
                              description={localize('com_ui_edit')}
                              render={
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  aria-label={localize('com_tspi_users_edit', {
                                    name: displayName,
                                  })}
                                  onClick={() => setEditingId(user.id)}
                                >
                                  <Pencil className="size-4" aria-hidden="true" />
                                </Button>
                              }
                            />
                            <TooltipAnchor
                              description={
                                user.suspended
                                  ? localize('com_tspi_users_activate')
                                  : localize('com_tspi_users_deactivate')
                              }
                              render={
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  disabled={isSelf || setActive.isLoading}
                                  aria-label={localize(
                                    user.suspended
                                      ? 'com_tspi_users_activate_user'
                                      : 'com_tspi_users_deactivate_user',
                                    { name: displayName },
                                  )}
                                  onClick={() =>
                                    user.suspended
                                      ? activate(user)
                                      : setPending({ kind: 'deactivate', user })
                                  }
                                >
                                  <Power className="size-4" aria-hidden="true" />
                                </Button>
                              }
                            />
                            <TooltipAnchor
                              description={localize('com_ui_delete')}
                              render={
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  disabled={isSelf}
                                  aria-label={localize('com_tspi_users_delete_user', {
                                    name: displayName,
                                  })}
                                  onClick={() => setPending({ kind: 'delete', user })}
                                >
                                  <Trash2 className="size-4 text-status-error" aria-hidden="true" />
                                </Button>
                              }
                            />
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      </main>

      {editing && data && (
        <UserDialog
          user={editing}
          clinics={data.clinics}
          vocabulary={data.vocabulary}
          brainConnected={data.brain.connected}
          isSelf={editing.id === me.id}
          open={editingId != null}
          onOpenChange={(open) => !open && setEditingId(null)}
        />
      )}

      <OGDialog
        open={pending != null}
        onOpenChange={(open) => {
          if (!open) {
            setPending(null);
            setDeleteConfirmText('');
          }
        }}
      >
        {pending && (
          <OGDialogTemplate
            showCloseButton={false}
            title={
              pending.kind === 'delete'
                ? localize('com_tspi_users_delete_title')
                : localize('com_tspi_users_deactivate_title')
            }
            className="w-11/12 max-w-lg"
            main={
              <div className="flex flex-col gap-3 text-sm">
                <p>
                  {localize(
                    pending.kind === 'delete'
                      ? 'com_tspi_users_delete_body'
                      : 'com_tspi_users_deactivate_body',
                    { name: pending.user.name || pending.user.email },
                  )}
                </p>
                {pending.kind === 'delete' && (
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="tspi-users-delete-confirm">
                      {localize('com_tspi_users_delete_type_email', { email: pending.user.email })}
                    </Label>
                    <Input
                      id="tspi-users-delete-confirm"
                      autoComplete="off"
                      value={deleteConfirmText}
                      onChange={(e) => setDeleteConfirmText(e.target.value)}
                    />
                  </div>
                )}
              </div>
            }
            selection={
              <Button
                variant="destructive"
                disabled={deleteBlocked || setActive.isLoading || remove.isLoading}
                onClick={confirmPending}
              >
                {setActive.isLoading || remove.isLoading ? <Spinner /> : confirmLabel}
              </Button>
            }
          />
        )}
      </OGDialog>
    </div>
  );
}
