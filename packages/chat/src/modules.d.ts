/** KaTeX's stylesheet and its copy-as-TeX script are loaded for their effect and export nothing. */
declare module 'katex/dist/katex.min.css';
declare module 'katex/dist/contrib/copy-tex.js';

declare const __PACKED_CHAT__: boolean;

declare module '@librechat/chat/locales/*.json' {
  const messages: Record<string, string>;
  export default messages;
}
