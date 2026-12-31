---
name: workbuddy-draw-image
description: Generate or edit one image through WorkBuddy, with price confirmation, region choice, size limits and readable failure handling.
---

# WorkBuddy image generation

`workbuddy_draw_image` spends real credits from the user's own WorkBuddy account, one image per call. Never call it to "see what happens".

## Before calling

1. Check the region. `cn` and `global` are separate accounts and separate balances; never assume the other region's credits pay for this one.
2. Check the login. If `workbuddy_accounts` shows no usable credential for the region, stop and ask the user to set WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN, or to write the token into agh-connect-workbuddy/tokens/<region>.json. Do not retry the tool hoping for a different answer.
3. Quote the cost. `workbuddy_gateway_catalogue` lists the region's models and their credit multipliers; the multiplier is charged per image, and a larger size or an image-to-image request may cost more than a plain text-to-image call.
4. Get confirmation for the first image of a session, or whenever the user has not already asked for that exact image.

## Arguments

- `prompt` (required): what the image should show. Keep it concrete; a vague prompt wastes a paid call.
- `region`: `cn` or `global`, default `cn`. Pass the region the user actually has credits in.
- `size`: `1024x1024` for square, `1280x720` for wide, `720x1280` for portrait. Stay inside the limits the region model supports.
- `image`: an array of up to four `data:` or `https:` URLs (the upstream accepts arrays only); omit it for text-to-image.
- `model`: only when the user names one; otherwise let the region default apply.

## Authorising the charge

Every call must carry `confirmSpend: true`. The tool refuses without it and sends nothing, so the confirmation is the authorisation step; ask the user once per image, then pass it on that call.

## After the call

- Success: return the image URL and the size actually requested. Keep the prompt short in the reply.
- Failure text from the gateway: quote the reason as given. `401`/`403` means the login expired; `timeout` means the upstream did not answer in time. In both cases do not silently retry — a retry can cost another image.
- A refusal that names the missing credential or a rejected size means nothing was sent and nothing was billed; report that plainly.
- Never describe an image you did not receive, and never reuse a previous URL as if it were a new result.

## Safety

- One call, one image. Do not loop to "improve" a picture without the user asking again.
- Do not put the user's account name, uid or token into a prompt or a reply.
- If the user asks for content that the upstream refuses, relay the refusal; do not rephrase to bypass it.
