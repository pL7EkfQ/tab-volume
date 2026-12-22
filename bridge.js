// Content script (isolated world). Relays between the popup/worker and hook.js,
// which cannot see chrome.* APIs.
(function () {
  'use strict';

  var state = { factor: 1, muted: false };
  var reported = false;

  function push() {
    window.postMessage(
      { source: 'tabvolume-ext', type: 'apply', factor: state.factor, muted: state.muted },
      '*'
    );
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || data.source !== 'tabvolume-page') return;

    // Media in this frame held at 100% while boosting, and why.
    if (data.type === 'noboost') {
      chrome.runtime.sendMessage({ type: 'noboost', reason: data.reason }).catch(function () {});
      return;
    }
    if (data.type !== 'media') return;

    // Re-send the current factor: media that appeared after the last apply
    // starts at 1 until we tell the page otherwise.
    push();

    if (reported) return;
    reported = true;
    chrome.runtime.sendMessage({ type: 'media' }).catch(function () {});
  });

  chrome.runtime.onMessage.addListener(function (message) {
    if (!message || message.type !== 'apply') return;
    state = { factor: message.factor, muted: message.muted };
    push();
  });

  chrome.runtime
    .sendMessage({ type: 'hello' })
    .then(function (saved) {
      if (saved) state = saved;
      push();
      // hook.js may have loaded first and announced before we were listening.
      window.postMessage({ source: 'tabvolume-ext', type: 'ping' }, '*');
    })
    .catch(function () {});
})();
