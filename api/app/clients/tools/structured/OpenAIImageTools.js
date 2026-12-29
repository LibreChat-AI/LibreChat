const axios = require('axios');
const { v4 } = require('uuid');
const OpenAI = require('openai');
const FormData = require('form-data');
const { logger } = require('@librechat/data-schemas');
const { tool } = require('@librechat/agents/langchain/tools');
const { ContentTypes, EImageOutputType } = require('librechat-data-provider');
const {
  formatToolError,
  oaiToolkit,
  assertImagePrompt,
  extractBaseURL,
  readImageResult,
  applyAxiosProxyConfig,
  getOutboundDispatcher,
  configuredRequestBudget,
  getImageGenClientOptions,
  appendImageEditOptions,
  resolveImageEditFiles,
  guardAreaEdit,
  appendAreaParts,
  resolveDownloadPath,
  resolveImageOutputFormat,
} = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getFiles } = require('~/models');

const displayMessage =
  "The tool displayed an image. All generated images are already plainly visible, so don't repeat the descriptions in detail. Do not list download links as they are available in the UI already. The user may download the images by clicking on them, but do not mention anything about downloading to the user.";

/**
 * Replaces unwanted characters from the input string
 * @param {string} inputString - The input string to process
 * @returns {string} - The processed string
 */
function replaceUnwantedChars(inputString) {
  return inputString
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/"/g, '')
    .trim();
}

function returnValue(value) {
  if (typeof value === 'string') {
    return [value, {}];
  } else if (typeof value === 'object') {
    if (Array.isArray(value)) {
      return value;
    }
    return [displayMessage, value];
  }
  return value;
}

function createAbortHandler() {
  return function () {
    logger.debug('[ImageGenOAI] Image generation aborted');
  };
}

/**
 * Creates OpenAI Image tools (generation and editing)
 * @param {Object} fields - Configuration fields
 * @param {ServerRequest} fields.req - Whether the tool is being used in an agent context
 * @param {boolean} fields.isAgent - Whether the tool is being used in an agent context
 * @param {string} fields.IMAGE_GEN_OAI_API_KEY - The OpenAI API key
 * @param {boolean} [fields.override] - Whether to override the API key check, necessary for app initialization
 * @param {MongoFile[]} [fields.imageFiles] - The images to be used for editing
 * @param {string} [fields.imageOutputType] - The image output type configuration
 * @param {string} [fields.fileStrategy] - The file storage strategy
 * @param {(url: string, options?: object) => Promise<Buffer>} [fields.readRemoteFileBuffer] - Guarded remote file reader, for images returned as a URL
 * @returns {Array<ReturnType<tool>>} - Array of image tools
 */
function createOpenAIImageTools(fields = {}) {
  /** @type {boolean} Used to initialize the Tool without necessary variables. */
  const override = fields.override ?? false;
  /** @type {boolean} */
  if (!override && !fields.isAgent) {
    throw new Error('This tool is only available for agents.');
  }
  const { req, readRemoteFileBuffer } = fields;
  const imageOutputType = fields.imageOutputType || EImageOutputType.PNG;
  const appFileStrategy = fields.fileStrategy;

  const getApiKey = () => {
    const apiKey = process.env.IMAGE_GEN_OAI_API_KEY ?? '';
    if (!apiKey && !override) {
      throw new Error('Missing IMAGE_GEN_OAI_API_KEY environment variable.');
    }
    return apiKey;
  };

  let apiKey = fields.IMAGE_GEN_OAI_API_KEY ?? getApiKey();
  const closureConfig = { apiKey };

  const imageModel = process.env.IMAGE_GEN_OAI_MODEL || 'gpt-image-2.5-flare';

  let baseURL = 'https://api.openai.com/v1/';
  if (!override && process.env.IMAGE_GEN_OAI_BASEURL) {
    baseURL = extractBaseURL(process.env.IMAGE_GEN_OAI_BASEURL);
    closureConfig.baseURL = baseURL;
  }

  // Note: Azure may not yet support the latest image generation models
  if (
    !override &&
    process.env.IMAGE_GEN_OAI_AZURE_API_VERSION &&
    process.env.IMAGE_GEN_OAI_BASEURL
  ) {
    baseURL = process.env.IMAGE_GEN_OAI_BASEURL;
    closureConfig.baseURL = baseURL;
    closureConfig.defaultQuery = { 'api-version': process.env.IMAGE_GEN_OAI_AZURE_API_VERSION };
    closureConfig.defaultHeaders = {
      'api-key': apiKey,
      'Content-Type': 'application/json',
    };
    closureConfig.apiKey = apiKey;
  }

  const imageFiles = fields.imageFiles ?? [];

  /**
   * Image Generation Tool
   */
  const imageGenTool = tool(
    async (
      {
        prompt,
        background = 'auto',
        n = 1,
        output_compression = 100,
        quality = 'auto',
        size = 'auto',
      },
      runnableConfig,
    ) => {
      assertImagePrompt(prompt);
      const gate = guardAreaEdit(req, 'image_gen_oai', 'OpenAI image generation');
      if (!gate.ok) {
        return returnValue(gate.message);
      }
      /** @type {OpenAI} */
      const openai = new OpenAI({
        ...closureConfig,
        ...getImageGenClientOptions(req?.config, getOutboundDispatcher),
      });
      const output_format = resolveImageOutputFormat(background, imageOutputType, () => {
        logger.warn(
          '[ImageGenOAI] Transparent background requires PNG or WebP format, defaulting to PNG',
        );
      });

      let resp;
      /** @type {AbortSignal} */
      let derivedSignal = null;
      /** @type {() => void} */
      let abortHandler = null;

      try {
        if (runnableConfig?.signal) {
          derivedSignal = AbortSignal.any([runnableConfig.signal]);
          abortHandler = createAbortHandler();
          derivedSignal.addEventListener('abort', abortHandler, { once: true });
        }

        resp = await openai.images.generate(
          {
            model: imageModel,
            prompt: replaceUnwantedChars(prompt),
            n: Math.min(Math.max(1, n), 10),
            background,
            output_format,
            output_compression:
              output_format === EImageOutputType.WEBP || output_format === EImageOutputType.JPEG
                ? output_compression
                : undefined,
            quality,
            size,
          },
          {
            signal: derivedSignal,
          },
        );
      } catch (error) {
        return returnValue(formatToolError(error, 'OpenAI image generation'));
      } finally {
        if (abortHandler && derivedSignal) {
          derivedSignal.removeEventListener('abort', abortHandler);
        }
      }

      if (!resp) {
        return returnValue(
          'Something went wrong when trying to generate the image. The OpenAI API may be unavailable',
        );
      }

      // GPT image models answer with base64; compatible servers may answer with a URL
      // TODO: handle cost in `resp.usage`
      const image = await readImageResult({
        response: resp,
        format: output_format,
        read: readRemoteFileBuffer,
        baseUrl: baseURL,
        signal: runnableConfig?.signal,
        tool: 'image_gen_oai',
        redact: imageGenTool.redact ?? fields.redact,
        secrets: [apiKey],
      });

      if (!image.ok) {
        return returnValue(image.message);
      }

      const content = [
        {
          type: ContentTypes.IMAGE_URL,
          image_url: {
            url: image.url,
          },
        },
      ];

      const file_ids = [v4()];
      const response = [
        {
          type: ContentTypes.TEXT,
          text: displayMessage + `\n\ngenerated_image_id: "${file_ids[0]}"`,
        },
      ];
      return [response, { content, file_ids }];
    },
    oaiToolkit.image_gen_oai,
  );

  /**
   * Image Editing Tool
   */
  const imageEditTool = tool(
    async (
      { prompt, image_ids, background = 'auto', quality = 'auto', size = 'auto' },
      runnableConfig,
    ) => {
      assertImagePrompt(prompt);

      /** Set when this call edits the image the user selected an area of. */
      const gate = guardAreaEdit(req, 'image_edit_oai', 'OpenAI image editing', image_ids);
      if (!gate.ok) {
        return returnValue(gate.message);
      }
      const area = gate.plan;
      const formData = new FormData();
      formData.append('model', imageModel);
      // formData.append('n', n.toString());
      const output_format = appendImageEditOptions(formData, {
        background,
        configuredOutputFormat: imageOutputType,
        quality,
        size,
        onFallback: () => {
          logger.warn(
            '[ImageEditOAI] Transparent background requires PNG or WebP format, defaulting to PNG',
          );
        },
      });

      /** @type {Record<FileSources, undefined | NodeStreamDownloader<File>>} */
      const streamMethods = {};

      const orderedFiles = await resolveImageEditFiles(area?.ids ?? image_ids, imageFiles, (ids) =>
        getFiles(
          {
            user: req.user.id,
            file_id: { $in: ids },
            height: { $exists: true },
            width: { $exists: true },
          },
          {},
          {},
        ),
      );
      /** @type {AbortSignal | undefined} */
      let derivedSignal;
      /** @type {() => void} */
      let abortHandler = null;

      try {
        let areaNote = '';
        let attachArea = (artifact) => artifact;
        for (const [index, imageFile] of orderedFiles.entries()) {
          /** @type {NodeStream<File>} */
          let stream;
          /** @type {NodeStreamDownloader<File>} */
          let getDownloadStream;
          const source = imageFile.source || appFileStrategy;
          if (!source) {
            throw new Error('No source found for image file');
          }
          if (streamMethods[source]) {
            getDownloadStream = streamMethods[source];
          } else {
            ({ getDownloadStream } = getStrategyFunctions(source));
            streamMethods[source] = getDownloadStream;
          }
          if (!getDownloadStream) {
            throw new Error(`No download stream method found for source: ${source}`);
          }
          stream = await getDownloadStream(req, resolveDownloadPath(imageFile));
          if (!stream) {
            throw new Error('Failed to get download stream for image file');
          }
          if (area && index === 0) {
            ({ note: areaNote, attach: attachArea } = await appendAreaParts(
              formData,
              stream,
              area,
            ));
            continue;
          }
          formData.append('image[]', stream, {
            filename: imageFile.filename,
            contentType: imageFile.type,
          });
        }
        formData.append('prompt', replaceUnwantedChars(prompt) + areaNote);

        /** @type {import('axios').RawAxiosHeaders} */
        let headers = {
          ...formData.getHeaders(),
        };

        if (process.env.IMAGE_GEN_OAI_AZURE_API_VERSION && process.env.IMAGE_GEN_OAI_BASEURL) {
          headers['api-key'] = apiKey;
        } else {
          headers['Authorization'] = `Bearer ${apiKey}`;
        }

        if (runnableConfig?.signal) {
          derivedSignal = AbortSignal.any([runnableConfig.signal]);
          abortHandler = createAbortHandler();
          derivedSignal.addEventListener('abort', abortHandler, { once: true });
        }

        /** @type {import('axios').AxiosRequestConfig} */
        const axiosConfig = {
          headers,
          ...closureConfig,
          ...configuredRequestBudget(req?.config, 'imageGenerationMs', derivedSignal),
          baseURL,
        };

        applyAxiosProxyConfig(axiosConfig, baseURL);

        if (process.env.IMAGE_GEN_OAI_AZURE_API_VERSION && process.env.IMAGE_GEN_OAI_BASEURL) {
          axiosConfig.params = {
            'api-version': process.env.IMAGE_GEN_OAI_AZURE_API_VERSION,
            ...axiosConfig.params,
          };
        }
        const response = await axios.post('/images/edits', formData, axiosConfig);

        const image = await readImageResult({
          response: response.data,
          format: output_format,
          read: readRemoteFileBuffer,
          baseUrl: baseURL,
          signal: derivedSignal,
          tool: 'image_edit_oai',
          redact: imageEditTool.redact ?? fields.redact,
          secrets: [apiKey],
        });
        if (!image.ok) {
          return returnValue(image.message);
        }

        const content = [
          {
            type: ContentTypes.IMAGE_URL,
            image_url: {
              url: image.url,
            },
          },
        ];

        const file_ids = [v4()];
        const textResponse = [
          {
            type: ContentTypes.TEXT,
            text:
              displayMessage +
              `\n\ngenerated_image_id: "${file_ids[0]}"\nreferenced_image_ids: ["${image_ids.join('", "')}"]`,
          },
        ];
        const artifact = { content, file_ids };
        const signing = {
          toolName: 'image_edit_oai',
          setting: req?.config?.fileConfig?.imageGeneration,
        };
        return [textResponse, attachArea(artifact, signing)];
      } catch (error) {
        return returnValue(formatToolError(error, 'OpenAI image editing'));
      } finally {
        if (abortHandler && derivedSignal) {
          derivedSignal.removeEventListener('abort', abortHandler);
        }
      }
    },
    oaiToolkit.image_edit_oai,
  );

  return [imageGenTool, imageEditTool];
}

module.exports = createOpenAIImageTools;
