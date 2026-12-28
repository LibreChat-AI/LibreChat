import { useGetStartupConfig } from '~/data-provider';

/** The deployment's automatic retries of a failed marketplace request
 *  (`interface.marketplace.retryDelaysMs`): empty leaves only the manual Retry. */
export default function useRetryDelays(): number[] | undefined {
  const { data } = useGetStartupConfig();
  return data?.interface?.marketplace?.retryDelaysMs;
}
