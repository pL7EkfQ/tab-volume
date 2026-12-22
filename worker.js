// Holds each tab's volume so it survives navigation within that tab.
// chrome.storage.session is in-memory and clears when the browser closes,
// which is exactly the lifetime we want for most tabs.
// Sites the user chose to remember are kept in chrome.storage.local instead,
// keyed by hostname, and win over the tab's own value.
'use strict';

var volumeKey = function (tabId) { return 'vol:' + tabId; };
var mediaKey = function (tabId) { return 'media:' + tabId; };
var siteKey = function (host) { return 'site:' + host; };
var noBoostKey = function (tabId) { return 'noboost:' + tabId; };
var framesKey = function (tabId) { return 'noboostFrames:' + tabId; };

var DEFAULT = { factor: 1, muted: false };

// The site a URL belongs to, or null if it is not a web page we can save.
function hostOf(url) {
  try {
    var parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname || null;
  } catch (e) {
    return null;
  }
}

async function readVolume(tabId) {
  var key = volumeKey(tabId);
  var stored = await chrome.storage.session.get(key);
  return stored[key] || DEFAULT;
}

async function readSite(host) {
  if (!host) return null;
  var key = siteKey(host);
  var stored = await chrome.storage.local.get(key);
  return stored[key] || null;
}

async function tabHost(tabId) {
  try {
    var tab = await chrome.tabs.get(tabId);
    return hostOf(tab.url);
  } catch (e) {
    return null; // tab is gone
  }
}

function applyToTab(tabId, value) {
  chrome.storage.session.set({ [volumeKey(tabId)]: value });
  chrome.tabs
    .sendMessage(tabId, { type: 'apply', factor: value.factor, muted: value.muted })
    .catch(function () {});
}

// Save the value for a site and push it to every open tab on that site.
async function applyToSite(host, value) {
  await chrome.storage.local.set({ [siteKey(host)]: value });
  var tabs = await chrome.tabs.query({});
  for (var tab of tabs) {
    if (hostOf(tab.url) === host) applyToTab(tab.id, value);
  }
}

async function helloVolume(tab) {
  var saved = await readSite(hostOf(tab.url));
  if (!saved) return readVolume(tab.id);
  await chrome.storage.session.set({ [volumeKey(tab.id)]: saved });
  return saved;
}

// Above 1 is a boost, done with Web Audio in hook.js.
function clampFactor(factor) {
  return factor < 0 ? 0 : factor > 2 ? 2 : factor;
}

// Each frame reports why its media is held at 100%. The per-frame values
// live in session storage, so they survive a worker restart; reports run
// one after another so two frames do not overwrite each other.
var noBoostQueue = Promise.resolve();

async function setNoBoost(tabId, frameId, reason) {
  var key = framesKey(tabId);
  var stored = await chrome.storage.session.get(key);
  var frames = stored[key] || {};
  if (reason) frames[frameId] = reason;
  else delete frames[frameId];

  var reasons = Object.values(frames);
  if (reasons.length === 0) {
    await chrome.storage.session.remove([key, noBoostKey(tabId)]);
    return;
  }
  // 'click' wins, as one click on the page may fix it.
  var combined = reasons.indexOf('click') !== -1 ? 'click' : 'source';
  await chrome.storage.session.set({ [key]: frames, [noBoostKey(tabId)]: combined });
}

async function setSite(tabId, saved) {
  var host = await tabHost(tabId);
  if (!host) return { ok: false };
  if (saved) {
    await applyToSite(host, await readVolume(tabId));
  } else {
    await chrome.storage.local.remove(siteKey(host));
  }
  return { ok: true };
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message) return;

  if (message.type === 'hello') {
    var tabId = sender.tab && sender.tab.id;
    if (tabId == null) return;
    helloVolume(sender.tab).then(sendResponse);
    return true; // keep the port open for the async reply
  }

  if (message.type === 'media') {
    var mediaTabId = sender.tab && sender.tab.id;
    if (mediaTabId != null) {
      chrome.storage.session.set({ [mediaKey(mediaTabId)]: true });
    }
    return;
  }

  if (message.type === 'noboost') {
    var noBoostTabId = sender.tab && sender.tab.id;
    if (noBoostTabId == null) return;
    var reason = message.reason === 'click' || message.reason === 'source' ? message.reason : null;
    noBoostQueue = noBoostQueue.then(function () {
      return setNoBoost(noBoostTabId, sender.frameId || 0, reason);
    }).catch(function () {});
    return;
  }

  if (message.type === 'set') {
    var value = { factor: clampFactor(message.factor), muted: message.muted };
    // This tab first, without waiting, so slider drags stay in order.
    applyToTab(message.tabId, value);
    tabHost(message.tabId).then(async function (host) {
      if (await readSite(host)) await applyToSite(host, value);
    });
    return;
  }

  if (message.type === 'site') {
    setSite(message.tabId, message.saved).then(sendResponse);
    return true;
  }
});

// Clears the tab's noboost keys in noBoostQueue, so a report that is part
// way through cannot write the old reason back after the clear.
function clearNoBoost(tabId) {
  noBoostQueue = noBoostQueue.then(function () {
    return chrome.storage.session.remove([noBoostKey(tabId), framesKey(tabId)]);
  }).catch(function () {});
}

chrome.tabs.onRemoved.addListener(function (tabId) {
  chrome.storage.session.remove([volumeKey(tabId), mediaKey(tabId)]);
  clearNoBoost(tabId);
});

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
  // A new document may have no media at all. The volume itself is kept.
  if (changeInfo.status === 'loading') {
    chrome.storage.session.remove(mediaKey(tabId));
    clearNoBoost(tabId);
  }
});

// Tabs open at install time have no content script in them yet.
chrome.runtime.onInstalled.addListener(async function () {
  // Left over from the old "Allow up to 200%" setting.
  await chrome.storage.local.remove('boost');
  var tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  for (var tab of tabs) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        world: 'MAIN',
        files: ['hook.js']
      });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ['bridge.js']
      });
    } catch (e) {
      /* restricted page */
    }
  }
});
