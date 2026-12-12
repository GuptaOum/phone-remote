---
name: pinch-zoom
description: Zoom in or out on the user's Android phone with the Phone Remote `zoom` tool, a two-finger pinch. Use when the user asks to zoom a map, photo, web page or document on their phone, or when something there is too small to read or a map needs to show a wider area.
---

# Pinch to zoom

`zoom(deviceId, direction, x?, y?, amount?)` pinches with two fingers.

- `direction: "in"` magnifies; `"out"` shows a wider area.
- `x`, `y` (0.0-1.0) is the point to zoom on. Default is the middle. On a map
  with a bottom sheet open, aim at the visible map, for example `y: 0.25`.
- `amount` 0.1-1 sets how strong one pinch is (default 0.6).

Zoom once or twice, then look: `take_screenshot`, since map and photo content
is not in the UI tree. Stop when you can read what the user asked about. For
"which area is this on the map", zoom **out** until the locality names show.

If nothing changes, that screen may not support pinching (most Settings screens
and lists do not). If the tool is missing or says the phone build cannot pinch,
the Phone Remote app on the phone needs updating.

Encrypted or unencrypted follows the rule in the `phone-remote` skill.
