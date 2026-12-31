export interface TransactionData {
  /** Given by a writer that may repeat the insert. The same row is recorded once. */
  _id?: string;
  user: string;
  conversationId?: string;
  /** Saved agent that made this model call, when usage collection was enabled. */
  agentId?: string;
  tokenType: 'prompt' | 'completion' | 'credits';
  model?: string;
  context?: string;
  valueKey?: string;
  rate?: number;
  rawAmount?: number;
  tokenValue?: number;
  inputTokens?: number;
  writeTokens?: number;
  write1hTokens?: number;
  write12hTokens?: number;
  readTokens?: number;
  messageId?: string;
  inputTokenCount?: number;
  rateDetail?: Record<string, number>;
  /** The API key whose run spent the tokens. */
  keyId?: string;
}
