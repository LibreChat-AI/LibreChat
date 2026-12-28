import { ToolInputError } from '~/tools/format';

/**
 * The whole of a stored image, from the download stream of any file strategy. Stops reading as
 * soon as it passes `maxBytes`, whatever the file record said about its size.
 */
export async function readImageStream(
  stream: AsyncIterable<Buffer | string>,
  maxBytes: number = Number.POSITIVE_INFINITY,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) {
      throw new ToolInputError('The image is too large to edit by area.');
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}
