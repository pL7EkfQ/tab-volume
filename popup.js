'use strict';

var container = document.getElementById('tabs');

// Hostnames the user chose to remember, and the rows shown for each host,
// so rows of the same site can be kept in step.
var savedHosts = new Set();
var rowsByHost = new Map();

// Rows by tab id, so a change to a tab's noboost: key reaches its row.
var rowsByTab = new Map();

var NO_BOOST = {
  source: "Can't boost this media past 100% (it comes from another site).",
  click: 'Click anywhere on the page once to allow boost past 100%.'
};

// Same rule as hostOf in worker.js.
function hostOf(url) {
  try {
    var parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname || null;
  } catch (e) {
    return null;
  }
}

function setVolume(tabId, factor, muted) {
  chrome.runtime.sendMessage({ type: 'set', tabId: tabId, factor: factor, muted: muted });
}

function otherRows(host, entry) {
  return (rowsByHost.get(host) || []).filter(function (r) { return r !== entry; });
}

function row(tab, state) {
  var host = hostOf(tab.url);
  var entry = {};
  var el = document.createElement('div');
  el.className = 'tab' + (state.muted ? ' is-muted' : '');

  var head = document.createElement('button');
  head.className = 'head';
  head.title = 'Switch to this tab';

  var icon = document.createElement('img');
  icon.src = tab.favIconUrl || 'icons/16.png';
  icon.alt = '';
  icon.addEventListener('error', function () { icon.src = 'icons/16.png'; });

  var title = document.createElement('span');
  title.className = 'title';
  title.textContent = tab.title || tab.url || 'Untitled';

  head.append(icon, title);
  head.addEventListener('click', function () {
    chrome.tabs.update(tab.id, { active: true });
    chrome.windows.update(tab.windowId, { focused: true });
    window.close();
  });

  var controls = document.createElement('div');
  controls.className = 'controls';

  var mute = document.createElement('button');
  mute.className = 'mute';
  mute.setAttribute('aria-pressed', String(state.muted));
  mute.title = state.muted ? 'Unmute' : 'Mute';
  mute.textContent = state.muted ? '🔇' : '🔊';

  var slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '200';
  slider.step = '1';
  slider.setAttribute('list', 'ticks');
  slider.value = String(Math.round(state.factor * 100));
  slider.setAttribute('aria-label', 'Volume for ' + title.textContent);

  var value = document.createElement('span');
  value.className = 'value';
  value.textContent = slider.value + '%';

  var reset = document.createElement('button');
  reset.className = 'reset';
  reset.title = 'Reset to 100%';
  reset.setAttribute('aria-label', 'Reset to 100%');
  reset.textContent = '↺';

  var note = document.createElement('p');
  note.className = 'note';

  // Nothing to reset while the row is already at 100%. The note only
  // matters while boosting.
  function showReset() {
    reset.disabled = state.factor === 1;
    var text = state.factor > 1 && NO_BOOST[state.noBoost];
    note.textContent = text || '';
    note.hidden = !text;
  }
  showReset();

  entry.showNoBoost = function (reason) {
    state.noBoost = reason;
    showReset();
  };

  function showMuted() {
    el.classList.toggle('is-muted', state.muted);
    mute.setAttribute('aria-pressed', String(state.muted));
    mute.textContent = state.muted ? '🔇' : '🔊';
    mute.title = state.muted ? 'Unmute' : 'Mute';
  }

  // Called on the other rows of a saved site when this one changes.
  entry.show = function (factor, muted) {
    state.factor = factor;
    state.muted = muted;
    slider.value = String(Math.round(factor * 100));
    value.textContent = slider.value + '%';
    showReset();
    showMuted();
  };

  function changed() {
    setVolume(tab.id, state.factor, state.muted);
    if (!savedHosts.has(host)) return;
    otherRows(host, entry).forEach(function (r) { r.show(state.factor, state.muted); });
  }

  slider.addEventListener('input', function () {
    state.factor = Number(slider.value) / 100;
    value.textContent = slider.value + '%';
    showReset();
    if (state.muted) {
      state.muted = false;
      showMuted();
    }
    changed();
  });

  // Back to 100%, muted or not.
  reset.addEventListener('click', function () {
    state.factor = 1;
    slider.value = '100';
    value.textContent = '100%';
    showReset();
    changed();
  });

  mute.addEventListener('click', function () {
    state.muted = !state.muted;
    showMuted();
    changed();
  });

  controls.append(mute, slider, value, reset);

  // Only web pages can be remembered; other rows get no button.
  if (host) {
    var save = document.createElement('button');
    save.className = 'save';

    entry.showSaved = function () {
      var on = savedHosts.has(host);
      save.setAttribute('aria-pressed', String(on));
      save.title = on ? 'Forget ' + host : 'Remember for ' + host;
      save.textContent = on ? '★' : '☆';
    };
    entry.showSaved();

    save.addEventListener('click', function () {
      var on = !savedHosts.has(host);
      if (on) savedHosts.add(host); else savedHosts.delete(host);
      (rowsByHost.get(host) || []).forEach(function (r) { r.showSaved(); });
      // Turning it on makes every tab of the site take this row's volume.
      if (on) otherRows(host, entry).forEach(function (r) { r.show(state.factor, state.muted); });
      chrome.runtime.sendMessage({ type: 'site', tabId: tab.id, saved: on });
    });

    controls.append(save);
    if (!rowsByHost.has(host)) rowsByHost.set(host, []);
    rowsByHost.get(host).push(entry);
  }

  rowsByTab.set(tab.id, entry);
  el.append(head, controls, note);
  return el;
}

async function render() {
  var results = await Promise.all([
    chrome.tabs.query({}),
    chrome.storage.session.get(null),
    chrome.windows.getCurrent(),
    chrome.storage.local.get(null)
  ]);
  var tabs = results[0];
  var store = results[1];
  var currentWindowId = results[2].id;

  savedHosts = new Set();
  rowsByHost = new Map();
  rowsByTab = new Map();
  Object.keys(results[3]).forEach(function (key) {
    if (key.indexOf('site:') === 0) savedHosts.add(key.slice(5));
  });

  var withMedia = tabs.filter(function (tab) {
    return store['media:' + tab.id] === true || tab.audible;
  });

  withMedia.sort(function (a, b) {
    var aHere = a.windowId === currentWindowId ? 0 : 1;
    var bHere = b.windowId === currentWindowId ? 0 : 1;
    return aHere - bHere || a.windowId - b.windowId || a.index - b.index;
  });

  container.textContent = '';

  if (withMedia.length === 0) {
    var empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'No tabs with audio or video.';
    container.append(empty);
    return;
  }

  withMedia.forEach(function (tab) {
    var saved = store['vol:' + tab.id] || { factor: 1, muted: false };
    var state = { factor: saved.factor, muted: saved.muted, noBoost: store['noboost:' + tab.id] };
    container.append(row(tab, state));
  });
}

chrome.storage.onChanged.addListener(function (changes, areaName) {
  if (areaName !== 'session') return;
  Object.keys(changes).forEach(function (key) {
    if (key.indexOf('noboost:') !== 0) return;
    var entry = rowsByTab.get(Number(key.slice(8)));
    if (entry) entry.showNoBoost(changes[key].newValue);
  });
});

render();
