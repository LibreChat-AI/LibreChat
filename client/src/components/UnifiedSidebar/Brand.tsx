import { memo } from 'react';
import { DEFAULT_APP_TITLE } from '~/utils/documentTitle';
import { useGetStartupConfig } from '~/data-provider';
import Logo from '~/components/Brand/Logo';

/** The app's logo and name, heading the page layout's menu. */
function Brand() {
  const { data: config } = useGetStartupConfig();
  return (
    <>
      <Logo alt="" className="size-9 shrink-0 p-1" />
      <span className="text-text-primary min-w-0 flex-1 truncate text-base font-semibold">
        {config?.appTitle || DEFAULT_APP_TITLE}
      </span>
    </>
  );
}

export default memo(Brand);
