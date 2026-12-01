# Gateway Model Refresh for ZCode

[Русская версия](README.md)

A local ZCode plugin that discovers models exposed by an existing personal gateway and adds new model IDs to ZCode's provider configuration. It includes a refresh panel, optional catalog auto-refresh, and an opt-in inference check for newly discovered models.

## What it does

- Reads existing personal provider endpoints, API keys, and API headers from ZCode's provider configuration. Credentials are used only by the local plugin process.
- Discovers model IDs from the provider's `/models` endpoint for OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages configurations.
- Adds only model IDs that are not already configured for that provider. Existing model settings, manual overrides, and unrelated provider settings are preserved.
- Coordinates writes with ZCode's provider-config lock, writes atomically, and creates a private `.gateway-refresh.backup` beside the provider config before changes.
- Optionally verifies newly discovered models with one small inference request each. This is off by default and may consume provider credits.
- Optionally writes a per-model manual profile that removes the top-level `thinking` request field for models whose gateway rejects it (for example, LiteLLM `UnsupportedParamsError: openai does not support parameters: ['thinking']`). This is off by default and only affects the models added or upgraded in that run.
- Optionally refreshes the model catalog every 15 minutes while the plugin server is running. This is off by default and does not send inference requests.

The catalog endpoint establishes that the provider lists a model. It does not certify that the model accepts every ZCode parameter, such as `thinking`, or that every model feature works. Successful inference checks only verify a minimal protocol request. The optional `thinking` removal targets one known failure mode and does not prove general compatibility.

## Requirements

- ZCode with MCP App panel support.
- Node.js 22 or later for building and running the included tests.
- A personal ZCode provider configured with a supported API type, Base URL, and API key.

The plugin package bundles its runtime server and web panel. Installed use does not require the project `node_modules` directory.

## Build and test

```sh
npm ci
npm run build
npm test
npm run check
npm run validate:plugin
```

`npm test` includes a local HTTP gateway fixture and launches the built MCP server in a separate temporary directory. It does not call a real gateway or spend credits. `npm run validate:plugin` invokes the ZCode CLI's plugin manifest validator and expects `zcode` on `PATH` or a path in `ZCODE_CLI`.

For this workspace's Electron-bundled Node runtime, the equivalent commands are available through the installed ZCode executable with `ELECTRON_RUN_AS_NODE=1`.

## Install from a local marketplace

This project includes `plugins/marketplace.json`, with the plugin at `plugins/gateway-model-refresh`.

1. Open **Plugin Marketplace → Add → Add Plugin Marketplace**.
2. Select this repository's `plugins` directory as the local market root.
3. Open **Personal → dev-zcode-gateway-refresh-9c6707e5** and install **Gateway Model Refresh**.
4. Check **Settings → Plugins** to manage the installation.
5. In a new task, select the installed `gateway-model-refresh` skill and ask it to open the gateway model refresh panel.
6. Choose `MAIN` and press **Refresh models**.

A refresh queries the configured gateway. The plugin does not change the provider's server-side LiteLLM settings.

## Publish a GitHub marketplace

Push the repository to GitHub and add the repository (or its supported Git source URL) in **Plugin Marketplace → Add → Add Plugin Marketplace**. Confirm that the marketplace manifest is at the selected market root. The root `plugins/marketplace.json` is intended for local development; for a dedicated public market, use the root `marketplace.json` and source paths such as `./plugins/gateway-model-refresh`.

Do not commit `.env` files, API keys, provider configs, local plugin data, dependencies, or your ZCode profile. The repository ignore file excludes those paths.

## Limitations

- The plugin updates a ZCode personal provider config using ZCode's currently observed `schemaVersion: 1` format. Unknown schema versions fail closed. Changes to ZCode's provider storage format may require an update.
- Gateway authentication supports the configured API key and string API headers. Provider-specific authentication methods and request signing are not implemented.
- Catalog formats are expected to return a `data` or `models` array. Cursor pagination is supported for responses with `has_more`.
- Redirects are rejected so a configured API key is not forwarded to a redirected destination.
- Probing each model is optional because it sends inference requests and may incur charges.
- The `thinking` removal option is specific to a top-level `thinking` field on the OpenAI-compatible body. It is not a general request-transformation system, and it does not change provider-side gateway configuration.

## License

MIT. See [LICENSE](LICENSE). Third-party notices and licenses are included with the built plugin under `plugins/gateway-model-refresh/licenses/`.
