import fs from 'node:fs';

// --- minimal fake chrome ----------------------------------------------
// With manual = true each call waits in pending until a test runs it,
// so a test can pick the order of storage calls.
function area() {
  const data = {};
  const a = {
    data,
    manual: false,
    pending: [],
    run(label, fn) {
      if (!a.manual) return Promise.resolve(fn());
      return new Promise((res) => a.pending.push({ label, go: () => res(fn()) }));
    },
    get(keys) {
      return a.run('get ' + keys, () => {
        if (keys == null) return { ...data };
        const out = {};
        for (const k of [].concat(keys)) if (k in data) out[k] = structuredClone(data[k]);
        return out;
      });
    },
    set(items) { return a.run('set ' + Object.keys(items), () => { Object.assign(data, items); }); },
    remove(keys) { return a.run('remove ' + keys, () => { for (const k of [].concat(keys)) delete data[k]; }); }
  };
  return a;
}

const event = () => {
  const fns = [];
  return { fns, addListener: (fn) => fns.push(fn) };
};

const tabs = [
  { id: 1, url: 'https://example.com/page' },
  { id: 2, url: 'http://example.com/other' },
  { id: 3, url: 'https://www.example.com/' },
  { id: 4, url: 'https://example.org/' },
  { id: 5, url: 'chrome://settings/' }
];
const sent = [];

globalThis.chrome = {
  storage: { session: area(), local: area() },
  runtime: { onMessage: event(), onInstalled: event() },
  tabs: {
    onRemoved: event(),
    onUpdated: event(),
    async query() { return tabs.map((t) => ({ ...t })); },
    async get(id) {
      const tab = tabs.find((t) => t.id === id);
      if (!tab) throw new Error('No tab with id: ' + id);
      return { ...tab };
    },
    async sendMessage(tabId, message) { sent.push({ tabId, message }); }
  },
  scripting: { async executeScript() {} }
};

// --- load the real worker.js -----------------------------------------
new Function(fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8'))();

const session = chrome.storage.session.data;
const local = chrome.storage.local.data;
const settle = () => new Promise((r) => setTimeout(r, 0));

// Deliver a message the way Chrome does and wait for the reply, if any.
async function deliver(message, sender = {}) {
  let reply;
  let replied = false;
  const sendResponse = (v) => { reply = v; replied = true; };
  const keepOpen = chrome.runtime.onMessage.fns.some((fn) => fn(message, sender, sendResponse) === true);
  await settle();
  if (keepOpen) while (!replied) await settle();
  await settle();
  return reply;
}
const hello = (tabId) => deliver({ type: 'hello' }, { tab: { ...tabs.find((t) => t.id === tabId) } });
const set = (tabId, factor, muted = false) => deliver({ type: 'set', tabId, factor, muted });
const site = (tabId, saved) => deliver({ type: 'site', tabId, saved });

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (!cond) failures++;
  console.log(`${cond ? 'pass' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const appliedTo = () => [...new Set(sent.filter((s) => s.message.type === 'apply').map((s) => s.tabId))].sort();

// 1. hello with nothing stored gives the default
let got = await hello(1);
ok('hello: no session, no site -> default', same(got, { factor: 1, muted: false }), JSON.stringify(got));

// 2. hello with a session value and no saved site gives the session value
session['vol:4'] = { factor: 0.3, muted: false };
got = await hello(4);
ok('hello: session value used when site not saved', same(got, { factor: 0.3, muted: false }), JSON.stringify(got));

// 3. saving a site stores the tab's current value under site:<host>
await set(1, 0.5);
sent.length = 0;
got = await site(1, true);
ok('site on: replies ok', got && got.ok === true, JSON.stringify(got));
ok('site on: writes site:example.com', same(local['site:example.com'], { factor: 0.5, muted: false }), JSON.stringify(local['site:example.com']));
ok('site on: http tab of same host takes the value', same(session['vol:2'], { factor: 0.5, muted: false }), JSON.stringify(session['vol:2']));
ok('site on: www host is a different site', !('site:www.example.com' in local) && !('vol:3' in session));

// 4. a later set on that host updates the saved value and every tab of the host
sent.length = 0;
await set(2, 0.2, true);
ok('set on saved host: saved value updated', same(local['site:example.com'], { factor: 0.2, muted: true }), JSON.stringify(local['site:example.com']));
ok('set on saved host: apply sent to tabs 1 and 2 only', same(appliedTo(), [1, 2]), JSON.stringify(appliedTo()));
ok('set on saved host: tab 1 session updated', same(session['vol:1'], { factor: 0.2, muted: true }), JSON.stringify(session['vol:1']));
ok('set on saved host: other host untouched', same(session['vol:4'], { factor: 0.3, muted: false }), JSON.stringify(session['vol:4']));

// 5. a set on an unsaved host does not touch saved sites
sent.length = 0;
await set(4, 0.9);
ok('set on unsaved host: only that tab gets apply', same(appliedTo(), [4]), JSON.stringify(appliedTo()));
ok('set on unsaved host: no site key written', !('site:example.org' in local));

// 6. hello on a saved host returns the saved value, even over the session value
session['vol:1'] = { factor: 0.75, muted: false };
got = await hello(1);
ok('hello: saved site wins over session', same(got, { factor: 0.2, muted: true }), JSON.stringify(got));
ok('hello: saved site written to session', same(session['vol:1'], { factor: 0.2, muted: true }), JSON.stringify(session['vol:1']));

// 7. unsaving removes the key and leaves the tab's volume alone
got = await site(1, false);
ok('site off: replies ok', got && got.ok === true, JSON.stringify(got));
ok('site off: key removed', !('site:example.com' in local));
ok('site off: tab keeps its volume', same(session['vol:1'], { factor: 0.2, muted: true }), JSON.stringify(session['vol:1']));
sent.length = 0;
await set(1, 0.4);
ok('site off: later set only applies to that tab', same(appliedTo(), [1]), JSON.stringify(appliedTo()));

// 8. a non-http(s) tab cannot be saved
got = await site(5, true);
ok('non-http: site on refused', got && got.ok === false, JSON.stringify(got));
ok('non-http: nothing written to local', Object.keys(local).length === 0, JSON.stringify(local));

// 9. a closed tab cannot be saved either
got = await site(99, true);
ok('missing tab: site on refused', got && got.ok === false, JSON.stringify(got));

// 10. set is clamped to [0, 2]
await set(4, 1.5);
ok('clamp: 1.5 kept', same(session['vol:4'], { factor: 1.5, muted: false }), JSON.stringify(session['vol:4']));
await set(4, 3);
ok('clamp: set clamped to 2', same(session['vol:4'], { factor: 2, muted: false }), JSON.stringify(session['vol:4']));
await set(4, -1);
ok('clamp: set clamped to 0', same(session['vol:4'], { factor: 0, muted: false }), JSON.stringify(session['vol:4']));
sent.length = 0;
await set(4, 3);
ok('clamp: the clamped value is what the tab gets', sent.length === 1 && sent[0].message.factor === 2, JSON.stringify(sent));

// 11. install removes the old boost setting and keeps the rest
local.boost = true;
local['site:example.org'] = { factor: 1.5, muted: false };
for (const fn of chrome.runtime.onInstalled.fns) await fn({ reason: 'update' });
ok('install: old boost key removed', !('boost' in local), JSON.stringify(local));
ok('install: saved sites kept', same(local['site:example.org'], { factor: 1.5, muted: false }));

// 12. noboost: per-frame reasons combined per tab
const noboost = (tabId, frameId, reason) =>
  deliver({ type: 'noboost', reason }, { tab: { ...tabs.find((t) => t.id === tabId) }, frameId });
await noboost(1, 0, 'source');
ok('noboost: stored for the tab', session['noboost:1'] === 'source', JSON.stringify(session['noboost:1']));
await noboost(1, 7, 'click');
ok('noboost: click in one frame wins', session['noboost:1'] === 'click');
await noboost(1, 7, null);
ok('noboost: frame cleared, other frame still counts', session['noboost:1'] === 'source');
await noboost(1, 0, 'bogus');
ok('noboost: all frames clear -> key removed', !('noboost:1' in session) && !('noboostFrames:1' in session), JSON.stringify(session));
ok('noboost: other tabs untouched', !('noboost:2' in session));
// two frames at once must not overwrite each other
const reasonSender = (frameId) => ({ tab: { ...tabs[0] }, frameId });
chrome.runtime.onMessage.fns.forEach((fn) => fn({ type: 'noboost', reason: 'source' }, reasonSender(1), () => {}));
await deliver({ type: 'noboost', reason: 'click' }, reasonSender(2));
for (let i = 0; i < 5; i++) await settle();
ok('noboost: frames reporting at once both kept', same(session['noboostFrames:1'], { 1: 'source', 2: 'click' }), JSON.stringify(session['noboostFrames:1']));
ok('noboost: combined is click', session['noboost:1'] === 'click');

// 13. cleared on navigation and on tab removal
for (const fn of chrome.tabs.onUpdated.fns) fn(1, { status: 'loading' });
await settle();
ok('noboost: cleared on navigation', !('noboost:1' in session) && !('noboostFrames:1' in session));
await noboost(4, 0, 'click');
ok('noboost: tab 4 stored', session['noboost:4'] === 'click');
for (const fn of chrome.tabs.onRemoved.fns) fn(4);
await settle();
ok('noboost: cleared on tab removal', !('noboost:4' in session) && !('noboostFrames:4' in session));

// 14. cleanup cannot be undone by a noboost report that is part way through
// Order forced: setNoBoost get -> cleanup remove -> setNoBoost set.
const store = chrome.storage.session;
const settleMany = async (n = 5) => { for (let i = 0; i < n; i++) await settle(); };
async function raceCleanup(tabId, cleanup) {
  session['noboostFrames:' + tabId] = { 7: 'source' };
  session['noboost:' + tabId] = 'source';
  store.manual = true;
  // the old document's top frame reports; its get is waiting
  chrome.runtime.onMessage.fns.forEach((fn) =>
    fn({ type: 'noboost', reason: 'click' }, { tab: { ...tabs.find((t) => t.id === tabId) }, frameId: 0 }, () => {}));
  await settleMany();
  cleanup();
  await settleMany();
  // run the get first, then the remove if it was issued, then the rest
  const runFirst = async (prefix) => {
    const i = store.pending.findIndex((p) => p.label.startsWith(prefix));
    if (i === -1) return;
    store.pending.splice(i, 1)[0].go();
    await settleMany();
  };
  await runFirst('get');
  await runFirst('remove');
  for (let n = 0; n < 50 && store.pending.length; n++) { store.pending.shift().go(); await settleMany(); }
  store.manual = false;
  await settleMany();
}
await raceCleanup(1, () => { for (const fn of chrome.tabs.onUpdated.fns) fn(1, { status: 'loading' }); });
ok('noboost race: navigation cleanup not undone by a report in progress',
  !('noboost:1' in session) && !('noboostFrames:1' in session), JSON.stringify(session));
await raceCleanup(4, () => { for (const fn of chrome.tabs.onRemoved.fns) fn(4); });
ok('noboost race: tab removal cleanup not undone by a report in progress',
  !('noboost:4' in session) && !('noboostFrames:4' in session), JSON.stringify(session));

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
