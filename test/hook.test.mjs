import fs from 'node:fs';

const HOOK = fs.readFileSync(new URL('../hook.js', import.meta.url), 'utf8');

// Builds fresh stubs, then loads a fresh copy of the real hook.js into them.
// Each call replaces the globals, so the copy loaded before stops being used.
function setup() {
  // --- minimal fake DOM -----------------------------------------------
  const real = new WeakMap();
  const realMuted = new WeakMap();
  const realSrcObject = new WeakMap();

  class HTMLMediaElement {
    constructor() {
      real.set(this, 1);
      this.nodeType = 1;
      this.crossOrigin = null;
      this.currentSrc = '';
      this.src = '';
      this.paused = true;
      this.ended = false;
      this.events = {};
    }
    play() { return Promise.resolve(); }
    querySelectorAll() { return []; }
    addEventListener(type, fn) { (this.events[type] = this.events[type] || []).push(fn); }
    dispatch(type) { (this.events[type] || []).forEach(fn => fn()); }
  }
  Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
    configurable: true,
    enumerable: true,
    get() { return real.get(this); },
    set(v) {
      const n = Number(v);
      if (!isFinite(n) || n < 0 || n > 1) throw new Error('IndexSizeError');
      real.set(this, n);
    }
  });
  Object.defineProperty(HTMLMediaElement.prototype, 'muted', {
    configurable: true,
    enumerable: true,
    get() { return realMuted.get(this) || false; },
    set(v) { realMuted.set(this, !!v); }
  });
  Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
    configurable: true,
    enumerable: true,
    get() { return realSrcObject.get(this) || null; },
    set(v) { realSrcObject.set(this, v); }
  });

  class MediaStream {
    constructor(tracks = []) { this.tracks = tracks; this.events = {}; }
    getAudioTracks() { return this.tracks; }
    addEventListener(type, fn) { (this.events[type] = this.events[type] || []).push(fn); }
    dispatch(type) { (this.events[type] || []).forEach(fn => fn()); }
  }

  const listeners = [];
  const winEvents = {};
  const holds = []; // every noboost message hook.js posts
  const win = {
    addEventListener(type, fn) {
      if (type === 'message') listeners.push(fn);
      else (winEvents[type] = winEvents[type] || []).push(fn);
    },
    dispatch(type, event) { (winEvents[type] || []).forEach(fn => fn(event || {})); },
    postMessage(data) {
      if (data && data.type === 'noboost') holds.push(data.reason);
      queueMicrotask(() => listeners.forEach(fn => fn({ source: win, data })));
    }
  };
  win.self = win;

  const doc = {
    nodeType: 9,
    documentElement: { nodeType: 1, querySelectorAll: () => [] },
    addEventListener() {}
  };

  // --- minimal fake Web Audio -----------------------------------------
  class AudioNode {
    constructor(context) { this.context = context; this.outputs = new Set(); }
    connect(target) { this.outputs.add(target); return target; }
    disconnect(target) {
      if (target === undefined) { this.outputs.clear(); return; }
      if (!this.outputs.has(target)) throw new Error('InvalidAccessError');
      this.outputs.delete(target);
    }
  }
  class GainNode extends AudioNode {
    constructor(context) { super(context); this.gain = { value: 1 }; }
  }
  class AudioDestinationNode extends AudioNode {}
  class BaseAudioContext {
    constructor() { this.destination = new AudioDestinationNode(this); }
    createGain() { return new GainNode(this); }
  }
  // Contexts start suspended; resume() only works once the test allows it,
  // like a page without and then with a user gesture.
  const env = { canResume: false };
  const contexts = [];
  const sources = new Map();   // element -> MediaElementSource
  const streamSources = [];
  class AudioContext extends BaseAudioContext {
    constructor() { super(); this.state = 'suspended'; this.onstate = []; this.resumes = 0; contexts.push(this); }
    addEventListener(type, fn) { if (type === 'statechange') this.onstate.push(fn); }
    setState(state) { this.state = state; this.onstate.forEach(fn => fn()); }
    resume() {
      this.resumes++;
      if (!env.canResume) return Promise.reject(new Error('NotAllowedError'));
      this.setState('running');
      return Promise.resolve();
    }
    createMediaElementSource(el) {
      if (sources.has(el)) throw new Error('InvalidStateError');
      const n = new AudioNode(this); n.element = el; sources.set(el, n); return n;
    }
    createMediaStreamSource(stream) {
      if (!stream.getAudioTracks().length) throw new Error('InvalidStateError');
      const n = new AudioNode(this); n.stream = stream; streamSources.push(n); return n;
    }
  }
  class OfflineAudioContext extends BaseAudioContext {}

  const audio = { AudioNode, GainNode, AudioDestinationNode, BaseAudioContext, AudioContext, OfflineAudioContext, MediaStream };
  Object.assign(globalThis, audio);
  Object.assign(win, audio);
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLMediaElement = HTMLMediaElement;
  globalThis.MutationObserver = class { observe() {} };
  globalThis.location = { origin: 'https://page.test', href: 'https://page.test/watch' };

  // --- load the real hook.js ------------------------------------------
  new Function(HOOK)();

  const send = (msg) => { listeners.forEach(fn => fn({ source: win, data: msg })); };
  return { ...audio, HTMLMediaElement, win, env, real, contexts, sources, streamSources, holds, send };
}

const {
  HTMLMediaElement, MediaStream, AudioContext, OfflineAudioContext, GainNode,
  env, real, contexts, sources, streamSources, holds, send
} = setup();
const actual = (el) => real.get(el);

let failures = 0;
const check = (label, got, want) => {
  const ok = Math.abs(got - want) < 1e-9;
  if (!ok) failures++;
  console.log(`${ok ? 'pass' : 'FAIL'}  ${label}  got=${got} want=${want}`);
};

// 1. page sets volume, no factor yet
const a = new HTMLMediaElement();
a.volume = 0.8;
check('no factor: real volume', actual(a), 0.8);
check('no factor: page reads back', a.volume, 0.8);

// 2. apply a factor
send({ source: 'tabvolume-ext', type: 'apply', factor: 0.5, muted: false });
check('factor 0.5: real volume', actual(a), 0.4);
check('factor 0.5: page still reads its own value', a.volume, 0.8);

// 3. page moves its own slider while factor is active
a.volume = 0.6;
check('page slider moved: real volume', actual(a), 0.3);
check('page slider moved: page reads back', a.volume, 0.6);

// 4. element created after the factor was set
const b = new HTMLMediaElement();
b.play();
check('new element adopted: real volume', actual(b), 0.5);
check('new element: page reads default', b.volume, 1);

// 5. mute
send({ source: 'tabvolume-ext', type: 'apply', factor: 0.5, muted: true });
check('muted: real volume a', actual(a), 0);
check('muted: real volume b', actual(b), 0);
check('muted: page value untouched', a.volume, 0.6);

// 6. unmute restores
send({ source: 'tabvolume-ext', type: 'apply', factor: 0.5, muted: false });
check('unmuted: real volume a', actual(a), 0.3);
check('unmuted: real volume b', actual(b), 0.5);

// 7. back to full
send({ source: 'tabvolume-ext', type: 'apply', factor: 1, muted: false });
check('factor 1: real volume a', actual(a), 0.6);

// 8. out of range still throws for the page
let threw = false;
try { a.volume = 5; } catch (e) { threw = true; }
console.log(`${threw ? 'pass' : 'FAIL'}  out-of-range still throws`);
if (!threw) failures++;

const ok = (label, cond) => {
  if (!cond) failures++;
  console.log(`${cond ? 'pass' : 'FAIL'}  ${label}`);
};
// The node the page's node is really wired to, if it is a master.
const masterOf = (node, ctx) =>
  [...node.outputs].find(t => t instanceof GainNode && t.outputs.has(ctx.destination));

// 9. Web Audio: gain node connected to the speakers goes through a master
const ctx = new AudioContext();
const pageGain = ctx.createGain();
pageGain.gain.value = 0.7;
const returned = pageGain.connect(ctx.destination);
ok('web audio: connect() returns the destination the page passed', returned === ctx.destination);
ok('web audio: not wired straight to the speakers', !pageGain.outputs.has(ctx.destination));
const master = masterOf(pageGain, ctx);
ok('web audio: wired to a master that feeds the speakers', !!master);
check('web audio: master at factor 1', master.gain.value, 1);
check('web audio: page gain untouched', pageGain.gain.value, 0.7);

const second = ctx.createGain();
second.connect(ctx.destination);
ok('web audio: one master per context', masterOf(second, ctx) === master);

send({ source: 'tabvolume-ext', type: 'apply', factor: 0.5, muted: false });
check('web audio: master follows factor 0.5', master.gain.value, 0.5);
send({ source: 'tabvolume-ext', type: 'apply', factor: 0.5, muted: true });
check('web audio: master muted', master.gain.value, 0);
send({ source: 'tabvolume-ext', type: 'apply', factor: 0.5, muted: false });
check('web audio: master unmuted', master.gain.value, 0.5);

// 10. context created after a factor was applied
const late = new AudioContext();
const lateGain = late.createGain();
lateGain.connect(late.destination);
check('web audio: new context starts at current factor', masterOf(lateGain, late).gain.value, 0.5);

// 11. connect to a non-destination node passes through
const mid = ctx.createGain();
ok('web audio: connect to other node returns it', pageGain.connect(mid) === mid && pageGain.outputs.has(mid));

// 12. disconnect(ctx.destination)
let disconnectThrew = false;
try { pageGain.disconnect(ctx.destination); } catch (e) { disconnectThrew = true; }
ok('web audio: disconnect(destination) does not throw', !disconnectThrew);
ok('web audio: disconnect(destination) removes link to master', !pageGain.outputs.has(master));
ok('web audio: disconnect(destination) keeps other links', pageGain.outputs.has(mid));
pageGain.disconnect();
ok('web audio: disconnect() with no args still works', pageGain.outputs.size === 0);

// 13. OfflineAudioContext is not rerouted
const offline = new OfflineAudioContext();
const offGain = offline.createGain();
offGain.connect(offline.destination);
ok('web audio: offline destination wired directly', offGain.outputs.has(offline.destination) && offGain.outputs.size === 1);

// 14. element routed through createMediaElementSource is not scaled twice
const c = new HTMLMediaElement();
c.volume = 0.8;
check('routed element: scaled before routing', actual(c), 0.4);
const src = ctx.createMediaElementSource(c);
src.connect(ctx.destination);
check('routed element: real volume == page value', actual(c), 0.8);
c.volume = 0.6;
check('routed element: page slider moved, real volume', actual(c), 0.6);
check('routed element: page reads back', c.volume, 0.6);
ok('routed element: source goes through master', masterOf(src, ctx) === master);
send({ source: 'tabvolume-ext', type: 'apply', factor: 0.25, muted: false });
check('routed element: still not scaled after apply', actual(c), 0.6);
check('routed element: master carries the factor', master.gain.value, 0.25);
check('unrouted element still scaled', actual(a), 0.15);

// --- boost above 100% -------------------------------------------------
// The GainNode we put after an element's or stream's source, if any.
const boostNode = (source) => source && [...source.outputs].find(t => !!t.gain);
const safeEl = (wantedVolume, url = 'https://page.test/a.mp3') => {
  const el = new HTMLMediaElement();
  el.currentSrc = url;
  el.volume = wantedVolume;
  return el;
};

// 15. at factor <= 1 nothing is routed
send({ source: 'tabvolume-ext', type: 'apply', factor: 1, muted: false });
const d = safeEl(0.7);
check('boost: factor 1, safe element plays at page value', actual(d), 0.7);
ok('boost: factor 1, nothing routed and no context made', !sources.has(d) && contexts.length === 2);

// 16. factor is clamped to 2; page-routed elements go through the master
send({ source: 'tabvolume-ext', type: 'apply', factor: 5, muted: false });
check('boost: factor clamped to 2, master gain', master.gain.value, 2);
check('boost: page-routed element still at page value', actual(c), 0.6);
check('boost: unsafe element capped at page value', actual(a), 0.6);

// 17. suspended context: nothing routed until it is running
const boostCtx = contexts[2];
ok('boost: one boost context made', contexts.length === 3 && !!boostCtx);
ok('boost: resume() tried', boostCtx.resumes > 0);
ok('boost: suspended, element not routed', !sources.has(d));
check('boost: suspended, element at page value', actual(d), 0.7);
env.canResume = true;
boostCtx.resume(); // as if the page got a user gesture
ok('boost: running, element routed', sources.has(d));
const dNode = boostNode(sources.get(d));
ok('boost: element -> gain node -> speakers, no master', !!dNode && dNode.outputs.size === 1 && dNode.outputs.has(boostCtx.destination));
check('boost: native volume 1', actual(d), 1);
check('boost: gain is page value * 2', dNode.gain.value, 1.4);
check('boost: page reads back its own value', d.volume, 0.7);
d.volume = 0.3;
check('boost: page slider moved, gain follows', dNode.gain.value, 0.6);
check('boost: page slider moved, native still 1', actual(d), 1);
check('boost: page slider moved, page reads back', d.volume, 0.3);
send({ source: 'tabvolume-ext', type: 'apply', factor: 2, muted: true });
check('boost: muted, gain 0', dNode.gain.value, 0);

// 18. which elements are safe to route
send({ source: 'tabvolume-ext', type: 'apply', factor: 2, muted: false });
const cross = safeEl(0.7, 'https://cdn.other.test/x.mp3');
ok('boost: cross-origin element not routed', !sources.has(cross));
check('boost: cross-origin element at min(page value, 1)', actual(cross), 0.7);
const cors = safeEl(0.5, 'https://cdn.other.test/x.mp3');
cors.crossOrigin = 'anonymous';
cors.volume = 0.5; // apply again now crossOrigin is set
ok('boost: crossOrigin element routed', sources.has(cors));
const blob = safeEl(0.5, 'blob:https://page.test/1234');
ok('boost: blob: element routed', sources.has(blob));
check('boost: blob: element gain', boostNode(sources.get(blob)).gain.value, 1);
const late2 = new HTMLMediaElement();
late2.volume = 0.5;
ok('boost: element with no source yet not routed', !sources.has(late2));
late2.currentSrc = 'https://page.test/b.mp3';
late2.dispatch('playing');
ok('boost: routed once it plays', sources.has(late2));

// 19. routed elements stay routed below 100%
send({ source: 'tabvolume-ext', type: 'apply', factor: 0.5, muted: false });
check('boost: back to 0.5, gain follows', dNode.gain.value, 0.15);
check('boost: back to 0.5, native still 1', actual(d), 1);
check('boost: master follows too', master.gain.value, 0.5);
check('boost: unrouted element scaled as before', actual(cross), 0.35);

// 20. MediaStream elements (WebRTC)
send({ source: 'tabvolume-ext', type: 'apply', factor: 2, muted: false });
const stream1 = new MediaStream(['track']);
const call = new HTMLMediaElement();
call.paused = false; // a call plays; a paused stream is silenced (see 23)
call.volume = 0.5;
call.srcObject = stream1;
const s1 = streamSources.find(n => n.stream === stream1);
ok('stream: read with createMediaStreamSource', !!s1 && !sources.has(call));
const sNode = boostNode(s1);
ok('stream: source -> gain node -> speakers', !!sNode && sNode.outputs.has(boostCtx.destination));
check('stream: native volume 0', actual(call), 0);
check('stream: gain is page value * 2', sNode.gain.value, 1);
check('stream: page reads back its own value', call.volume, 0.5);
call.muted = true;
check('stream: element muted, gain 0', sNode.gain.value, 0);
ok('stream: muted reads back', call.muted === true);
call.muted = false;
check('stream: element unmuted, gain back', sNode.gain.value, 1);
const stream2 = new MediaStream(['track']);
call.srcObject = stream2;
const s2 = streamSources.find(n => n.stream === stream2);
ok('stream: new srcObject, old source disconnected', s1.outputs.size === 0);
ok('stream: new srcObject, new source into the same gain node', !!s2 && s2.outputs.has(sNode));
ok('stream: srcObject reads back', call.srcObject === stream2);
call.srcObject = null;
ok('stream: srcObject null, unrouted', s2.outputs.size === 0 && sNode.outputs.size === 0);
check('stream: srcObject null, native back to page value', actual(call), 0.5);
const silent = new HTMLMediaElement();
silent.srcObject = new MediaStream([]);
silent.volume = 0.4;
check('stream: no audio tracks, not routed, page value', actual(silent), 0.4);
call.srcObject = stream1;
const s3 = streamSources[streamSources.length - 1];
ok('stream: routed again with a new stream', s3.stream === stream1 && actual(call) === 0);
send({ source: 'tabvolume-ext', type: 'apply', factor: 1, muted: false });
ok('stream: factor 1, unrouted', s3.outputs.size === 0);
check('stream: factor 1, native back to page value', actual(call), 0.5);
call.paused = true;

// 21. why playing media is held at 100% (noboost)
const lastHold = () => (holds.length ? holds[holds.length - 1] : null);
send({ source: 'tabvolume-ext', type: 'apply', factor: 2, muted: false });
const u = safeEl(0.5, 'https://cdn.other.test/u.mp3');
ok('noboost: paused unsafe element, no reason', lastHold() === null);
u.paused = false;
u.dispatch('playing');
ok('noboost: playing unsafe element -> source', lastHold() === 'source');
const count = holds.length;
u.dispatch('playing');
ok('noboost: same reason is not posted again on page events', holds.length === count);
u.paused = true;
u.dispatch('pause');
ok('noboost: unsafe element paused -> none', lastHold() === null);

env.canResume = false;
boostCtx.state = 'suspended';
boostCtx.onstate.forEach(fn => fn());
const v = safeEl(0.5);
ok('noboost: suspended, safe element not routed', !sources.has(v));
ok('noboost: paused safe element, no reason', lastHold() === null);
v.paused = false;
v.dispatch('playing');
ok('noboost: suspended context -> click', lastHold() === 'click');
u.paused = false;
u.dispatch('playing');
ok('noboost: click wins over source', lastHold() === 'click');
env.canResume = true;
boostCtx.resume();
ok('noboost: running, safe element routed', sources.has(v));
ok('noboost: running -> source left only', lastHold() === 'source');
u.muted = true;
ok('noboost: muted unsafe element -> none', lastHold() === null);
u.muted = false;
ok('noboost: unmuted again -> source', lastHold() === 'source');
send({ source: 'tabvolume-ext', type: 'apply', factor: 1, muted: false });
ok('noboost: factor 1 -> none', lastHold() === null);
u.paused = true;
v.paused = true;

// --- each case below loads a fresh copy of hook.js ---------------------
const apply = (T, factor, muted = false) => T.send({ source: 'tabvolume-ext', type: 'apply', factor, muted });
const last = (T) => T.holds[T.holds.length - 1];
const playingEl = (T, url, wantedVolume = 0.5) => {
  const el = new T.HTMLMediaElement();
  el.currentSrc = url;
  el.src = url;
  el.volume = wantedVolume;
  el.paused = false;
  el.dispatch('playing');
  return el;
};

// 22. data: URLs are same-origin enough to boost, like blob:
{
  const T = setup();
  T.env.canResume = true;
  apply(T, 1.5);
  const el = playingEl(T, 'data:audio/mpeg;base64,AAAA');
  ok('data: url: routed when boosting', T.sources.has(el));
  ok('data: url: no reason', last(T) === null);
}

// 23. a boosted stream is silenced when the page stops it
{
  const T = setup();
  T.env.canResume = true;
  apply(T, 2);
  const el = new T.HTMLMediaElement();
  el.paused = false;
  el.volume = 0.5;
  el.srcObject = new T.MediaStream(['track']);
  const node = boostNode(T.streamSources[0]);
  ok('stream stop: boosted', !!node);
  check('stream stop: playing, gain', node.gain.value, 1);
  el.paused = true;
  el.dispatch('pause');
  check('stream stop: paused, gain 0', node.gain.value, 0);
  el.paused = false;
  el.dispatch('playing');
  check('stream stop: playing again, gain back', node.gain.value, 1);
  el.paused = true;
  el.dispatch('emptied');
  check('stream stop: emptied, gain 0', node.gain.value, 0);
  el.paused = false;
  el.dispatch('playing');
  el.ended = true;
  el.dispatch('ended');
  check('stream stop: ended, gain 0', node.gain.value, 0);
  el.ended = false;
  el.dispatch('playing');
  check('stream stop: playing after ended, gain back', node.gain.value, 1);
  // Chrome pauses an element when it is removed from the page.
  el.paused = true;
  el.dispatch('pause');
  check('stream stop: removed (paused by Chrome), gain 0', node.gain.value, 0);
  el.muted = true;
  el.paused = false;
  el.dispatch('playing');
  check('stream stop: playing but muted, gain 0', node.gain.value, 0);
  el.muted = false;
  check('stream stop: unmuted, gain back', node.gain.value, 1);
}

// 24. a stream that gets its audio track later is boosted then
{
  const T = setup();
  T.env.canResume = true;
  apply(T, 2);
  const stream = new T.MediaStream([]);
  const el = new T.HTMLMediaElement();
  el.paused = false;
  el.volume = 0.5;
  el.srcObject = stream;
  el.dispatch('playing');
  ok('addtrack: no audio track, not boosted', T.streamSources.length === 0 && T.real.get(el) === 0.5);
  el.volume = 0.5;
  apply(T, 2);
  ok('addtrack: one listener per stream', (stream.events.addtrack || []).length === 1);
  stream.tracks.push('track');
  stream.dispatch('addtrack');
  const node = boostNode(T.streamSources[0]);
  ok('addtrack: boosted once the track comes', !!node && T.real.get(el) === 0);
  check('addtrack: gain', node ? node.gain.value : NaN, 1);
}

// 25. a boosted element that switches to media from another site is silent
{
  const T = setup();
  T.env.canResume = true;
  apply(T, 1.5);
  const el = playingEl(T, 'https://page.test/a.mp3');
  ok('switch source: routed', T.sources.has(el));
  ok('switch source: no reason at first', last(T) === null);
  el.src = 'https://cdn.other.test/b.mp3';
  el.currentSrc = el.src;
  el.dispatch('loadstart');
  ok('switch source: cross-origin now -> source', last(T) === 'source');
  apply(T, 1);
  ok('switch source: still source at 100%', last(T) === 'source');
  el.paused = true;
  el.dispatch('pause');
  ok('switch source: paused -> none', last(T) === null);
}

// 26. our context stops after elements were routed
{
  const T = setup();
  T.env.canResume = true;
  apply(T, 1.5);
  const el = playingEl(T, 'https://page.test/a.mp3');
  const ctx = T.contexts[0];
  ok('context stops: routed', T.sources.has(el) && ctx.state === 'running');
  T.env.canResume = false;
  const tries = ctx.resumes;
  ctx.setState('suspended');
  ok('context stops: suspended -> click', last(T) === 'click');
  ok('context stops: resume tried', ctx.resumes > tries);
  ctx.setState('interrupted');
  ok('context stops: interrupted -> click', last(T) === 'click');
  apply(T, 1);
  ok('context stops: still click at 100% (routed element is silent)', last(T) === 'click');
  const before = ctx.resumes;
  T.win.dispatch('click');
  ok('context stops: a click tries resume at 100% too', ctx.resumes > before);
  T.env.canResume = true;
  T.win.dispatch('click');
  ok('context stops: running again -> none', ctx.state === 'running' && last(T) === null);

  // A boosted stream also goes silent.
  apply(T, 2);
  const call = new T.HTMLMediaElement();
  call.paused = false;
  call.volume = 0.5;
  call.srcObject = new T.MediaStream(['track']);
  el.paused = true;
  el.dispatch('pause');
  ok('context stops: stream boosted, no reason', T.streamSources.length === 1 && last(T) === null);
  T.env.canResume = false;
  ctx.setState('suspended');
  ok('context stops: boosted stream -> click', last(T) === 'click');
}

// 27. the reason is sent on start and cleared when the page goes away
{
  const T = setup();
  ok('page life: reason sent on start, even null', T.holds.length === 1 && T.holds[0] === null);
  apply(T, 2);
  playingEl(T, 'https://cdn.other.test/x.mp3');
  ok('page life: source', last(T) === 'source');
  T.win.dispatch('pagehide');
  ok('page life: pagehide -> null', last(T) === null);
  T.win.dispatch('pageshow', { persisted: true });
  ok('page life: back from cache -> source again', last(T) === 'source');
}

// 28. the reason is sent again whenever the bridge asks
{
  const T = setup();
  apply(T, 2);
  const el = playingEl(T, 'https://cdn.other.test/x.mp3');
  ok('resend: source', last(T) === 'source');
  let n = T.holds.length;
  el.dispatch('playing');
  ok('resend: not sent again on page events', T.holds.length === n);
  T.send({ source: 'tabvolume-ext', type: 'ping' });
  ok('resend: sent again on ping', T.holds.length === n + 1 && last(T) === 'source');
  n = T.holds.length;
  apply(T, 2);
  ok('resend: sent again on apply', T.holds.length === n + 1 && last(T) === 'source');
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
