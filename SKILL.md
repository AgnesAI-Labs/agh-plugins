# Reasoning effort

Use this skill when a model's thinking levels are missing, incomplete, or
mismatched in the active configuration, or when the user asks why an effort
level is rejected.

## Procedure

1. Ask (or read) the provider route id and the model id, for example
   `custom` / `glm-5.2`.
2. Call the `reasoning_effort_guide` tool with those two values. Add
   `declaredLevels` when the model directory already lists levels, and
   `baseURL` when the route points at an Aliyun MaaS host.
3. The tool returns the diagnosis plus a paste-ready YAML block. It never
   writes configuration: present the block and let the user paste it into the
   `models` list of the active configuration document.
4. Choose the paste mode from the result:
   - `replace`: the block starts with the existing `- id:` head, so replace the
     whole entry and no user field is dropped.
   - `insert`: the entry carries fields the generator cannot round-trip, so
     paste only the field block under the existing `- id:` line.

## Level rules

- Display levels are the keys under `reasoningEfforts`; values are the exact
  wire values the endpoint accepts. Levels not named are treated as
  unsupported, so never add a guess.
- Known built-in maps:
  - `glm-5.2`: `minimal`, `low`, `medium`, `high` (wire values identical),
    `compat.thinkingFormat: openai`, `supportsReasoningEffort: true`.
  - `kimi/kimi-k3` and `kimi-k3`: `low`, `high`, `max`, same compat block.
- An unknown model gets the commented template block; keep `compat` commented
  unless the endpoint is known to require it.

## Endpoint caveat

`baseURL` values on `*.maas.aliyuncs.com` or `*.dashscope.aliyuncs.com` reject
the `developer` message role. Leave `supportsDeveloperRole` disabled for those
routes; a failed agent request with the system role is the usual symptom.

## Deliberate silence

A model whose entry sets `reasoningEfforts: false` is intentionally disabling
levels. Never propose a block for it, and never flag a nonempty directory level
set as wrong just because it differs from the knowledge base.
