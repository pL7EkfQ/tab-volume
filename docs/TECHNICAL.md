# Tab Volume: technical notes

How the extension works inside, and how to run its tests. For install and use, see the [README](../README.md).

## How it works

Chrome has no API for setting a tab's volume, so the extension changes the
volume of the media elements on the page instead.

`hook.js` runs in the page's own JavaScript context and replaces the `volume`
property on `HTMLMediaElement.prototype`:

- the **setter** records the value the page asked for, then writes
  `page_value * factor` to the element
- the **getter** returns the value the page asked for, not the scaled one

That second part is why a site's own volume control keeps working. YouTube's
slider still does what it says; the extension's slider scales on top of it.

Sound made with the Web Audio API never touches `volume`, so `hook.js` also
patches `AudioNode.prototype.connect`. Anything a page sends to an
`AudioContext`'s speakers goes through one extra gain node per context,
whose gain is the factor. Media elements fed into a context with
`createMediaElementSource` are left at the page's volume, so they are only
scaled once.

An element's `volume` cannot go above 1, so above 100% `hook.js` uses Web
Audio for the elements the page has not routed itself. It makes one
`AudioContext` of its own per page and feeds each element through its own
gain node to the speakers:

- a normal element goes through `createMediaElementSource`. Its `volume` is
  set to 1 and the gain node carries `page_value * factor`.
- an element playing a `MediaStream` (calls, e.g. Google Meet) goes through
  `createMediaStreamSource` instead. The element keeps playing at `volume`
  0, and the gain node also follows the element's `muted`. It goes to 0
  while the element is paused, emptied or ended (Chrome also pauses an
  element removed from the page). A stream with no audio track yet is
  boosted once a track is added.

Only media from the page's own origin is boosted this way, plus `blob:` and
`data:` URLs (made by the page itself) and media loaded with CORS
(`crossOrigin` set).

An element that cannot be boosted plays at 100%, as it would without boost.
Web Audio sound made by the page needs nothing extra: its gain node simply
goes up to 2.

The rest is plumbing:

| File | Role |
| --- | --- |
| `hook.js` | Patches `volume` and Web Audio, tracks media, applies the factor |
| `bridge.js` | Content script; relays between `chrome.*` APIs and `hook.js` |
| `worker.js` | Stores each tab's and saved site's volume, re-applies it after navigation |
| `popup.*` | The tab list and sliders |

Volumes live in `chrome.storage.session`, keyed by tab id. They survive
navigating within a tab, and are gone when the tab closes or the browser
quits. Nothing about those tabs is written to disk.

Remembered sites are the exception: they go to `chrome.storage.local`, keyed
by hostname, which is on disk. When a page loads, a remembered value for its
site wins over the tab's own value.

## Tests

Run from the project folder:

```
node test/hook.test.mjs
node test/worker.test.mjs
```

`hook.test.mjs` covers the part worth covering: that scaling, muting, and
read-back are correct when the page and the extension both set volume, that
Web Audio output is routed through the extra gain node, which elements
are boosted above 100% and how, that a boosted stream goes silent when the
page stops it, and which reason the popup is sent and when. It stubs a
minimal `HTMLMediaElement` and Web Audio classes rather than pulling in a DOM
library.

`worker.test.mjs` runs `worker.js` against a small fake `chrome` object and
checks remembered sites: saving and forgetting, that a change reaches every
tab of the site and no other, and that a saved site wins on page load. It
also checks that `set` is clamped to 0–200%, and that installing removes
the old `boost` setting.
