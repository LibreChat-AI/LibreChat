const { logger } = require('@librechat/data-schemas');

/**
 * Extracts text content from a chat completion response across providers.
 * Handles OpenAI, Anthropic, Google, Ollama and normalizes to plain text.
 * Strips thinking/reasoning blocks from Anthropic Claude models.
 * @param {any} response - Response from chatCompletion
 * @returns {string|null} Extracted text or null if empty
 */
function extractChatText(response) {
  try {
    if (!response) {
      logger.debug('[llmHelpers] extractChatText received null/undefined');
      return null;
    }

    if (typeof response === 'string') {
      logger.debug('[llmHelpers] extractChatText received plain string, length:', response.length);
      // For Anthropic: strip thinking blocks :::thinking...:::
      let cleaned = response.replace(/:::\s*thinking\s*\n[\s\S]*?\n\s*:::\s*/g, '').trim();
      if (!cleaned) {
        logger.warn('[llmHelpers] Response was only thinking blocks, no actual content');
        return null;
      }
      return cleaned;
    }

    // Log the response shape for debugging
    logger.debug('[llmHelpers] Response shape:', {
      type: typeof response,
      hasText: !!response.text,
      hasChoices: !!response.choices,
      hasContent: !!response.content,
      hasCandidates: !!response.candidates,
      hasMessage: !!response.message,
      keys: typeof response === 'object' ? Object.keys(response || {}).slice(0, 10) : 'N/A',
    });

    // Common normalizations
    if (response.text && typeof response.text === 'string') {
      logger.debug('[llmHelpers] Extracted from response.text, length:', response.text.length);
      return response.text || null;
    }

    // OpenAI-style: { choices: [ { message: { content } } ] }
    if (response.choices?.[0]?.message?.content) {
      const content = response.choices[0].message.content;
      logger.debug(
        '[llmHelpers] Extracted from choices[0].message.content, length:',
        content.length,
      );
      return content || null;
    }

    // OpenAI text completion style
    if (response.choices?.[0]?.text) {
      const text = response.choices[0].text;
      logger.debug('[llmHelpers] Extracted from choices[0].text, length:', text.length);
      return text || null;
    }

    // Direct message structure
    if (response.message?.content && typeof response.message.content === 'string') {
      logger.debug(
        '[llmHelpers] Extracted from message.content, length:',
        response.message.content.length,
      );
      return response.message.content || null;
    }

    // Anthropic-like: { content: [{ type: 'text', text: '...' }] }
    if (Array.isArray(response.content)) {
      const textPart = response.content.find((p) => p && (p.text || p.value));
      if (textPart?.text) {
        logger.debug('[llmHelpers] Extracted from content[].text, length:', textPart.text.length);
        return textPart.text || null;
      }
      if (typeof textPart?.value === 'string') {
        logger.debug('[llmHelpers] Extracted from content[].value, length:', textPart.value.length);
        return textPart.value || null;
      }
    }

    // Google Gemini-like: { candidates: [ { content: { parts: [ { text } ] } } ] }
    if (response.candidates?.[0]?.content?.parts?.[0]?.text) {
      const text = response.candidates[0].content.parts[0].text;
      logger.debug(
        '[llmHelpers] Extracted from candidates[0].content.parts[0].text, length:',
        text.length,
      );
      return text || null;
    }

    // Ollama style: { response: 'text' }
    if (response.response && typeof response.response === 'string') {
      logger.debug(
        '[llmHelpers] Extracted from response.response, length:',
        response.response.length,
      );
      return response.response || null;
    }

    // Fallback: try common fields
    if (typeof response === 'object') {
      const possibleFields = ['output_text', 'output', 'data', 'result', 'answer', 'completion'];
      for (const field of possibleFields) {
        const value = response[field];
        if (typeof value === 'string' && value.trim()) {
          logger.debug(
            `[llmHelpers] Extracted from fallback field '${field}', length:`,
            value.length,
          );
          return value;
        }
      }
    }

    logger.warn('[llmHelpers] Could not extract text from response', {
      keys: Object.keys(response || {}).slice(0, 15),
      type: typeof response,
    });
    return null;
  } catch (err) {
    logger.warn('[llmHelpers] Failed to extract chat text', { error: err.message });
    return null;
  }
}

module.exports = {
  extractChatText,
};
