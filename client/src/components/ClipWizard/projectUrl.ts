import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAtomValue, useSetAtom } from 'jotai';
import { clipWizardProjectAtom, loadClipWizardProjectAtom } from '~/store/clipWizard';
import { useClipProjectQuery } from '~/data-provider';

const PROJECT = 'project';
const PART = 'part';

/**
 * Keeps the open project in the address (`?project=&part=`), so a reload or a shared link comes
 * back to the same part, and opens the project named in the address when none is open. Closing the
 * project takes the two parameters out again; a project that cannot be read (not yours, expired)
 * is dropped from the address.
 */
export function useClipProjectUrl(): void {
  const [params, setParams] = useSearchParams();
  const project = useAtomValue(clipWizardProjectAtom);
  const load = useSetAtom(loadClipWizardProjectAtom);
  const urlId = params.get(PROJECT);
  const urlPart = Number(params.get(PART)) || 1;
  /** An id the user closed, so the address cannot open it again */
  const closed = useRef<string | null>(null);
  const opened = useRef(false);
  const wanted = urlId && !project && closed.current !== urlId ? urlId : null;
  const query = useClipProjectQuery(wanted);

  useEffect(() => {
    if (!project && wanted && query.data) {
      load({ project: query.data.project, part: urlPart });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, wanted, query.data]);

  useEffect(() => {
    if (wanted && query.error) {
      closed.current = wanted;
      setParams(
        (prev) => {
          const out = new URLSearchParams(prev);
          out.delete(PROJECT);
          out.delete(PART);
          return out;
        },
        { replace: true },
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.error]);

  const id = project?.id;
  const part = project?.part;
  useEffect(() => {
    if (id && part) {
      opened.current = true;
      if (urlId !== id || urlPart !== part) {
        setParams(
          (prev) => {
            const out = new URLSearchParams(prev);
            out.set(PROJECT, id);
            out.set(PART, String(part));
            return out;
          },
          { replace: urlId === id },
        );
      }
      return;
    }
    if (opened.current) {
      opened.current = false;
      closed.current = urlId;
      setParams(
        (prev) => {
          const out = new URLSearchParams(prev);
          out.delete(PROJECT);
          out.delete(PART);
          return out;
        },
        { replace: true },
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, part]);
}
