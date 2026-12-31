# ModelGo provider for AGH

Registers the ModelGo gateway as a model provider in AGH:

- a streaming model adapter that calls each model on the protocol it advertises —
  OpenAI Chat Completions (`/v1/chat/completions`), OpenAI Responses
  (`/v1/responses`) or Anthropic Messages (`/v1/messages`) — with text, reasoning,
  native tool calls, image input and usage;
- a contributed `modelgo` route and model catalog: `GET /v1/models` read with the
  key, each model's protocols from `GET /v1/models/{model}/endpoints`, otherwise
  the shipped `data/model-profiles.json` catalog;
- published list prices per million tokens from the shipped `data/official-prices.json`:
  the vendor's own `models` table and the checked `catalog_verified` table are merged,
  and an entry priced in another currency than the file's is left out rather than
  compared as if converted, so the picker shows a real cost for every priced model;
- per-model reasoning control: `thinkingLevelMap` and `compat` stay on the model, and a
  requested level is sent as the Messages API `thinking` budget, an OpenAI
  `reasoning_effort`, or the model's own `thinking` switch for dialects such as DeepSeek;
- `modelgo_list_models` and `modelgo_list_image_models` to read what the key may use;
- `modelgo_generate_image` to generate images and save them as files;
- `modelgo_site_info` for local diagnostics.

## Configuration

The plugin reads its settings from the plugin row configuration:

| field | default | meaning |
| --- | --- | --- |
| `baseURL` | `https://api.modelgo.ai` | ModelGo site root, with or without `/v1`. |
| `apiKeyEnv` | `MODELGO_API_KEY` | Environment variable holding the API key. |
| `catalogTtlMs` | `600000` | How long a fetched model list is reused. |
| `imageModel` | empty | Default image model for `modelgo_generate_image`. |
| `imageDir` | system temp `modelgo-images` | Where generated images and their prompt records are saved. |

Create a key in the ModelGo console at <https://console.modelgo.ai> and export it
under `apiKeyEnv` before starting AGH. A credential the host binds to the
`modelgo` route takes precedence over the environment variable.

## Protocol per model

The gateway refuses a call made on a protocol a model does not advertise, so the
wire API is taken from the model's `public_protocols` when the endpoints listing is
reachable, preferring the shipped profile's choice while the site allows it
(`openai_chat_completions` → OpenAI Chat Completions, `openai_responses` → OpenAI
Responses, `anthropic_messages` → Anthropic Messages). A model the listing shows on
no chat protocol is not offered in the picker. Without a key, the shipped catalog
decides: Claude models are called on the Messages API at the site root, everything
else on OpenAI Chat Completions under `/v1`.

## Images

Three gateway protocols are spoken, chosen from what the site advertises for the
model: `modelgo_images` (`POST /v1/modelgo/images`, preferred because it names
refused parameters), `openai_images` (`POST /v1/images/generations`) and
`gemini_generate_content_managed` (`POST /v1beta/models/{model}:generateContent`).
`size`, `aspect_ratio`, `resolution` and `quality` are sent only where the model's
protocol documents them — FLUX models take `aspect_ratio`, `resolution` and `quality`
on `openai_images` instead of a pixel size — and an unknown or unsupported argument is
reported, with the values the model does accept, before anything is charged.

The tool returns **file paths**, not image blocks: an image block would be replayed
to the conversation model on every later request, and a model without image input
refuses the whole conversation then. Files are written `0600`, sniffed for their
real type (PNG, JPEG, WebP, GIF), and a prompt record is kept beside each one.

## Scope

The provider route, the catalog, per-model protocol and capability resolution,
streaming, the shipped price table and image generation are implemented. Parts of
the source that belong to the desktop client shell are not ported: the in-window
settings pages and web client screens, the macOS voice call bar, the local
session-log Insight scan, and the plugin auto-updater. Those need a host window, a
macOS audio bridge or the desktop client's own session logs, which this host
exposes to plugins only through its own page and daemon surfaces.

## License

MIT. The bundled catalog and price table are derived from the public ModelGo client
profiles and price catalog.
