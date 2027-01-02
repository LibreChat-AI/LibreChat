import { extractEnvVariable } from 'librechat-data-provider';
import type { TEndpoint } from 'librechat-data-provider';
import { resolveCustomEndpointSecrets } from '~/admin/secrets';
import { extractBaseURL } from '~/utils/url';

interface Details {
  text_tokens?: number;
  image_tokens?: number;
  cached_tokens?: number;
  cached_tokens_details?: Details;
  cached_text_tokens?: number;
  cached_image_tokens?: number;
}

export interface ImageUsage {
  input_tokens?: number;
  prompt_tokens?: number;
  output_tokens?: number;
  completion_tokens?: number;
  input_tokens_details?: Details;
  prompt_tokens_details?: Details;
  output_tokens_details?: Details;
  completion_tokens_details?: Details;
}

export interface Order {
  model: string;
  size: string;
  quality: string;
  prompt: string;
  n: number;
  references: number;
}

const firstGeneration = new Map([
  ['gpt-image-1', { text: 5, image: 10, output: 40, cache: 0.25 }],
  ['gpt-image-1-mini', { text: 2, image: 2.5, output: 8, cache: 0.1 }],
  ['gpt-image-1.5', { text: 5, image: 8, output: 32, cache: 0.25 }],
]);

// https://developers.openai.com/api/docs/guides/image-generation/#calculating-costs
function outputTokens(model: string, quality: string, size: string) {
  const tier = ['low', 'medium', 'high', 'xhigh', 'max'].indexOf(quality);
  if (model.startsWith('gpt-image-1')) {
    let tokens = [408, 1584, 6240];
    if (size === '1024x1024') tokens = [272, 1056, 4160];
    if (size === '1536x1024') tokens = [400, 1568, 6208];
    return tokens[tier] ?? tokens[2];
  }
  const [width, height] = size.split('x').map(Number);
  const extended = model.startsWith('gpt-image-2.');
  const edge = (extended ? [16, 24, 48, 64, 96] : [16, 48, 96])[tier] ?? 96;
  const pixels = Math.min(width * height || 8294400, 8294400);
  const ratio = Math.min(width, height) / Math.max(width, height) || 1;
  const short = ratio * edge;
  // The calculator rounds half tiles to the nearest even integer.
  const tiles = short % 2 === 0.5 ? Math.floor(short) : Math.round(short);
  const tokens = Math.ceil((edge * tiles * (2000000 + pixels)) / 4000000);
  return model.startsWith('gpt-image-2.6') ? Math.ceil(tokens * ([4.2, 3.3][tier] ?? 1)) : tokens;
}

const count = (value?: number) => (value && Number.isSafeInteger(value) && value > 0 ? value : 0);

export type ImageCost = { tokenType: 'prompt' | 'completion'; amount: number; credits: number };

interface Price {
  free: boolean;
  priced: boolean;
  estimate: (quality?: string) => number;
  cost: (
    answer: { usage?: ImageUsage; quality?: string; size?: string },
    gateway: number,
    delivered: number,
    returned: number,
  ) => ImageCost[];
}
export function imagePrice(
  order: Order,
  baseUrl: string,
  key: string,
  endpoints?: Partial<TEndpoint>[],
): Price {
  const model = order.model.replace(/^(azure|openai)\//, '').replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const legacy = firstGeneration.get(model);
  const known = legacy != null || /^gpt-image-2(?:\.[56]-(flare|sunburst))?$/.test(model);
  const address = baseUrl.replace(/\/$/, '');
  const matches = (endpoints ?? []).filter(
    (e) => extractBaseURL(extractEnvVariable(e.baseURL ?? ''))?.replace(/\/$/, '') === address,
  );
  const keyed = matches.filter(
    (e) => key && extractEnvVariable(resolveCustomEndpointSecrets(e).apiKey ?? '') === key,
  );
  const candidates = keyed.length ? keyed : matches;
  const rates = candidates.map((e) => {
    const exact = Object.entries(e.tokenConfig ?? {}).find(
      ([name]) => extractEnvVariable(name) === order.model,
    )?.[1];
    const named =
      exact ||
      e.models?.default?.some(
        (item) => extractEnvVariable(typeof item === 'string' ? item : item.name) === order.model,
      );
    const free =
      e.freeOfCharge || (exact?.prompt === 0 && exact.completion === 0 && !exact.cacheRead);
    return { free, exact, named, fallback: e.tokenConfig?.['*'] };
  });
  const named = rates.filter((entry) => entry.named);
  const paid = (named.length ? named : rates).filter((entry) => !entry.free);
  const free = rates.length > 0 && !paid.length;
  const exact = paid.find((entry) => entry.exact)?.exact;
  const admin = exact ?? (!known ? paid.find((entry) => entry.fallback)?.fallback : undefined);
  const text = Math.abs(admin?.prompt ?? legacy?.text ?? 5);
  const image = Math.abs(admin?.prompt ?? legacy?.image ?? 8);
  const cache = legacy?.cache ?? 0.25;
  const read = Math.abs(admin?.cacheRead ?? text * cache);
  const cachedImage = admin ? read : image * cache;
  const output = Math.abs(admin?.completion ?? legacy?.output ?? 30);
  const textOutput = !admin && model === 'gpt-image-1.5' ? 10 : output;
  const priced = known || admin != null;

  function picture(quality = order.quality, size = order.size) {
    const tokens = outputTokens(model, quality, size);
    const cost = tokens * output;
    if (admin || !legacy) return cost;
    // The published high tier differs from rounding the output token cost.
    if (model === 'gpt-image-1' && quality !== 'low' && quality !== 'medium')
      return size === '1024x1024' ? 167000 : 250000;
    return Math.round(cost / 1000) * 1000;
  }

  function estimate(quality = order.quality) {
    if (!priced || free) return 0;
    const perImage = Math.max(picture(quality), outputTokens(model, quality, order.size) * output);
    // UTF-8 bytes bound text tokens. Allow high fidelity plus input tiles for each reference.
    return Math.ceil(
      order.n * perImage +
        Buffer.byteLength(order.prompt) * Math.max(text, read) +
        order.references * 8192 * Math.max(image, cachedImage),
    );
  }

  const cost: Price['cost'] = (answer, gateway, delivered, returned) => {
    if (free) return [];
    const fraction = delivered / returned;
    const completion = (amount: number, credits: number) => ({
      tokenType: 'completion' as const,
      amount,
      credits,
    });
    if (!exact && Number.isSafeInteger(Math.ceil(gateway * 1e6)) && gateway > 0) {
      return [completion(delivered, gateway * 1e6 * fraction)];
    }
    if (!priced) return [];
    const u = answer.usage;
    const input = u?.input_tokens_details ?? u?.prompt_tokens_details;
    const out = u?.output_tokens_details ?? u?.completion_tokens_details;
    const generated =
      count(u?.output_tokens) ||
      count(u?.completion_tokens) ||
      count(out?.image_tokens) + count(out?.text_tokens);
    const total =
      count(u?.input_tokens) ||
      count(u?.prompt_tokens) ||
      count(input?.image_tokens) + count(input?.text_tokens);
    const images = Math.max(
      0,
      Math.min(
        total,
        count(input?.image_tokens) || (order.references ? total - count(input?.text_tokens) : 0),
      ),
    );
    const words = total - images;
    const cachedText = Math.min(
      words,
      count(
        input?.cached_tokens_details?.text_tokens ??
          input?.cached_text_tokens ??
          input?.cached_tokens,
      ),
    );
    const cached = Math.min(
      images,
      count(input?.cached_tokens_details?.image_tokens ?? input?.cached_image_tokens) ||
        Math.max(0, count(input?.cached_tokens) - cachedText),
    );
    const prompt =
      (words - cachedText) * text +
      cachedText * read +
      (images - cached) * image +
      cached * cachedImage;
    const textOut = Math.min(generated, count(out?.text_tokens));
    const result = generated
      ? completion(
          generated * fraction,
          ((generated - textOut) * output + textOut * textOutput) * fraction,
        )
      : completion(delivered, delivered * picture(answer.quality, answer.size));
    return total
      ? [
          { tokenType: 'prompt' as const, amount: total * fraction, credits: prompt * fraction },
          result,
        ]
      : [result];
  };
  return { estimate, cost, free, priced: priced || free };
}
