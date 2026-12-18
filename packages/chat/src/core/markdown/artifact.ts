import { codes, types } from 'micromark-util-symbol';
import {
  asciiAlpha,
  markdownSpace,
  asciiAlphanumeric,
  markdownLineEnding,
  markdownLineEndingOrSpace,
} from 'micromark-util-character';
import type {
  Code,
  State,
  Token,
  Effects,
  Construct,
  Extension,
  TokenType,
  TokenizeContext,
} from 'micromark-util-types';

interface ParserData {
  micromarkExtensions?: Extension[];
}

/** All the plugin reads off the processor it is attached to, so it fits any `unified` major. */
interface Attached {
  data(): unknown;
}

const ARTIFACT_NAME = 'artifact';

interface AttributeTokenTypes {
  attributes: TokenType;
  attributesMarker: TokenType;
  attribute: TokenType;
  attributeId: TokenType;
  attributeIdValue: TokenType;
  attributeClass: TokenType;
  attributeClassValue: TokenType;
  attributeName: TokenType;
  attributeInitializer: TokenType;
  attributeValueLiteral: TokenType;
  attributeValue: TokenType;
  attributeValueMarker: TokenType;
  attributeValueData: TokenType;
}

const CONTAINER_ATTRS: AttributeTokenTypes = {
  attributes: 'directiveContainerAttributes',
  attributesMarker: 'directiveContainerAttributesMarker',
  attribute: 'directiveContainerAttribute',
  attributeId: 'directiveContainerAttributeId',
  attributeIdValue: 'directiveContainerAttributeIdValue',
  attributeClass: 'directiveContainerAttributeClass',
  attributeClassValue: 'directiveContainerAttributeClassValue',
  attributeName: 'directiveContainerAttributeName',
  attributeInitializer: 'directiveContainerAttributeInitializerMarker',
  attributeValueLiteral: 'directiveContainerAttributeValueLiteral',
  attributeValue: 'directiveContainerAttributeValue',
  attributeValueMarker: 'directiveContainerAttributeValueMarker',
  attributeValueData: 'directiveContainerAttributeValueData',
};

const LEAF_ATTRS: AttributeTokenTypes = {
  attributes: 'directiveLeafAttributes',
  attributesMarker: 'directiveLeafAttributesMarker',
  attribute: 'directiveLeafAttribute',
  attributeId: 'directiveLeafAttributeId',
  attributeIdValue: 'directiveLeafAttributeIdValue',
  attributeClass: 'directiveLeafAttributeClass',
  attributeClassValue: 'directiveLeafAttributeClassValue',
  attributeName: 'directiveLeafAttributeName',
  attributeInitializer: 'directiveLeafAttributeInitializerMarker',
  attributeValueLiteral: 'directiveLeafAttributeValueLiteral',
  attributeValue: 'directiveLeafAttributeValue',
  attributeValueMarker: 'directiveLeafAttributeValueMarker',
  attributeValueData: 'directiveLeafAttributeValueData',
};

function consumeSpace(effects: Effects, ok: State, type: TokenType, max?: number): State {
  const limit = max != null ? max - 1 : Number.POSITIVE_INFINITY;
  let size = 0;

  function start(code: Code): State | undefined {
    if (markdownSpace(code)) {
      effects.enter(type);
      return prefix(code);
    }
    return ok(code);
  }

  function prefix(code: Code): State | undefined {
    if (markdownSpace(code) && size++ < limit) {
      effects.consume(code);
      return prefix;
    }
    effects.exit(type);
    return ok(code);
  }

  return start;
}

function consumeArtifactName(effects: Effects, ok: State, nok: State, nameType: TokenType): State {
  let index = 0;

  function start(code: Code): State | undefined {
    if (code !== ARTIFACT_NAME.charCodeAt(0)) {
      return nok(code);
    }
    effects.enter(nameType);
    effects.consume(code);
    index = 1;
    return rest;
  }

  function rest(code: Code): State | undefined {
    if (index < ARTIFACT_NAME.length) {
      if (code !== ARTIFACT_NAME.charCodeAt(index)) {
        return nok(code);
      }
      effects.consume(code);
      index++;
      return rest;
    }
    // Reject longer directive names such as `artifacts` or `artifact-foo`.
    if (code === codes.dash || code === codes.underscore || asciiAlphanumeric(code)) {
      return nok(code);
    }
    effects.exit(nameType);
    return ok(code);
  }

  return start;
}

/**
 * Attribute parser matching `micromark-extension-directive` (with `disallowEol = true`),
 * extended to accept commas between attributes. Returns `nok` unless at least one comma
 * separator was consumed so comma-free directives keep flowing through the upstream
 * extension untouched.
 */
function tokenizeCommaAttributes(
  effects: Effects,
  ok: State,
  nok: State,
  tokens: AttributeTokenTypes,
): State {
  let shortcutType: TokenType;
  let shortcutValueType: TokenType;
  let marker: Code;
  let canComma = false;
  let hasComma = false;

  function start(code: Code): State | undefined {
    if (code !== codes.leftCurlyBrace) {
      return nok(code);
    }
    effects.enter(tokens.attributes);
    effects.enter(tokens.attributesMarker);
    effects.consume(code);
    effects.exit(tokens.attributesMarker);
    return between;
  }

  function between(code: Code): State | undefined {
    if (code === codes.numberSign) {
      shortcutType = tokens.attributeId;
      shortcutValueType = tokens.attributeIdValue;
      return shortcutStart(code);
    }
    if (code === codes.dot) {
      shortcutType = tokens.attributeClass;
      shortcutValueType = tokens.attributeClassValue;
      return shortcutStart(code);
    }
    if (code === codes.colon || code === codes.underscore || asciiAlpha(code)) {
      effects.enter(tokens.attribute);
      effects.enter(tokens.attributeName);
      effects.consume(code);
      return name;
    }
    if (markdownSpace(code)) {
      return consumeSpace(effects, between, types.whitespace)(code);
    }
    if (code === codes.comma && canComma) {
      canComma = false;
      hasComma = true;
      effects.enter(types.whitespace);
      effects.consume(code);
      effects.exit(types.whitespace);
      return between;
    }
    return end(code);
  }

  function shortcutStart(code: Code): State | undefined {
    effects.enter(tokens.attribute);
    effects.enter(shortcutType);
    effects.enter(tokens.attributesMarker);
    effects.consume(code);
    effects.exit(tokens.attributesMarker);
    return shortcutStartAfter;
  }

  function shortcutStartAfter(code: Code): State | undefined {
    if (
      code === codes.eof ||
      code === codes.quotationMark ||
      code === codes.numberSign ||
      code === codes.apostrophe ||
      code === codes.comma ||
      code === codes.dot ||
      code === codes.lessThan ||
      code === codes.equalsTo ||
      code === codes.greaterThan ||
      code === codes.graveAccent ||
      code === codes.rightCurlyBrace ||
      markdownLineEndingOrSpace(code)
    ) {
      return nok(code);
    }
    effects.enter(shortcutValueType);
    effects.consume(code);
    return shortcut;
  }

  function shortcut(code: Code): State | undefined {
    if (
      code === codes.eof ||
      code === codes.quotationMark ||
      code === codes.apostrophe ||
      code === codes.lessThan ||
      code === codes.equalsTo ||
      code === codes.greaterThan ||
      code === codes.graveAccent
    ) {
      return nok(code);
    }
    if (
      code === codes.numberSign ||
      code === codes.dot ||
      code === codes.comma ||
      code === codes.rightCurlyBrace ||
      markdownLineEndingOrSpace(code)
    ) {
      effects.exit(shortcutValueType);
      effects.exit(shortcutType);
      effects.exit(tokens.attribute);
      canComma = true;
      return between(code);
    }
    effects.consume(code);
    return shortcut;
  }

  function name(code: Code): State | undefined {
    if (
      code === codes.dash ||
      code === codes.dot ||
      code === codes.colon ||
      code === codes.underscore ||
      asciiAlphanumeric(code)
    ) {
      effects.consume(code);
      return name;
    }
    effects.exit(tokens.attributeName);
    if (markdownSpace(code)) {
      return consumeSpace(effects, nameAfter, types.whitespace)(code);
    }
    return nameAfter(code);
  }

  function nameAfter(code: Code): State | undefined {
    if (code === codes.equalsTo) {
      effects.enter(tokens.attributeInitializer);
      effects.consume(code);
      effects.exit(tokens.attributeInitializer);
      return valueBefore;
    }
    effects.exit(tokens.attribute);
    canComma = true;
    return between(code);
  }

  function valueBefore(code: Code): State | undefined {
    if (
      code === codes.eof ||
      code === codes.comma ||
      code === codes.lessThan ||
      code === codes.equalsTo ||
      code === codes.greaterThan ||
      code === codes.graveAccent ||
      code === codes.rightCurlyBrace ||
      markdownLineEnding(code)
    ) {
      return nok(code);
    }
    if (code === codes.quotationMark || code === codes.apostrophe) {
      effects.enter(tokens.attributeValueLiteral);
      effects.enter(tokens.attributeValueMarker);
      effects.consume(code);
      effects.exit(tokens.attributeValueMarker);
      marker = code;
      return valueQuotedStart;
    }
    if (markdownSpace(code)) {
      return consumeSpace(effects, valueBefore, types.whitespace)(code);
    }
    effects.enter(tokens.attributeValue);
    effects.enter(tokens.attributeValueData);
    effects.consume(code);
    marker = codes.eof;
    return valueUnquoted;
  }

  function valueUnquoted(code: Code): State | undefined {
    if (
      code === codes.eof ||
      code === codes.quotationMark ||
      code === codes.apostrophe ||
      code === codes.lessThan ||
      code === codes.equalsTo ||
      code === codes.greaterThan ||
      code === codes.graveAccent
    ) {
      return nok(code);
    }
    if (code === codes.comma || code === codes.rightCurlyBrace || markdownLineEndingOrSpace(code)) {
      effects.exit(tokens.attributeValueData);
      effects.exit(tokens.attributeValue);
      effects.exit(tokens.attribute);
      canComma = true;
      return between(code);
    }
    effects.consume(code);
    return valueUnquoted;
  }

  function valueQuotedStart(code: Code): State | undefined {
    if (code === marker) {
      effects.enter(tokens.attributeValueMarker);
      effects.consume(code);
      effects.exit(tokens.attributeValueMarker);
      effects.exit(tokens.attributeValueLiteral);
      effects.exit(tokens.attribute);
      canComma = true;
      return valueQuotedAfter;
    }
    effects.enter(tokens.attributeValue);
    return valueQuotedBetween(code);
  }

  function valueQuotedBetween(code: Code): State | undefined {
    if (code === marker) {
      effects.exit(tokens.attributeValue);
      return valueQuotedStart(code);
    }
    if (code === codes.eof || markdownLineEnding(code)) {
      return nok(code);
    }
    effects.enter(tokens.attributeValueData);
    effects.consume(code);
    return valueQuoted;
  }

  function valueQuoted(code: Code): State | undefined {
    if (code === marker || code === codes.eof || markdownLineEnding(code)) {
      effects.exit(tokens.attributeValueData);
      return valueQuotedBetween(code);
    }
    effects.consume(code);
    return valueQuoted;
  }

  function valueQuotedAfter(code: Code): State | undefined {
    return code === codes.rightCurlyBrace || code === codes.comma || markdownSpace(code)
      ? between(code)
      : end(code);
  }

  function end(code: Code): State | undefined {
    if (code === codes.rightCurlyBrace && hasComma) {
      effects.enter(tokens.attributesMarker);
      effects.consume(code);
      effects.exit(tokens.attributesMarker);
      effects.exit(tokens.attributes);
      return ok;
    }
    return nok(code);
  }

  return start;
}

function tokenizeNonLazyLine(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const lineStart: State = (code) => (this.parser.lazy[this.now().line] ? nok(code) : ok(code));

  const start: State = (code) => {
    effects.enter(types.lineEnding);
    effects.consume(code);
    effects.exit(types.lineEnding);
    return lineStart;
  };

  return start;
}

const nonLazyLine: Construct = {
  tokenize: tokenizeNonLazyLine,
  partial: true,
};

function tokenizeArtifactContainer(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const tail = this.events[this.events.length - 1];
  const initialSize =
    tail && tail[1].type === types.linePrefix ? tail[2].sliceSerialize(tail[1], true).length : 0;
  let sizeOpen = 0;
  let previous: Token | undefined;

  const start: State = (code) => {
    effects.enter('directiveContainer');
    effects.enter('directiveContainerFence');
    effects.enter('directiveContainerSequence');
    return sequenceOpen(code);
  };

  const sequenceOpen: State = (code) => {
    if (code === codes.colon) {
      effects.consume(code);
      sizeOpen++;
      return sequenceOpen;
    }
    if (sizeOpen < 3) {
      return nok(code);
    }
    effects.exit('directiveContainerSequence');
    return consumeArtifactName(effects, afterName, nok, 'directiveContainerName')(code);
  };

  const afterName: State = (code) => {
    if (code !== codes.leftCurlyBrace) {
      return nok(code);
    }
    return tokenizeCommaAttributes(effects, afterAttributes, nok, CONTAINER_ATTRS)(code);
  };

  const afterAttributes: State = (code) => consumeSpace(effects, openAfter, types.whitespace)(code);

  const openAfter: State = (code) => {
    effects.exit('directiveContainerFence');
    if (code === codes.eof) {
      return afterOpening(code);
    }
    if (markdownLineEnding(code)) {
      if (this.interrupt) {
        return ok(code);
      }
      return effects.attempt(nonLazyLine, contentStart, afterOpening)(code);
    }
    return nok(code);
  };

  const afterOpening: State = (code) => {
    effects.exit('directiveContainer');
    return ok(code);
  };

  const contentStart: State = (code) => {
    if (code === codes.eof) {
      effects.exit('directiveContainer');
      return ok(code);
    }
    effects.enter('directiveContainerContent');
    return lineStart(code);
  };

  const lineStart: State = (code) => {
    if (code === codes.eof) {
      return after(code);
    }
    return effects.attempt(
      { tokenize: tokenizeClosingFence, partial: true },
      after,
      initialSize
        ? consumeSpace(effects, chunkStart, types.linePrefix, initialSize + 1)
        : chunkStart,
    )(code);
  };

  const chunkStart: State = (code) => {
    if (code === codes.eof) {
      return after(code);
    }
    const token = effects.enter(types.chunkDocument, {
      contentType: 'document',
      previous,
    });
    if (previous) {
      previous.next = token;
    }
    previous = token;
    return contentContinue(code);
  };

  const contentContinue: State = (code) => {
    if (code === codes.eof) {
      const token = effects.exit(types.chunkDocument);
      this.parser.lazy[token.start.line] = false;
      return after(code);
    }
    if (markdownLineEnding(code)) {
      return effects.check(nonLazyLine, nonLazyLineAfter, lineAfter)(code);
    }
    effects.consume(code);
    return contentContinue;
  };

  const nonLazyLineAfter: State = (code) => {
    effects.consume(code);
    const token = effects.exit(types.chunkDocument);
    this.parser.lazy[token.start.line] = false;
    return lineStart;
  };

  const lineAfter: State = (code) => {
    const token = effects.exit(types.chunkDocument);
    this.parser.lazy[token.start.line] = false;
    return after(code);
  };

  const after: State = (code) => {
    effects.exit('directiveContainerContent');
    effects.exit('directiveContainer');
    return ok(code);
  };

  const tokenizeClosingFence = (
    closingEffects: Effects,
    closingOk: State,
    closingNok: State,
  ): State => {
    let size = 0;
    const disabled = this.parser.constructs.disable.null ?? [];
    return consumeSpace(
      closingEffects,
      closingPrefixAfter,
      types.linePrefix,
      disabled.includes('codeIndented') ? undefined : 4,
    );

    function closingPrefixAfter(code: Code): State | undefined {
      closingEffects.enter('directiveContainerFence');
      closingEffects.enter('directiveContainerSequence');
      return closingSequence(code);
    }

    function closingSequence(code: Code): State | undefined {
      if (code === codes.colon) {
        closingEffects.consume(code);
        size++;
        return closingSequence;
      }
      if (size < sizeOpen) {
        return closingNok(code);
      }
      closingEffects.exit('directiveContainerSequence');
      return consumeSpace(closingEffects, closingSequenceEnd, types.whitespace)(code);
    }

    function closingSequenceEnd(code: Code): State | undefined {
      if (code === codes.eof || markdownLineEnding(code)) {
        closingEffects.exit('directiveContainerFence');
        return closingOk(code);
      }
      return closingNok(code);
    }
  };

  return start;
}

function tokenizeArtifactLeaf(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  function start(code: Code): State | undefined {
    effects.enter('directiveLeaf');
    effects.enter('directiveLeafSequence');
    effects.consume(code);
    return secondColon;
  }

  function secondColon(code: Code): State | undefined {
    if (code === codes.colon) {
      effects.consume(code);
      effects.exit('directiveLeafSequence');
      return consumeArtifactName(effects, afterName, nok, 'directiveLeafName');
    }
    return nok(code);
  }

  function afterName(code: Code): State | undefined {
    if (code !== codes.leftCurlyBrace) {
      return nok(code);
    }
    return tokenizeCommaAttributes(effects, afterAttributes, nok, LEAF_ATTRS)(code);
  }

  function afterAttributes(code: Code): State | undefined {
    return consumeSpace(effects, end, types.whitespace)(code);
  }

  function end(code: Code): State | undefined {
    if (code === codes.eof || markdownLineEnding(code)) {
      effects.exit('directiveLeaf');
      return ok(code);
    }
    return nok(code);
  }

  return start;
}

const artifactContainer: Construct = {
  name: 'artifactDirectiveContainer',
  tokenize: tokenizeArtifactContainer,
  concrete: true,
};

const artifactLeaf: Construct = {
  name: 'artifactDirectiveLeaf',
  tokenize: tokenizeArtifactLeaf,
};

/**
 * micromark syntax extension allowing comma-separated attributes on `:::artifact{...}` and
 * `::artifact{...}` directives (such as JSON-style `{identifier="a", type="b", title="c"}`).
 *
 * Emits the standard `micromark-extension-directive` token types so `mdast-util-directive`
 * produces regular `containerDirective` / `leafDirective` nodes without string preprocessing:
 * code fences, indented code blocks, and inline code stay excluded, and rejected lines remain
 * byte-identical text. Comma-free directives fail immediately and fall through to the upstream
 * directive extension untouched.
 */
export function artifactDirective(): Extension {
  return {
    flow: {
      [codes.colon]: [artifactContainer, artifactLeaf],
    },
  };
}

/**
 * remark plugin enabling {@link artifactDirective}. Must run alongside `remark-directive`,
 * which registers the mdast handlers for the directive tokens this extension emits.
 */
export function remarkArtifactDirective(this: Attached): void {
  const data = this.data() as ParserData;
  const extensions = (data.micromarkExtensions ??= []);
  extensions.push(artifactDirective());
}
