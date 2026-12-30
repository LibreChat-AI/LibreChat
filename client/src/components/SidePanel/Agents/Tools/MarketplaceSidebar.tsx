import { useId, useRef, useState, useMemo } from 'react';
import * as Ariakit from '@ariakit/react/menu';
import { LayoutGrid, Wrench, Server, Workflow, Star, User, Plus } from 'lucide-react';
import { Permissions, PermissionTypes, AgentCapabilities } from 'librechat-data-provider';
import {
  Button,
  DropdownPopup,
  FilterInput,
  OGDialogTitle,
  VerifiedIcon,
  useMediaQuery,
} from '@librechat/client';
import type { ReactNode, Ref } from 'react';
import type { AgentItemKind, ItemFilter } from './items/types';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useLocalize, useHasAccess } from '~/hooks';
import { useAgentPanelContext } from '~/Providers';
import Close from '../Page/Close';
import { cn } from '~/utils';

type View = NonNullable<ItemFilter['view']>;
type Kind = AgentItemKind | 'all';

interface Props {
  activeView: View;
  activeKind: Kind;
  mcpAllowed?: boolean;
  onSelectView: (view: View) => void;
  onSelectKind?: (kind: Kind) => void;
  counts?: Record<AgentItemKind, number>;
  totalCount?: number;
  children?: ReactNode;
}

export function LibraryHeader({
  title,
  searchLabel,
  searchRef,
  search,
  onSearch,
  create,
}: {
  title: string;
  searchLabel: string;
  searchRef?: Ref<HTMLInputElement>;
  search: string;
  onSearch?: (value: string) => void;
  create?: ReactNode;
}) {
  const workspace = useWorkspace();
  const id = useId();
  const desktop = useMediaQuery('(min-width: 48rem)');
  const field = onSearch && (
    <FilterInput
      surface="dialog"
      ref={searchRef}
      inputId={id}
      containerClassName="min-w-0 flex-1"
      label={searchLabel}
      value={search}
      onChange={(event) => onSearch(event.target.value)}
    />
  );
  return (
    <div className="@container shrink-0">
      <div
        className={cn(
          'items-center gap-2',
          workspace
            ? 'grid grid-cols-[minmax(0,1fr)_auto] @[22rem]:flex'
            : 'flex pe-9 max-md:flex-wrap',
        )}
      >
        <OGDialogTitle className={cn('min-w-0', workspace ? 'wrap-anywhere' : 'truncate')}>
          {title}
        </OGDialogTitle>
        {desktop && field}
        <div
          className={cn(
            'flex max-w-full min-w-0 md:max-w-[55%]',
            workspace ? 'col-span-2 empty:hidden @[22rem]:ms-auto' : 'ms-auto',
          )}
        >
          {create}
        </div>
        {workspace && (
          <div className="col-start-2 row-start-1 flex shrink-0">
            <Close />
          </div>
        )}
      </div>
      {!desktop && field && <div className="mt-2 flex">{field}</div>}
    </div>
  );
}

type Create = (kind: 'mcp' | 'action', trigger: React.RefObject<HTMLButtonElement>) => void;

function useCreateItems(onCreateNew: Create) {
  const mcp = useRef<HTMLButtonElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const localize = useLocalize();
  const { agentsConfig } = useAgentPanelContext();
  const permissionType = PermissionTypes.MCP_SERVERS;
  const canUse = useHasAccess({ permissionType, permission: Permissions.USE });
  const canCreate = useHasAccess({ permissionType, permission: Permissions.CREATE });
  const hasMcpCreateAccess = canUse && canCreate;
  const actionsEnabled = useMemo(
    () => agentsConfig?.capabilities?.includes(AgentCapabilities.actions) ?? false,
    [agentsConfig],
  );

  return useMemo(() => {
    const items: Array<{
      ref: React.RefObject<HTMLButtonElement>;
      createLabel: string;
      label: string;
      icon: ReactNode;
      onClick: () => void;
    }> = [];
    if (hasMcpCreateAccess) {
      items.push({
        createLabel: localize('com_ui_add_mcp_server'),
        label: localize('com_ui_tools_kind_mcp'),
        icon: <Server className="size-4" aria-hidden="true" />,
        ref: mcp,
        onClick: () => onCreateNew('mcp', mcp),
      });
    }
    if (actionsEnabled) {
      items.push({
        createLabel: localize('com_ui_new_action'),
        label: localize('com_ui_tools_kind_actions'),
        icon: <Workflow className="size-4" aria-hidden="true" />,
        ref: action,
        onClick: () => onCreateNew('action', action),
      });
    }
    return items;
  }, [localize, onCreateNew, hasMcpCreateAccess, actionsEnabled]);
}

export function CreateTool({ onCreate }: { onCreate: Create }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const workspace = useWorkspace();
  const items = useCreateItems(onCreate);
  if (!items.length) return null;
  const label = localize(workspace ? 'com_ui_library_create' : 'com_ui_tools_create_new');
  const button = (
    <Button
      ref={items.length === 1 ? items[0].ref : undefined}
      type="button"
      variant="outline-toggle"
      size="sm"
      className={cn('min-w-0', workspace && 'h-auto min-h-9 whitespace-normal')}
      onClick={items.length === 1 ? items[0].onClick : undefined}
    >
      <Plus className="size-4 shrink-0" aria-hidden="true" />
      <span className={workspace ? 'wrap-anywhere' : 'truncate'}>
        {items.length === 1 ? items[0].createLabel : label}
      </span>
    </Button>
  );
  if (items.length === 1) return button;
  return (
    <DropdownPopup
      portal
      mountByState
      unmountOnHide
      isOpen={open}
      setIsOpen={setOpen}
      menuId="marketplace-create-new"
      className="pointer-events-auto"
      trigger={<Ariakit.MenuButton render={button} />}
      items={items.map((item) => ({ ...item, hideOnClick: false }))}
    />
  );
}

function Filter({
  active,
  icon,
  label,
  count,
  onClick,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  count?: number;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline-toggle"
      size="sm-touch"
      aria-pressed={active}
      onClick={onClick}
      className="shrink-0 scroll-mx-1"
    >
      {icon}
      {label}
      {count != null && count > 0 && (
        <span className="text-text-secondary tabular-nums">{count}</span>
      )}
    </Button>
  );
}

export default function MarketplaceSidebar({
  activeView,
  activeKind,
  mcpAllowed,
  onSelectView,
  onSelectKind,
  counts,
  totalCount,
  children,
}: Props) {
  const localize = useLocalize();
  const skills = activeKind === 'skill';
  function select(view: View, kind: Kind = 'all') {
    onSelectView(view);
    onSelectKind?.(kind);
  }
  return (
    <div
      role="group"
      aria-label={localize(skills ? 'com_ui_skills_filter' : 'com_ui_tools_marketplace')}
      className="touch:[scrollbar-width:none] touch:[&::-webkit-scrollbar]:hidden no-touch:[&::-webkit-scrollbar]:h-(--scrollbar-size)! -mx-1 flex min-w-0 items-center gap-1.5 overflow-x-auto p-1"
    >
      <Filter
        icon={<LayoutGrid className="size-4" aria-hidden="true" />}
        label={localize('com_ui_all_proper')}
        count={totalCount}
        active={activeView === 'marketplace' && (skills || activeKind === 'all')}
        onClick={() => select('marketplace')}
      />
      {!skills && (
        <>
          <Filter
            icon={<VerifiedIcon monochrome className="size-4" aria-hidden="true" />}
            label={localize('com_ui_tools_kind_official')}
            count={counts?.builtin}
            active={activeKind === 'builtin'}
            onClick={() => select('marketplace', 'builtin')}
          />
          <Filter
            icon={<Wrench className="size-4" aria-hidden="true" />}
            label={localize('com_ui_tools_kind_tools')}
            count={counts?.tool}
            active={activeKind === 'tool'}
            onClick={() => select('marketplace', 'tool')}
          />
          {mcpAllowed && (
            <Filter
              icon={<Server className="size-4" aria-hidden="true" />}
              label={localize('com_ui_tools_kind_mcp')}
              count={counts?.mcp}
              active={activeKind === 'mcp'}
              onClick={() => select('marketplace', 'mcp')}
            />
          )}
          <Filter
            icon={<Workflow className="size-4" aria-hidden="true" />}
            label={localize('com_ui_tools_kind_actions')}
            count={counts?.action}
            active={activeKind === 'action'}
            onClick={() => select('marketplace', 'action')}
          />
        </>
      )}
      <Filter
        icon={<User className="size-4" aria-hidden="true" />}
        label={localize('com_ui_tools_view_made_by_you')}
        active={activeView === 'mine'}
        onClick={() => select('mine')}
      />
      <Filter
        icon={<Star className="size-4" aria-hidden="true" />}
        label={localize('com_ui_tools_view_favorites')}
        active={activeView === 'favorites'}
        onClick={() => select('favorites')}
      />
      {children}
    </div>
  );
}
