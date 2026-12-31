import { ContentTypes, withoutFilePlaceholders } from 'librechat-data-provider';
import type { SearchResultData, StoredContentPart, TMessage } from 'librechat-data-provider';
import type { VisualWords } from './visual/text';
import {
  SPAN_REGEX,
  CLEANUP_REGEX,
  COMPOSITE_REGEX,
  STANDALONE_PATTERN,
  INVALID_CITATION_REGEX,
} from './markdown/citations';
import { withoutResourceMarkers } from './markdown/resources';
import { parseWakeupMessage } from './parts/wakeup';
import { visualsToText } from './visual/text';

/*
 * The text a message copies as: its text parts, with web-search citations resolved into numbered
 * references and a sources footer. Shared by every surface that copies a message, so the app and
 * an embedded chat put the same text on the clipboard.
 */

const EMPTY_RESERVED: ReadonlySet<string> = new Set();

type Source = {
  link: string;
  title: string;
  attribution?: string;
  type: string;
  typeIndex: number;
  citationKey: string; // Used for deduplication
};

/** The fields of a search result a citation reads, whatever kind of result it is. */
type CitedSource = {
  link?: string;
  title?: string;
  name?: string;
  attribution?: string;
  source?: string;
};

/** The results of one kind a search turn returned, by the collection a citation names. */
function resultsOf(data: SearchResultData, collection: string): CitedSource[] | undefined {
  switch (collection) {
    case 'organic':
      return data.organic;
    case 'references':
      return data.references;
    case 'topStories':
      return data.topStories;
    case 'images':
      return data.images;
    case 'videos':
      return data.videos;
    case 'news':
      return data.news;
    default:
      return undefined;
  }
}

/** The result a citation points at: a turn's results of one kind, at an index. */
function citedSource(
  data: SearchResultData | undefined,
  collection: string,
  index: number,
): CitedSource | undefined {
  return data ? resultsOf(data, collection)?.[index] : undefined;
}

const refTypeMap: Record<string, string> = {
  search: 'organic',
  ref: 'references',
  news: 'topStories',
  /** File-search sources share the `references` collection, as `useCitation` reads them. */
  file: 'references',
  image: 'images',
  video: 'videos',
};

/** What a copy is built from: a message's text or content parts and the search results it cites. */
export type ClipboardSource = Partial<Pick<TMessage, 'text' | 'content'>> & {
  searchResults?: { [key: string]: SearchResultData };
  /**
   * The surface draws UI resources at their markers, so the copy of a reply leaves those markers
   * out. A prompt keeps them, as a marker its author typed is shown as typed.
   */
  resources?: boolean;
  /** Who wrote it. Unsaid, content parts are read as a reply's and bare `text` as a prompt's. */
  isCreatedByUser?: boolean;
  /** The words a visual is written out with, in the reader's language. English without them. */
  words?: VisualWords;
};

function getPartText(part: StoredContentPart): string {
  if (part?.type !== ContentTypes.TEXT) {
    return '';
  }

  return typeof part.text === 'string' ? part.text : (part.text?.value ?? '');
}

function getMessageParts({
  text,
  content,
  resources,
  isCreatedByUser,
  words,
}: ClipboardSource): string[] {
  const bare = !Array.isArray(content) || content.length === 0;
  const isReply = !(isCreatedByUser ?? bare);
  const read = (written: string) => {
    if (!isReply) {
      return written;
    }
    return visualsToText(resources === true ? withoutResourceMarkers(written) : written, words);
  };
  if (bare) {
    const messageText = read(text ?? '');
    return messageText.length > 0 ? [messageText] : [];
  }

  const parts: string[] = [];
  for (const part of content) {
    const partText = read(getPartText(part));
    if (partText.length > 0) {
      parts.push(partText);
    }
  }

  return parts;
}

export type CitationSegment = {
  text: string;
  /**
   * Generated citation markers in this segment, which must not resolve as
   * markdown references. Scoped per segment: each is its own document, so a
   * legitimate `[1]` reference in one part is unaffected by a citation numbered
   * `1` in another.
   */
  reserved: ReadonlySet<string>;
};

/** One entry per rendered text part, plus the citation footer when there is one. */
export type ClipboardContent = CitationSegment[];

export function buildClipboardContent({
  text,
  content,
  searchResults,
  resources,
  isCreatedByUser,
  words,
}: ClipboardSource): ClipboardContent {
  const parts = getMessageParts({ text, content, resources, isCreatedByUser, words });

  if (!searchResults || Object.keys(searchResults).length === 0) {
    return parts.map((part) => ({
      text: part.replace(INVALID_CITATION_REGEX, '').replace(CLEANUP_REGEX, ''),
      reserved: EMPTY_RESERVED,
    }));
  }

  const processor = createCitationProcessor(searchResults);
  const segments = parts.map((part) => processor.process(part));

  if (processor.citations.size === 0) {
    return segments;
  }

  const sortedCitations = Array.from(processor.citations.entries()).sort(
    (a, b) => a[1].referenceNumber - b[1].referenceNumber,
  );
  const citationList = sortedCitations
    .map(([, citation]) => `[${citation.referenceNumber}] ${citation.link}\n`)
    .join('');

  /**
   * The footer is its own segment rather than an addition to the last one: a
   * segment ending in an unclosed construct, an interrupted code fence most of
   * all, would otherwise swallow the sources into it.
   */
  segments.push({
    text: `\nCitations:\n${citationList}`,
    reserved: new Set(sortedCitations.map(([, citation]) => `${citation.referenceNumber}`)),
  });

  return segments;
}

export function buildClipboardText(source: ClipboardSource): string {
  return buildClipboardContent(source)
    .map((segment) => segment.text)
    .join('\n');
}

export function hasCopyableText(source: ClipboardSource): boolean {
  return buildClipboardText(source).trim().length > 0;
}

export type MessageClipboardSource = ClipboardSource &
  Partial<Pick<TMessage, 'error'>> & {
    /** Set by callers that render through a fixed renderer rather than the authorship default. */
    variant?: 'full' | 'lite';
  };

/** Mirror the rendered task results, never the hidden host prompt, when
 *  copying a wake-up. User-submitted lookalikes retain their original content. */
export function getMessageClipboardSource(message?: TMessage | null): MessageClipboardSource {
  const display = parseWakeupMessage(message ?? undefined);
  if (display != null) {
    return {
      text: display.tasks.map((task) => task.result).join('\n\n'),
      isCreatedByUser: false,
      variant: 'lite',
    };
  }
  return {
    text: message?.text,
    content: withoutFilePlaceholders(message?.content, message?.files),
    isCreatedByUser: message?.isCreatedByUser,
    error: message?.error,
  };
}

/**
 * Citation numbering is shared across every text part of a message, while each
 * part is formatted on its own: on screen each renders through its own Markdown
 * instance, so a construct must not span two of them.
 */
function createCitationProcessor(searchResults: { [key: string]: SearchResultData }) {
  // Maps citation keys to their info including reference numbers
  const citations = new Map<
    string,
    {
      referenceNumber: number;
      link: string;
      title?: string;
      source: Source;
    }
  >();

  // Map to track URLs to citation keys for deduplication
  const urlToCitationKey = new Map<string, string>();

  let nextReferenceNumber = 1;

  const process = (text: string): CitationSegment => {
    /** Markers emitted into this text, which must not resolve as references. */
    const reserved = new Set<string>();
    let formattedText = text;

    // Step 1: Process highlighted text first (simplify by just making it bold in markdown)
    formattedText = formattedText.replace(SPAN_REGEX, (match) => {
      const text = match.replace(/\\ue203|\\ue204|\ue203|\ue204/g, '');
      return `**${text}**`;
    });

    // Step 2: Find all standalone citations and composite citation blocks
    const allCitations: Array<{
      turn: string;
      type: string;
      index: string;
      position: number;
      fullMatch: string;
      isComposite: boolean;
    }> = [];

    // Find standalone citations
    let standaloneMatch: RegExpExecArray | null;
    const standaloneCopy = new RegExp(STANDALONE_PATTERN.source, 'g');
    while ((standaloneMatch = standaloneCopy.exec(formattedText)) !== null) {
      allCitations.push({
        turn: standaloneMatch[1],
        type: standaloneMatch[2],
        index: standaloneMatch[3],
        position: standaloneMatch.index,
        fullMatch: standaloneMatch[0],
        isComposite: false,
      });
    }

    // Find composite citation blocks
    let compositeMatch: RegExpExecArray | null;
    const compositeCopy = new RegExp(COMPOSITE_REGEX.source, 'g');
    while ((compositeMatch = compositeCopy.exec(formattedText)) !== null) {
      const block = compositeMatch[0];
      const blockStart = compositeMatch.index;

      // Extract individual citations within the composite block
      let citationMatch: RegExpExecArray | null;
      const citationPattern = new RegExp(STANDALONE_PATTERN.source, 'g');
      while ((citationMatch = citationPattern.exec(block)) !== null) {
        allCitations.push({
          turn: citationMatch[1],
          type: citationMatch[2],
          index: citationMatch[3],
          position: blockStart + citationMatch.index,
          fullMatch: block, // Store the full composite block
          isComposite: true,
        });
      }
    }

    // Sort citations by their position in the text
    allCitations.sort((a, b) => a.position - b.position);

    // Step 3: Process each citation and build the reference mapping
    const processedCitations = new Set<string>();
    const replacements: Array<[string, string]> = [];
    const compositeCitationsMap = new Map<string, number[]>();

    for (const citation of allCitations) {
      const { turn, type, index, fullMatch, isComposite } = citation;
      const searchData = searchResults[turn];

      if (!searchData) continue;

      const dataType = refTypeMap[type.toLowerCase()] || type.toLowerCase();
      const idx = parseInt(index, 10);

      // Get source data, skipping a citation with no matching data
      const sourceData = citedSource(searchData, dataType, idx);
      if (!sourceData) {
        continue;
      }
      const sourceUrl = sourceData.link || '';

      // Skip if no link
      if (!sourceUrl) continue;

      // Check if this URL has already been cited
      let citationKey = urlToCitationKey.get(sourceUrl);

      // If not, create a new citation key
      if (!citationKey) {
        citationKey = `${turn}-${dataType}-${idx}`;
        urlToCitationKey.set(sourceUrl, citationKey);
      }

      const source: Source = {
        link: sourceUrl,
        title: sourceData.title || sourceData.name || '',
        attribution: sourceData.attribution || sourceData.source || '',
        type: dataType,
        typeIndex: idx,
        citationKey,
      };

      // Skip if already processed this citation in a composite block
      if (isComposite && processedCitations.has(fullMatch)) {
        continue;
      }

      let referenceText = '';

      // Check if this source has been cited before
      let existingCitation = citations.get(citationKey);

      if (!existingCitation) {
        // New citation
        existingCitation = {
          referenceNumber: nextReferenceNumber++,
          link: source.link,
          title: source.title,
          source,
        };
        citations.set(citationKey, existingCitation);
      }

      if (existingCitation) {
        // For composite blocks, we need to find all citations and create a combined reference
        if (isComposite) {
          // Parse all citations in this composite block if we haven't processed it yet
          if (!processedCitations.has(fullMatch)) {
            const compositeCitations: number[] = [];
            let citationMatch: RegExpExecArray | null;
            const citationPattern = new RegExp(STANDALONE_PATTERN.source, 'g');

            while ((citationMatch = citationPattern.exec(fullMatch)) !== null) {
              const cTurn = citationMatch[1];
              const cType = citationMatch[2];
              const cIndex = citationMatch[3];
              const cDataType = refTypeMap[cType.toLowerCase()] || cType.toLowerCase();

              const cSource = citedSource(searchResults[cTurn], cDataType, parseInt(cIndex, 10));
              if (cSource && cSource.link) {
                // Check if we've already created a citation for this URL
                const cUrl = cSource.link;
                let cKey = urlToCitationKey.get(cUrl);

                if (!cKey) {
                  cKey = `${cTurn}-${cDataType}-${cIndex}`;
                  urlToCitationKey.set(cUrl, cKey);
                }

                let cCitation = citations.get(cKey);

                if (!cCitation) {
                  cCitation = {
                    referenceNumber: nextReferenceNumber++,
                    link: cSource.link,
                    title: cSource.title || cSource.name || '',
                    source: {
                      link: cSource.link,
                      title: cSource.title || cSource.name || '',
                      attribution: cSource.attribution || cSource.source || '',
                      type: cDataType,
                      typeIndex: parseInt(cIndex, 10),
                      citationKey: cKey,
                    },
                  };
                  citations.set(cKey, cCitation);
                }

                if (cCitation) {
                  compositeCitations.push(cCitation.referenceNumber);
                }
              }
            }

            // Sort and deduplicate the composite citations
            const uniqueSortedCitations = [...new Set(compositeCitations)].sort((a, b) => a - b);

            // Create combined reference numbers for all citations in this composite
            for (const num of uniqueSortedCitations) {
              reserved.add(`${num}`);
            }
            referenceText =
              uniqueSortedCitations.length > 0
                ? uniqueSortedCitations.map((num) => `[${num}]`).join('')
                : '';

            processedCitations.add(fullMatch);
            compositeCitationsMap.set(fullMatch, uniqueSortedCitations);
            replacements.push([fullMatch, referenceText]);
          }

          // Skip further processing since we've handled the entire composite block
          continue;
        } else {
          // Single citation
          reserved.add(`${existingCitation.referenceNumber}`);
          referenceText = `[${existingCitation.referenceNumber}]`;
          replacements.push([fullMatch, referenceText]);
        }
      }
    }

    // Step 4: Apply all replacements (from longest to shortest to avoid nested replacement issues)
    replacements.sort((a, b) => b[0].length - a[0].length);
    for (const [pattern, replacement] of replacements) {
      formattedText = formattedText.replace(pattern, replacement);
    }

    // Step 5: Remove any orphaned composite blocks at the end of the text
    // This prevents the [1][2][3][4] list that might appear at the end if there's a composite there
    formattedText = formattedText.replace(/\n\s*\[\d+\](\[\d+\])*\s*$/g, '');

    // Step 6: Clean up any remaining citation markers
    formattedText = formattedText.replace(INVALID_CITATION_REGEX, '');
    formattedText = formattedText.replace(CLEANUP_REGEX, '');

    return { text: formattedText, reserved };
  };

  return { process, citations };
}
