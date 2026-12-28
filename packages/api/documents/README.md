# @librechat/documents

The document parsers of LibreChat as a program that reads one file and ends. A host starts it once
per file, in a process with only the rights that this file needs.

It reads the text of PDF, DOCX, PPTX, XLSX, XLS, XLSB, ODS and ODT files, renders the HTML previews
of DOCX, PPTX, CSV and spreadsheets, and counts the pages of a PDF. The results equal those of the
LibreChat server built from the same commit.

## Running it

Put the file into an empty directory as `input` and the job next to it as `job.json`, then start
the program there:

```sh
node node_modules/@librechat/documents/dist/worker.cjs
```

| `operation`  | Other fields                                             | `result.json`                                               |
| ------------ | -------------------------------------------------------- | ----------------------------------------------------------- |
| `text`       | `name`, `mimeType`                                       | `{ "ok": true, "segments": [{ "kind", "index", "text" }] }` |
| `preview`    | `name`, `mimeType`, optional `offline`, `metafileLimits` | `{ "ok": true, "html": "..." }`                             |
| `page-count` |                                                          | `{ "ok": true, "pages": 3 }`                                |

A PDF gives one segment of kind `page` per page, every other format one of kind `document`. With
`offline`, a preview does not load a viewer from a CDN.

A file that cannot be read gives `{ "ok": false, "code": "..." }` with one of `INPUT_LIMIT`,
`DECOMPRESSION_LIMIT`, `STRUCTURE_LIMIT`, `ENCRYPTED_DOCUMENT`, `EMPTY_OUTPUT`,
`UNSUPPORTED_FORMAT` or `INVALID_DOCUMENT`. The exit code is 0 in both cases. Without a
`result.json`, the program was ended early.

The program needs Node.js 22 or newer, read access to its own `dist` directory, and read and write
access to the working directory. It starts threads, but no other process, and uses no network and no
environment variables. Limits on time and memory are up to the host.

## Releases

`.github/workflows/documents.yml` builds the package on `dev` and publishes a new patch version when
the build differs from the last release. Raise the minor version in `package.json` when the job or
the result format changes.
