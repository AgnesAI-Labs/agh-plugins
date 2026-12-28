# agh-plugin-wallpaper-engine-parallax

Cursor-driven 3D parallax: the background, the mascot, the native UI regions
(transcript, composer, sidebar, user bubbles) and element groups contributed by other
plugins travel a small distance that depends on the pointer position relative to the
screen centre.

Converted from the upstream storefront package `wallpaper-engine-parallax` 1.5.6 (MIT).

## Unit

Every layer stores one number: **the maximum displacement as a percentage of the screen's
longest diagonal**. A pointer resting in a screen corner moves the layer by exactly that
percentage of the diagonal; `0` means the layer does not move at all.

```
offset(axis) = -1 * (pointer(axis) - centre(axis)) * pct / 50
```

The sign is "symmetric about the centre": pointer top-right moves the layer bottom-left.
UI regions use the same sign as the background, so they read as nearer when their
percentage is larger. The background additionally grows by `1 + pct / 50` so no
background shows at the edge once it is shifted.

Defaults (source `PARALLAX_*` constants): background `1`, transcript `1.2`, composer `1.8`,
sidebar `1.6`, bubble `1.4`, smoothing `85`, plugin groups `1`. `parallaxMascot` is a
**switch**, not a depth: the mascot follows the background percentage.

## Browser half (`src/client.js`)

`agnes.clientDescriptors` loads the client module with lifetime `profile`. It:

- listens to `pointermove`, `resize` and `visibilitychange` (all passive; no DOM node is
  created and no input is intercepted);
- eases each layer toward its target by `1 - smooth/100` of the remaining distance per
  frame, scaled by the real frame delta;
- stops the frame loop once the remaining displacement is below `0.25px` (`1px` after
  180ms without pointer movement) and schedules no frame while the page is hidden;
- snaps UI regions to whole device pixels with hysteresis (`0.25px` dead band, `0.75px`
  sticky start) and removes `translate` at zero, because a present `translate` would
  become the containing block of `position: fixed` descendants;
- moves the sidebar and the composer with `position: relative` + `left`/`top` instead,
  which does not create that containing block;
- leaves a group holding a `position: fixed` descendant alone, treats subtrees above 400
  nodes as unverified (they keep moving), moves nested groups once (outermost wins) but
  lets user bubbles ride on top of the transcript, capped to the most recent 24;
- discovers plugin groups from `[data-slot]` anchors (skipping settings/plugin/shell
  slots), with one distance per slot and an independent switch;
- only queries public anchors: `[data-agnes-region="transcript|composer|sidebar"]`,
  `[data-chat-flow-kind="user|steering"]` and `[data-slot]`.

The settings panel is a workbench panel (`3D 效果`) with the master switch, the background
slider and mascot switch, the UI switch plus four region sliders, the plugin switch with
one slider per discovered group, and the smoothing slider. Values persist in the browser
profile; no backend service is involved.

There is no wallpaper image layer in this host, so the background percentage feeds the
coefficients and the padding factor but has no node to translate; the visible motion comes
from the UI regions and the plugin groups.

## Tool

`parallax_offsets` (read-only) returns the same arithmetic for one pointer position:
`ratio` (the coefficient the settings ask for), `active` (master switch and non-zero),
`maxPx`, `offsetX`/`offsetY`, the background `scale`, `easingBase`/`smooth`, and one row
per plugin group. Missing settings fall back to the defaults above; stored plugin depths
are clamped to `[0, 10]` and never rounded.
