import { useEffect } from 'react';
import { DEFAULT_APP_TITLE, getPageTitle, setDocumentTitle } from '~/utils/documentTitle';
import { useGetStartupConfig } from '~/data-provider';

function useDocumentTitle(title: string) {
  useEffect(() => {
    setDocumentTitle(title, true);
  }, [title]);
}

/** Names the tab after the page, then the deployment. `null` leaves the tab as it is. */
export function usePageTitle(page: string | null) {
  const { data: config } = useGetStartupConfig();
  const title = page ? getPageTitle(page, config?.appTitle || DEFAULT_APP_TITLE) : null;
  useEffect(() => {
    if (title != null) {
      setDocumentTitle(title, true);
    }
  }, [title]);
}

export default useDocumentTitle;
