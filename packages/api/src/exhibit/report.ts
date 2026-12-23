import { z } from 'zod';
import {
  EXHIBITS_CONFIG_KEY,
  exhibitsConfigSchema,
  readArtifactFindings,
} from 'librechat-data-provider';
import type { TArtifactError, TExhibitsConfig } from 'librechat-data-provider';
import type { ArtifactReport, AppConfig } from '@librechat/data-schemas';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { LimiterDependencies } from '~/middleware/limiter';
import type { Parsed } from './input';
import { createLimiter } from '~/middleware/limiter';

/** Not a setting: `readArtifactFindings`, which the panel uses as well, leaves less than this. */
const MAX_BYTES = 16 * 1024;

/** The parts of the policy that a page can run into, as browsers name them. */
const DIRECTIVES: ReadonlySet<string> = new Set([
  'script-src',
  'script-src-elem',
  'script-src-attr',
  'style-src',
  'style-src-elem',
  'style-src-attr',
  'img-src',
  'font-src',
  'media-src',
  'connect-src',
  'worker-src',
  'frame-src',
  'object-src',
  'base-uri',
  'form-action',
]);

const renderSchema = z.object({
  renderId: z.string().regex(/^[\w-]{1,64}$/),
  declined: z.literal(true).optional(),
});

export interface ReportInput {
  renderId: string;
  /** Null from a client that answers a run: it does not display the version. */
  report: ArtifactReport | null;
}

export function parseReport(body: unknown): Parsed<ReportInput> {
  if (Buffer.byteLength(JSON.stringify(body ?? null)) > MAX_BYTES) {
    return { ok: false, error: { code: 'report_too_large' } };
  }
  const render = renderSchema.safeParse(body);
  if (render.success && render.data.declined) {
    return { ok: true, value: { renderId: render.data.renderId, report: null } };
  }
  const report = readArtifactFindings(body);
  return render.success && report
    ? { ok: true, value: { renderId: render.data.renderId, report } }
    : { ok: false, error: { code: 'invalid_request' } };
}

/**
 * Without the words of the page. A live page has read data that its author cannot see, and a report
 * goes to an agent. What is left are numbers, and the names of files that the version has.
 */
export function withoutWords(
  { errors, failedRequests, violations, ...rest }: ArtifactReport,
  files: readonly { path: string }[],
): ArtifactReport {
  const known = new Set(files.map(({ path }) => path));
  return {
    ...rest,
    errors: errors.map(({ path, line }) => ({
      message: 'A script failed. Its message is left out, because this page can show live data.',
      ...(path !== undefined && known.has(path) && { path }),
      ...(line !== undefined && { line }),
    })),
    failedRequests: failedRequests
      .filter(({ url }) => known.has(url))
      .map(({ url }) => ({ url, reason: 'failed' })),
    violations: violations.map(({ directive, url }) => ({
      directive: DIRECTIVES.has(directive) ? directive : 'unknown',
      url: known.has(url) || url === 'inline' || url === 'eval' ? url : '',
    })),
  };
}

/** A server of an earlier release may have left a configuration without this part in the cache. */
export const reportSettingsOf = (config: AppConfig | undefined): TExhibitsConfig['reports'] =>
  exhibitsConfigSchema.shape.reports.parse(config?.[EXHIBITS_CONFIG_KEY]?.reports);

type ReportRequest = { user?: { id?: string }; config?: AppConfig };

/** Counts for each person. Goes after the configuration, from which it takes the limit. */
export function createArtifactReportLimiter(
  deps: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>,
): RateLimitRequestHandler {
  return createLimiter(deps, {
    namespace: 'artifact_report_user_limiter',
    window: 1,
    max: (req: ReportRequest) => reportSettingsOf(req.config).maxPerMinute,
    key: (req: ReportRequest) => req.user?.id,
    handler: async (_req, res) => {
      const body: TArtifactError = { error: { code: 'too_many_reports' } };
      res.status(429).json(body);
    },
  });
}
