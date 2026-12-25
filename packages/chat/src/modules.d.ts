/** KaTeX's stylesheet and its copy-as-TeX script are loaded for their effect and export nothing. */
declare module 'katex/dist/katex.min.css';
declare module 'katex/dist/contrib/copy-tex.js';
/** The package's own stylesheets, which the module they belong to loads for their effect. */
declare module '*.css';

declare const __PACKED_CHAT__: boolean;
