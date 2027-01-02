import { useEffect, useRef } from 'react';
import { useMutation } from '@tanstack/react-query';
import { dataService, MutationKeys } from 'librechat-data-provider';
import type { TArtifactExposure } from 'librechat-data-provider';

/** Each click needs a new answer, even when another tab changed a link moments ago. */
export default function useWaiting(id: string, active: boolean) {
  const pending = useRef<Promise<TArtifactExposure>>();
  const { mutateAsync, isLoading } = useMutation({
    mutationKey: [MutationKeys.getArtifactExposure, id],
    mutationFn: dataService.getArtifactExposure,
    retry: false,
    networkMode: 'always',
  });

  /** Dismissing the menu or opening another dialog cancels the intent to restore. */
  useEffect(() => {
    return () => {
      pending.current = undefined;
    };
  }, [active, id]);

  const check = async () => {
    const request = mutateAsync(id);
    pending.current = request;
    const answer = await request.catch(() => null);
    if (pending.current === request) {
      return answer?.waiting ?? 'maybe';
    }
  };

  return { check, checking: isLoading && pending.current !== undefined };
}
