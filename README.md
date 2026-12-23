# ModelGo provider for AGH

Registers the ModelGo gateway as a model provider in AGH:

- a streaming model adapter for ModelGo's OpenAI-compatible chat endpoint, with tool calls, reasoning output and image input;
- a contributed `modelgo` route and model catalog, read from `GET /v1/models` when a key is available and otherwise from the shipped `data/model-profiles.json` catalog;
- `modelgo_list_models` to read the site's catalog;
- `modelgo_generate_image` to generate images through ModelGo;
- `modelgo_site_info` for local diagnostics.

## Configuration

The plugin reads its settings from the plugin row configuration:

| field | default | meaning |
| --- | --- | --- |
| `baseURL` | `https://api.modelgo.ai` | ModelGo site root, with or without `/v1`. |
| `apiKeyEnv` | `MODELGO_API_KEY` | Environment variable holding the API key. |
| `catalogTtlMs` | `600000` | How long a fetched model list is reused. |
| `imageModel` | empty | Default image model for `modelgo_generate_image`. |

Create a key in the ModelGo console at <https://console.modelgo.ai> and export it under `apiKeyEnv` before starting AGH. A credential the host binds to the `modelgo` route takes precedence over the environment variable.

The route is contributed to the picker as `modelgo`. Without a key the shipped catalog is still offered, and any chat request returns a readable message saying which variable to set.

## Tools

- `modelgo_list_models` — read the model ids served for the key.
- `modelgo_generate_image` — generate 1–4 images and return them inline. Each call is billed by ModelGo.
- `modelgo_site_info` — report the configured site and key presence. No network request.

## License

MIT. The bundled model catalog is derived from the public ModelGo client profiles.
