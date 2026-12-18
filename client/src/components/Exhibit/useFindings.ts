import { useCallback, useState } from 'react';
import type { TArtifactFindings, TArtifactVersion } from 'librechat-data-provider';
import { useReportArtifactMutation } from '~/data-provider/Exhibits';

/** The page only knows that a file did not come. Whether there is one, the version says. */
function explain(findings: TArtifactFindings, files: TArtifactVersion['files']): TArtifactFindings {
  const paths = new Set(files.map(({ path }) => path));
  return {
    ...findings,
    failedRequests: findings.failedRequests.map(({ url, reason }) => ({
      url,
      reason: paths.has(url) ? reason : 'not_in_artifact',
    })),
  };
}

/** Takes in what the frame finds out about a version, for the panel and for the person's agent. */
export default function useFindings(
  artifactId: string,
  version: TArtifactVersion | undefined,
): {
  findings: TArtifactFindings | null;
  take: (findings: TArtifactFindings, renderId: string) => void;
} {
  const [taken, setTaken] = useState<{ about?: string; findings: TArtifactFindings } | null>(null);
  const about = version && `${artifactId}:${version.number}`;
  const { mutate } = useReportArtifactMutation(artifactId, version?.number ?? 0);

  const take = useCallback(
    (reported: TArtifactFindings, renderId: string) => {
      if (version) {
        const findings = explain(reported, version.files);
        setTaken({ about: `${artifactId}:${version.number}`, findings });
        mutate({ ...findings, renderId });
      }
    },
    [artifactId, version, mutate],
  );
  return { findings: taken && taken.about === about ? taken.findings : null, take };
}
