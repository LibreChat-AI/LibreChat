type Ref = { file_id?: string } | null | undefined;

/**
 * The file references a message carries: its uploads and attachments, and content parts such as a
 * provider file, a generated image or the files of a steer.
 */
export type FileReferences = {
  files?: Ref[];
  attachments?: Ref[];
  content?: { file?: Ref; image_file?: Ref; file_id?: string; files?: Ref[] }[] | string;
};

/** Every file id a message references, in every shape a message stores one. */
export function referencedFileIds(message: FileReferences): string[] {
  const parts = Array.isArray(message.content) ? message.content : [];
  return [
    ...(message.files ?? []),
    ...(message.attachments ?? []),
    ...parts.flatMap((part) => [
      part?.file,
      part?.image_file,
      { file_id: part?.file_id },
      ...(Array.isArray(part?.files) ? part.files : []),
    ]),
  ]
    .map((file) => file?.file_id)
    .filter((id): id is string => typeof id === 'string');
}
