# Local Agent Workbench

A small, opt-in reference Agent Plugin for local, inspectable AI workflows. It uses the installed MCP SDK and Zod from a LibreChat source checkout, and optionally the MCP Apps browser SDK. It requires no network endpoint, credentials, external service, database, or runtime installation.

It adds one Skill, one stdio MCP server, six tools, and one optional shared sandboxed App:

| Tool                 | Purpose                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| `review_preference`  | Prepare a redacted prompt/chosen/rejected candidate for manual review.                          |
| `create_work_order`  | Create a portable work record with acceptance criteria.                                         |
| `advance_work_order` | Validate a transition, revision and self-reported evidence on a supplied record.                |
| `lint_prose`         | Highlight illustrative German/English style patterns by exact offsets.                          |
| `check_evidence`     | Check exact supplied quotations against supplied text, reporting missing and ambiguous matches. |
| `inspect_receipt`    | Inspect declared execution metadata, retain unknowns and compute a content digest.              |

## Install

Use a LibreChat source checkout with its locked dependencies installed and Node in the supported version range.

From the checkout root, copy this example folder into the configured deployment Agent Plugins directory (default: `plugin/`). Do not install into a deployment that disallows operator-installed stdio tools. The plugin must remain under the checkout so Node resolves the existing SDK dependencies. Restart LibreChat and select the `local-workbench` MCP server in the Tool Library. The bundled Skill gives the agent guidance about tool boundaries.

MCP Apps are optional. An operator can enable them through the existing setting:

```yaml
mcpSettings:
  apps: true
```

The same tools return ordinary structured JSON/text without Apps. The server builds the view only after an MCP client advertises the UI extension with the MCP App MIME type. Standard clients (including LibreChat's startup inspection) do not load the App SDK or view files. If the optional bundle cannot be resolved, read, or recognized, the server logs a short diagnostic to stderr and continues with just the six text tools, without advertising UI metadata or a readable UI resource. No new endpoint, configuration secret, authentication integration, database migration, or dependency is required. The plugin does not change application defaults.

For container deployments, explicitly copy or mount the entire plugin folder under the configured plugin directory within `/app` (for example, `./plugin:/app/plugin:ro` and `DEPLOYMENT_PLUGINS_DIR=/app/plugin`). The multi-stage runtime image does not copy `examples/`; neither the sample nor the mount is enabled by default. Keep the image's production `node_modules` accessible: `@modelcontextprotocol/sdk` and `zod` must resolve from the installed plugin. The optional App also requires the compatible `@modelcontextprotocol/ext-apps/app-with-deps` bundle and both view files. Do not mount over `/app` or its dependencies, or install dependencies at runtime. Restart LibreChat after installing the plugin.

## Use

- Ask the assistant to prepare a preference pair using one prompt and two explicit answers. The response is a **candidate**, never an approved training item. Review the redactions manually before preparing local JSON for a downstream training tool. There is deliberately no trainer, network transport or model deployment.
- Ask for a work order with two or more measurable acceptance criteria. Keep the returned portable JSON and supply it when advancing the order. Results are marked ready for review, not independently accepted. The revision is a compatibility check on a carried record, not a distributed lock, identity proof, or authenticated audit trail.
- Ask to lint a draft in German or English. Findings are a small sample rule set, not detection of AI authorship. The view highlights matches; facts are not rewritten.
- Supply short document excerpts and exact quotations to check. Source titles, match offsets and digests refer only to supplied text. Finding a quotation does not verify its claim, authorship, document version or authenticity.
- Supply execution metadata obtained from an operator-approved source. The tool preserves null for unknown served model, usage and fallback data. All values are explicitly caller-declared and unverified; the digest is not a signature.

When Apps are enabled, use the result view to inspect all fields and explicitly prepare a local JSON copy. No tool invokes another service, sends a chat message, saves files, modifies a model, or performs an approval. There is no shared application-side storage or cross-user queue. For confidential inputs use a local, authorized inference endpoint and consider existing conversation retention/sharing settings: local tool execution does not make the surrounding conversation private. The example is not a production DLP system and does not guarantee removal of sensitive material.

## Validation

From the checkout root:

```sh
node --test examples/agent-plugins/local-agent-workbench/workbench.test.mjs
```

The suite checks input bounds, strict schemas, redaction preview, revision errors, exact match offsets, missing data, safe rendering, manual copy preparation, and real MCP stdio tool discovery/calls/resources with and without the UI capability, including isolated installs with an absent or incompatible App bundle. The plugin loader contract is also covered by the API package's plugin example test.

The example does not train a model, connect to a real job queue, read external documents, verify actual provider telemetry, or require access to any organization-specific service. These are explicit extension points for a separate, authorized integration, not features of the example.
