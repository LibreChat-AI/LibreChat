import type { ArtifactBoundary } from '~/artifacts/update';
import { getArtifactContent, findAllArtifacts } from '~/artifacts/update';

export type MissionMarkdownLoader = () => Promise<string | undefined>;

type Message = Parameters<typeof findAllArtifacts>[0];

type MessageStore = {
  getMessages: (
    filter: Record<string, unknown>,
    select: string,
    options: { sort: { createdAt: -1 }; limit?: number },
  ) => Promise<Message[]>;
};

function markdown(artifact: ArtifactBoundary): string | undefined {
  const source = artifact.text.slice(artifact.start, artifact.end);
  const openingEnd = source.indexOf('\n');
  if (openingEnd < 0) {
    return undefined;
  }
  const opening = source.slice(0, openingEnd);
  if (!/^:::artifact\{[^}]*identifier="mission-plan"/.test(opening)) {
    return undefined;
  }
  const body = getArtifactContent(artifact);
  return body?.trim() ? body : undefined;
}

/** Loads the current canonical plan without asking the model to copy a long Markdown string. */
export function createMissionMarkdownLoader({
  store,
  conversationId,
  ownerId,
}: {
  store: MessageStore;
  conversationId?: string;
  ownerId: string;
}): MissionMarkdownLoader | undefined {
  if (!conversationId) {
    return undefined;
  }

  return async () => {
    const marker = ':::artifact\\{[^}]*identifier="mission-plan"';
    const messages = await store.getMessages(
      {
        conversationId,
        user: ownerId,
        $or: [{ 'content.text': { $regex: marker } }, { text: { $regex: marker } }],
      },
      'content text createdAt',
      { sort: { createdAt: -1 } },
    );
    for (const message of messages) {
      const artifacts = findAllArtifacts(message);
      for (let index = artifacts.length - 1; index >= 0; index--) {
        const artifact = artifacts[index];
        const body = markdown(artifact);
        if (body !== undefined) {
          return body;
        }
      }
    }
    return undefined;
  };
}
