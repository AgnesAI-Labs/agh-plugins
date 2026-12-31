---
name: workbuddy-draw-video
description: Generate one short video through WorkBuddy, with duration and reference-frame rules, wait handling and credit safety.
---

# WorkBuddy video generation

`workbuddy_draw_video` spends real credits. A video call is slower and more expensive than an image call, and it is billed per generated clip.

## Before calling

1. Confirm the region and the login with `workbuddy_accounts`. A missing credential is a stop condition, not a retry condition.
2. Quote the multiplier from `workbuddy_gateway_catalogue` for the chosen region and the duration the user asked for.
3. Confirm the prompt, the duration and the aspect ratio in one short message. Video is the surface where a wrong prompt is most expensive.

## Arguments

- `prompt` (required): the shot description, including motion ("slow push in", "pan left").
- `region`: `cn` or `global`; the account that pays.
- `seconds`: 1–30, default 5. Longer clips cost more; do not extend a duration the user did not ask for.
- `image` / `last_image` / `reference_images`: first-frame reference as a `data:` or `https:` URL. A reference frame constrains the result; mention that in the reply.
- `model`: only when named by the user.

## Authorising the charge

Every call must carry `confirmSpend: true`; without it the tool refuses and sends nothing. Confirm the prompt, region and seconds with the user first, then pass the flag on that call.

## Waiting

The upstream may take minutes. The tool waits up to its own bound and then returns either a result URL or a clear timeout message.

- On timeout, do not immediately re-submit: the clip may still be generating and a resubmit can bill twice.
- Ask the user whether to wait, then call again only if they agree.
- If the response has no direct URL, say that the request was accepted and give the upstream text; do not invent a link.

## After the call

- Return the video URL, duration and region.
- Relay refusals and login expiries verbatim.
- A refusal naming a missing credential or a rejected size means nothing was sent and nothing was billed; report it plainly.

## Safety

- One clip per confirmed request.
- No account name, uid or token in prompts or replies.
- Never present a still frame or an earlier clip as the new result.
