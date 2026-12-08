import { Plus } from 'lucide-react';
import { Button, FilterInput } from '@librechat/client';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { useLocalize } from '~/hooks';

type ProjectsNavBarProps = {
  /** Omitted for a role that may not create projects, which then gets no create button. */
  onCreate?: () => void;
  search: string;
  onSearchChange: (search: string) => void;
};

export default function ProjectsNavBar({ onCreate, search, onSearchChange }: ProjectsNavBarProps) {
  const localize = useLocalize();
  const isSmallScreen = useDrawerViewport();
  return (
    <header className="border-border-light bg-surface-primary-alt sticky top-0 z-10 border-b">
      <div className="flex min-h-(--chrome-bar-h) w-full flex-wrap items-center gap-3 px-4 py-2.5 md:flex-nowrap md:px-6">
        {isSmallScreen ? <OpenSidebar className="size-9 shrink-0" /> : null}
        <h1 className="sr-only">{localize('com_ui_projects')}</h1>
        <FilterInput
          inputId="projects-search"
          type="text"
          value={search}
          onChange={(event) => onSearchChange(event.target.value)}
          label={localize('com_ui_search_projects')}
          containerClassName="order-last w-full min-w-0 md:order-none md:w-auto md:max-w-md md:flex-1"
        />
        {onCreate ? (
          <div className="ms-auto flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant="default"
              size="sm"
              onClick={onCreate}
              className="shrink-0"
            >
              <Plus className="size-theme-icon" aria-hidden="true" />
              {localize('com_ui_new_project')}
            </Button>
          </div>
        ) : null}
      </div>
    </header>
  );
}
