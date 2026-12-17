import { GoogleAuth } from 'google-auth-library';
import { logger } from '@librechat/data-schemas';
import type { AxiosInstance, AxiosRequestConfig } from 'axios';
import type { GoogleSTTConfig } from 'librechat-data-provider';
import type { AudioFileInfo } from '~/types';
import { getVertexMultiRegionEndpoint } from '~/endpoints/google/llm';
import { configuredRequestBudget } from '~/utils/timeouts';
import { applySSRFSafeAgentIfDirect } from '~/auth/agent';
import { applyAxiosProxyConfig } from '~/utils/proxy';
import { getSafeErrorMetadata } from '~/utils/errors';
import { detachOnAbort } from '~/utils/promises';

type Auth = Pick<GoogleAuth, 'getAccessToken'>;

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

function languageHint(language?: string): string | undefined {
  if (typeof language !== 'string' || !/^[a-z]{2,3}(-|$)/i.test(language.trim())) {
    return;
  }
  try {
    return Intl.getCanonicalLocales(language.trim())[0];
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
  if (!Array.isArray(parts)) {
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
  keyFile,
  auth,
}: {
  http: Pick<AxiosInstance, 'post'>;
  keyFile?: string;
  auth?: Auth;
}) {
  return async function transcribe(
    config: GoogleSTTConfig,
    { audioBuffer, audioFile, language }: Recording,
    allowedAddresses?: string[],
    budget: ReturnType<typeof configuredRequestBudget> = configuredRequestBudget(
      undefined,
      'speechMs',
    ),
  ): Promise<string> {
    const { projectId, location, model, mode, customVocabulary } = config;
    const host = getVertexMultiRegionEndpoint(location);
    if (!host) {
      throw new Error('Invalid Google STT location');
    }
    const url = `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${location}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
    const hint = languageHint(language);

    try {
      budget.signal.throwIfAborted();
      auth ??= new GoogleAuth({
        keyFile,
        scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      });
      // Stop waiting at the speech deadline without cancelling a shared credential refresh.
      const token = await detachOnAbort(auth.getAccessToken(), budget.signal);
      budget.signal.throwIfAborted();
      if (!token) {
        throw new Error('Google STT requires an access token');
      }
      const options: AxiosRequestConfig = {
        ...budget,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      };
      applyAxiosProxyConfig(options, url);
      applySSRFSafeAgentIfDirect(options, url, allowedAddresses);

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
