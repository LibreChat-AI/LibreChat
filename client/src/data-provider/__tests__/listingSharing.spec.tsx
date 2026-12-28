import axios from 'axios';
import { ResourceType } from 'librechat-data-provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useGetResourcePermissionsQuery } from 'librechat-data-provider/react-query';
import type { InternalAxiosRequestConfig } from 'axios';
import type { ReactNode } from 'react';
import { usePublishVersionMutation } from '../Marketplace/publish';
import { useReviewDecisionMutation } from '../Marketplace/review';

const adapter = axios.defaults.adapter;
let everyone: boolean;

/** A server that shares the listing with all users once a version is approved. */
beforeEach(() => {
  everyone = false;
  axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    if (config.method === 'post') {
      everyone = true;
    }
    const data = config.method === 'post' ? { shared: true } : { public: everyone };
    return { data, status: 200, statusText: 'OK', headers: {}, config };
  };
});

afterEach(() => {
  axios.defaults.adapter = adapter;
});

const useApprove = () => {
  const { mutateAsync } = useReviewDecisionMutation();
  return () => mutateAsync({ versionId: 'version', decision: 'approve' });
};
const usePublish = () => {
  const { mutateAsync } = usePublishVersionMutation();
  return () => mutateAsync({ listingId: 'listing', audience: 'tenant' });
};

describe('the sharing of a listing', () => {
  it.each<[string, () => () => Promise<unknown>]>([
    ['a moderator approves a version', useApprove],
    ['a new version is approved at once', usePublish],
  ])('is read again after %s', async (_name, useAction) => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const open = () =>
      renderHook(() => useGetResourcePermissionsQuery(ResourceType.LISTING, 'listing'), {
        wrapper,
      });

    const before = open();
    await waitFor(() => expect(before.result.current.data?.public).toBe(false));
    before.unmount();

    const action = renderHook(useAction, { wrapper });
    await act(async () => {
      await action.result.current();
    });

    const after = open();
    await waitFor(() => expect(after.result.current.data?.public).toBe(true));
  });
});
