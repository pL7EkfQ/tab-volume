# Tab Volume

A Chrome extension that gives every tab its own volume slider.

![Tab Volume popup with a slider for each tab playing audio](docs/screenshot.png)

## Install

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and pick this folder

Click the toolbar icon to see every tab that has audio or video on it, each
with a slider and a mute button. Clicking a tab's title switches to it.

The slider goes from 0% to 200%, with a tick at 100%. Above 100% the
extension boosts the tab through Web Audio (see
[How it works](docs/TECHNICAL.md#how-it-works)). The ↺ button puts a tab
back to 100% and leaves it muted or unmuted as it was.

The star (☆) next to the slider remembers the volume for that tab's site, so
it comes back in new tabs and after a browser restart. While it is on, moving
any slider for that site moves it for every open tab of the site. Click it
again (★) to forget the site. A site is the hostname: `www.example.com` and
`example.com` are separate, `http` and `https` are the same. Only web pages
can be remembered.

## Technical notes

How the extension works and how to run the tests are in
[docs/TECHNICAL.md](docs/TECHNICAL.md).

## Known limits

- **Some media stays at 100% when boosted.** Media from another origin
  without CORS would play as silence through Web Audio, so it is left alone.
  So is everything on a page you have not clicked or typed in yet: Chrome
  keeps the extension's `AudioContext` suspended until then. While a tab is
  above 100% and media that is playing in it is held back like this, its
  row in the popup says why: the media comes from another site, or you need
  to click the page once. If Chrome suspends the extension's `AudioContext`
  later, boosted media goes silent and the popup asks for a click too.
- **Media whose same-origin URL redirects to another site plays as silence
  when boosted.** The page cannot see the final URL, so the extension
  thinks it is safe to boost.
- **A boosted element stays routed through Web Audio** until the page drops
  it, even after you go back below 100%. Stream elements are the exception:
  they go back to normal at 100% or below. If such an element later
  switches to media from another site, it plays as silence until the page
  is reloaded; the popup shows the "from another site" note.
- **A page that calls `createMediaElementSource` on an element already
  boosted gets an error**, as an element can only be routed once. This only
  happens above 100%.
- **On calls, boosting may weaken echo cancellation.** Routing call audio
  through Web Audio may stop Chrome's echo cancellation from working well
  for people listening on speakers. This is untested.
- **Web Audio contexts created before the extension was installed are
  unaffected** in tabs that were already open. Reload the tab to fix it.
- **Tabs already open when you install are only picked up on install.** After
  that, `chrome://` pages, the Web Store, and the PDF viewer are off limits to
  extensions and never appear in the list.
- **A tab appears in the list once media exists on the page**, playing or not.
  It drops off when you navigate to a page without media.

## Support

If Tab Volume is useful to you, you can buy me a coffee:

<a href="https://www.buymeacoffee.com/WNAdia9NlPOhtp7" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="60" width="217" style="height: 60px !important;width: 217px !important;" ></a>
