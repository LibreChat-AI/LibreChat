import { existsSync } from 'node:fs';
import { GoogleAuth } from 'google-auth-library';
import { logger } from '@librechat/data-schemas';
import type { AxiosInstance, AxiosRequestConfig } from 'axios';
import type { GoogleSTTConfig } from 'librechat-data-provider';
import type { SpeechTransport, AudioFileInfo } from '~/types';
import {
  getGoogleKeyPath,
  getVertexProjectId,
  hasServiceKeyCredentials,
} from '~/endpoints/google/auth';
import { getVertexMultiRegionEndpoint, resolveVertexMultiRegion } from '~/endpoints/google/llm';
import { configuredRequestBudget } from '~/utils/timeouts';
import { getSafeErrorMetadata } from '~/utils/errors';
import { applySpeechTransport } from '../speech';
import { detachOnAbort } from '~/utils/promises';
import { loadServiceKey } from '~/utils/key';

type Auth = Pick<GoogleAuth, 'getAccessToken' | 'getProjectId'>;

type Recording = {
  audioBuffer: Buffer;
  audioFile: Pick<AudioFileInfo, 'mimetype'>;
  language?: string;
};

type Part = {
  text?: string;
  thought?: boolean;
  audioTranscription?: { text?: string };
};

type Transcription = {
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{ finishReason?: string; content?: { parts?: Part[] } }>;
};

async function createAuth(env: NodeJS.ProcessEnv): Promise<GoogleAuth> {
  const source = getGoogleKeyPath(env);
  const scopes = ['https://www.googleapis.com/auth/cloud-platform'];
  // Match Vertex chat's file, inline JSON and base64 service key formats.
  if (env.GOOGLE_SERVICE_KEY_FILE || existsSync(source)) {
    const credentials = await loadServiceKey(source);
    if (credentials && hasServiceKeyCredentials(credentials)) {
      return new GoogleAuth({ credentials, projectId: credentials.project_id, scopes });
    }
    if (env.GOOGLE_SERVICE_KEY_FILE || !credentials) {
      throw new Error('Invalid Google service credentials');
    }
  }
  // An absent or empty default auth.json leaves Application Default Credentials in charge.
  return new GoogleAuth({ scopes });
}

async function resolveDeployment(env: NodeJS.ProcessEnv, auth?: Auth) {
  const client = auth ?? (await createAuth(env));
  const projectId = getVertexProjectId(env) ?? (await client.getProjectId());
  if (!projectId || projectId === '.' || projectId === '..') {
    throw new Error('Missing or invalid Vertex project');
  }
  return { client, projectId };
}

function languageHint(language?: string): string | undefined {
  const hint = typeof language === 'string' ? language.trim() : '';
  if (!/^[a-z]{2,3}(-|$)/i.test(hint)) {
    return;
  }
  try {
    return Intl.getCanonicalLocales(hint)[0];
  } catch {
    return;
  }
}

function audioType(mime: string): string {
  const type = mime.split(';')[0].trim().toLowerCase();
  switch (type) {
    case 'audio/mp4':
    case 'audio/x-m4a':
      return 'audio/m4a';
    case 'audio/wave':
    case 'audio/x-wav':
      return 'audio/wav';
    case 'audio/x-flac':
      return 'audio/flac';
    case 'application/ogg':
    case 'audio/vorbis':
      return 'audio/ogg';
    default:
      return type;
  }
}

function transcript(data: Transcription): string {
  if (data.promptFeedback?.blockReason) {
    throw new Error('Google STT blocked the recording');
  }
  const candidate = data.candidates?.[0];
  if (!candidate || (candidate.finishReason && candidate.finishReason !== 'STOP')) {
    throw new Error('Google STT did not complete the transcript');
  }
  const parts = candidate.content?.parts;
  if (!Array.isArray(parts) || parts.every((part) => part.thought)) {
    throw new Error('Google STT returned no transcript');
  }
  let text = '';
  for (const part of parts) {
    if (part.thought) {
      continue;
    }
    // Text chunks retain their own whitespace. Separate transcription segments are utterances.
    if (typeof part.text === 'string' && part.text) {
      text += part.text;
    } else if (typeof part.audioTranscription?.text === 'string') {
      text += (text ? ' ' : '') + part.audioTranscription.text;
    } else if (part.text !== '') {
      throw new Error('Google STT returned an invalid transcript');
    }
  }
  return text.trim();
}

/** One deployment identity for recorded audio, independent of the selected chat model. */
export function createGoogleSTT({
  http,
  env,
  auth,
}: {
  http: Pick<AxiosInstance, 'post'>;
  env: NodeJS.ProcessEnv;
  auth?: Auth;
}) {
  // Share discovery across recordings, but allow a later request to retry a failed lookup.
  let deployment: ReturnType<typeof resolveDeployment> | undefined;

  return async function transcribe(
    config: GoogleSTTConfig,
    { audioBuffer, audioFile, language }: Recording,
    transport?: SpeechTransport,
    budget: ReturnType<typeof configuredRequestBudget> = configuredRequestBudget(
      undefined,
      'speechMs',
    ),
  ): Promise<string> {
    const { model, mode, customVocabulary } = config;
    const location = config.location ?? resolveVertexMultiRegion(env.GOOGLE_LOC ?? '');
    const host = getVertexMultiRegionEndpoint(location);
    if (!host || (location !== 'eu' && location !== 'us')) {
      throw new Error('Google STT requires GOOGLE_LOC or speech.stt.google.location in eu or us');
    }
    const hint = languageHint(language);

    try {
      budget.signal.throwIfAborted();
      deployment ??= resolveDeployment(env, auth).catch((error) => {
        deployment = undefined;
        throw error;
      });
      const { client, projectId } = await detachOnAbort(deployment, budget.signal);
      budget.signal.throwIfAborted();
      const url = `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${location}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
      // Stop waiting at the speech deadline without cancelling a shared credential refresh.
      const token = await detachOnAbort(client.getAccessToken(), budget.signal);
      budget.signal.throwIfAborted();
      if (!token) {
        throw new Error('Google STT requires an access token');
      }
      const options: AxiosRequestConfig = {
        ...budget,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      };
      applySpeechTransport(options, url, transport);

      const inlineData = {
        mimeType: audioType(audioFile.mimetype),
        data: audioBuffer.toString('base64'),
      };
      const audioTranscriptionConfig = {
        mode: mode ?? 'VERBATIM',
        ...(hint && { languageCodes: [hint] }),
        ...(customVocabulary?.length && { customVocabulary }),
      };
      const response = await http.post<Transcription>(
        url,
        {
          contents: [{ role: 'user', parts: [{ inlineData }] }],
          generationConfig: { audioTranscriptionConfig },
        },
        options,
      );
      if (response.status !== 200) {
        throw new Error('Unexpected Google STT response');
      }
      return transcript(response.data);
    } catch (error) {
      logger.error('[STT] Google transcription failed', getSafeErrorMetadata(error));
      throw new Error('Google STT request failed');
    }
  };
}
