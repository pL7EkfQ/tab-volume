// Runs in the page's own JavaScript context (MAIN world).
//
// Replaces HTMLMediaElement.prototype.volume so that:
//   - the page reads back whatever value it set (its own slider keeps working)
//   - the element actually plays at page_value * factor
//
// Also puts a "master" GainNode in front of each AudioContext's speakers, so
// sound made with the Web Audio API is scaled too.
//
// Above 1 (boost), an element cannot go louder than volume 1, so it is fed
// through our own AudioContext and a GainNode instead, when that is safe.
(function () {
  'use strict';

  var FLAG = '__tabVolumeHooked__';
  if (window[FLAG]) return;
  Object.defineProperty(window, FLAG, { value: true });

  var proto = HTMLMediaElement.prototype;
  var desc = Object.getOwnPropertyDescriptor(proto, 'volume');
  if (!desc || !desc.get || !desc.set) return;

  var nativeGet = desc.get;
  var nativeSet = desc.set;
  var nativePlay = proto.play;

  var factor = 1;
  var muted = false;

  var intended = new WeakMap(); // element -> volume the page asked for
  var known = new WeakSet();    // membership test
  var tracked = new Set();      // Set<WeakRef<element>>, for iteration
  var routed = new WeakSet();   // elements fed into an AudioContext
  var boosted = new WeakMap();  // element -> { source, node, stream } we routed

  var masters = new WeakMap();  // AudioContext -> master GainNode
  var masterRefs = new Set();   // Set<WeakRef<GainNode>>, for iteration

  // Set by hookWebAudio: route, unroute, restream and running for boosting.
  var boost = null;

  // Last reason sent for media held at 100% while boosting, or null.
  // Starts unset, so the first report always posts: a new document must
  // clear any reason the frame's old document left in the worker.
  var heldReason;

  var watchedStreams = new WeakSet(); // streams we listen to for addtrack

  // Element volume, 0-1.
  function clamp(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  // The extension's factor, 0-2.
  function clampFactor(v) {
    return v < 0 ? 0 : v > 2 ? 2 : v;
  }

  function gain() {
    return muted ? 0 : factor;
  }

  function wanted(el) {
    if (intended.has(el)) return intended.get(el);
    var v = nativeGet.call(el);
    intended.set(el, v);
    return v;
  }

  // An element routed into an AudioContext is scaled by the master instead,
  // so it must not be scaled here as well. Other elements cannot go above
  // 100% through volume, so they stop there.
  function elementGain(el) {
    return routed.has(el) ? 1 : Math.min(gain(), 1);
  }

  function streamOf(el) {
    var Stream = window.MediaStream;
    var s = el.srcObject;
    return Stream && s instanceof Stream ? s : null;
  }

  // Cross-origin media without CORS plays as silence through Web Audio.
  function boostSafe(el) {
    if (el.crossOrigin != null) return true;
    var url = el.currentSrc || el.src;
    if (!url) return false;
    // blob: and data: are made by the page itself (data: has origin 'null').
    if (url.indexOf('blob:') === 0 || url.indexOf('data:') === 0) return true;
    try {
      return new URL(url, location.href).origin === location.origin;
    } catch (e) {
      return false;
    }
  }

  function apply(el) {
    try {
      var v = wanted(el);
      var b = boosted.get(el);
      // A stream can be put back, so it is only routed while boosting.
      if (b && b.stream && factor <= 1) {
        boost.unroute(el);
        b = null;
      }
      if (!b && boost && gain() > 1 && !routed.has(el)) {
        boost.route(el);
        b = boosted.get(el);
      }
      if (!b) {
        nativeSet.call(el, clamp(v * elementGain(el)));
      } else if (b.stream) {
        // The element must keep playing for the stream to flow, but silent.
        // The stream reaches our context without the element, so the gain
        // must also stop when the page pauses, empties or ends the element.
        // Chrome pauses an element removed from the page, so that is covered.
        nativeSet.call(el, 0);
        var stopped = el.muted || el.paused || el.ended;
        b.node.gain.value = stopped ? 0 : v * gain();
      } else {
        nativeSet.call(el, 1);
        b.node.gain.value = v * gain();
      }
      watchStream(el);
    } catch (e) {
      /* element torn down mid-flight */
    }
  }

  // A stream with no audio track yet cannot be boosted. Try again when one
  // is added, for every element playing that stream.
  function watchStream(el) {
    var s = streamOf(el);
    if (!s || watchedStreams.has(s) || !s.addEventListener) return;
    watchedStreams.add(s);
    s.addEventListener('addtrack', function () {
      tracked.forEach(function (ref) {
        var other = ref.deref();
        if (other && streamOf(other) === s) apply(other);
      });
      report();
    });
  }

  function isStreamBoost(el) {
    var b = boosted.get(el);
    return !!b && !!b.stream;
  }

  // Returns true the first time a given element is seen.
  function register(el) {
    if (known.has(el)) return false;
    known.add(el);
    tracked.add(new WeakRef(el));
    // Its source may only be known once it plays, so try boosting again then.
    // A boosted stream gets its gain back.
    el.addEventListener('playing', function () {
      if ((gain() > 1 && !boosted.has(el)) || isStreamBoost(el)) apply(el);
      report();
    });
    // A boosted stream is silenced when the element stops.
    ['pause', 'emptied', 'ended'].forEach(function (type) {
      el.addEventListener(type, function () {
        if (isStreamBoost(el)) apply(el);
        report();
      });
    });
    // A new source may be from another site (see holdReason).
    el.addEventListener('loadstart', report);
    announce();
    return true;
  }

  function adopt(el) {
    if (register(el)) apply(el);
  }

  function applyAll(force) {
    tracked.forEach(function (ref) {
      var el = ref.deref();
      if (!el) tracked.delete(ref);
      else apply(el);
    });
    masterRefs.forEach(function (ref) {
      var master = ref.deref();
      if (!master) masterRefs.delete(ref);
      else master.gain.value = gain();
    });
    report(force);
  }

  // Why playing media in this frame is held at 100% instead of boosted:
  // 'click' if our context waits for a user gesture, 'source' if the media
  // is cross-origin without CORS, or null. 'click' wins, as one click may
  // fix it. Paused elements are ignored, so a preview does not count.
  //
  // Elements we already routed are silent, not held, in the same two cases:
  // when our context stops running (suspended or interrupted), and when an
  // element source later switches to media from another site, as the
  // routing cannot be undone. Both happen at any factor, so the same
  // reasons are reported for them even at 100% or below.
  function holdReason() {
    if (!boost || gain() === 0) return null;
    var reason = null;
    tracked.forEach(function (ref) {
      var el = ref.deref();
      if (!el || el.paused) return;
      // A silent element (e.g. a muted preview) loses nothing by not boosting.
      if (el.muted || wanted(el) === 0) return;
      var b = boosted.get(el);
      if (!b && (factor <= 1 || routed.has(el))) return;
      if (!(b ? b.stream : streamOf(el)) && !boostSafe(el)) {
        if (!reason) reason = 'source';
      } else if (!boost.running()) {
        reason = 'click';
      }
    });
    return reason;
  }

  // Tells bridge.js when the reason changes, or always with force.
  function report(force) {
    var reason = holdReason();
    if (reason === heldReason && !force) return;
    post(reason);
  }

  function post(reason) {
    heldReason = reason;
    window.postMessage({ source: 'tabvolume-page', type: 'noboost', reason: reason }, '*');
  }

  function hasMedia() {
    var found = false;
    tracked.forEach(function (ref) {
      if (ref.deref()) found = true;
    });
    masterRefs.forEach(function (ref) {
      if (ref.deref()) found = true;
    });
    return found;
  }

  function announce() {
    window.postMessage({ source: 'tabvolume-page', type: 'media' }, '*');
  }

  Object.defineProperty(proto, 'volume', {
    configurable: true,
    enumerable: desc.enumerable,
    get: function () {
      return intended.has(this) ? intended.get(this) : nativeGet.call(this);
    },
    set: function (value) {
      var n = Number(value);
      // Out of range or not a number: hand it to the browser so it throws
      // exactly the error the page expects.
      if (!isFinite(n) || n < 0 || n > 1) {
        nativeSet.call(this, value);
        return;
      }
      intended.set(this, n);
      register(this);
      apply(this);
    }
  });

  // A boosted stream is silenced at the element, so its gain node has to
  // follow muted instead.
  var mutedDesc = Object.getOwnPropertyDescriptor(proto, 'muted');
  if (mutedDesc && mutedDesc.get && mutedDesc.set) {
    Object.defineProperty(proto, 'muted', {
      configurable: true,
      enumerable: mutedDesc.enumerable,
      get: mutedDesc.get,
      set: function (value) {
        mutedDesc.set.call(this, value);
        var b = boosted.get(this);
        if (b && b.stream) apply(this);
        if (known.has(this)) report();
      }
    });
  }

  // A boosted stream element's source is tied to the old stream.
  var srcObjectDesc = Object.getOwnPropertyDescriptor(proto, 'srcObject');
  if (srcObjectDesc && srcObjectDesc.get && srcObjectDesc.set) {
    Object.defineProperty(proto, 'srcObject', {
      configurable: true,
      enumerable: srcObjectDesc.enumerable,
      get: srcObjectDesc.get,
      set: function (value) {
        srcObjectDesc.set.call(this, value);
        var b = boosted.get(this);
        if (b && b.stream) boost.restream(this);
        if (known.has(this)) apply(this);
      }
    });
  }

  // Catches elements created with `new Audio()` that never enter the DOM.
  proto.play = function () {
    adopt(this);
    return nativePlay.apply(this, arguments);
  };

  hookWebAudio();

  function hookWebAudio() {
    var Ctx = window.AudioContext || window.webkitAudioContext;
    var Node = window.AudioNode;
    if (!Ctx || !Node || !Node.prototype.connect) return;

    var nodeProto = Node.prototype;
    var nativeConnect = nodeProto.connect;
    var nativeDisconnect = nodeProto.disconnect;

    // True for ctx.destination of a real-time context. OfflineAudioContext
    // renders to a buffer, not the speakers, so it is left alone.
    function isSpeakers(target) {
      if (!target || typeof target !== 'object') return false;
      var ctx = target.context;
      return !!ctx && ctx.destination === target && ctx instanceof Ctx;
    }

    function masterFor(ctx) {
      var master = masters.get(ctx);
      if (master) return master;
      master = ctx.createGain();
      master.gain.value = gain();
      nativeConnect.call(master, ctx.destination);
      masters.set(ctx, master);
      masterRefs.add(new WeakRef(master));
      announce();
      return master;
    }

    nodeProto.connect = function (target) {
      if (!isSpeakers(target)) return nativeConnect.apply(this, arguments);
      var master;
      try {
        master = masterFor(target.context);
      } catch (e) {
        return nativeConnect.apply(this, arguments);
      }
      var args = Array.prototype.slice.call(arguments);
      args[0] = master;
      nativeConnect.apply(this, args);
      return target; // what the page passed, as the native call returns
    };

    nodeProto.disconnect = function (target) {
      if (isSpeakers(target) && masters.has(target.context)) {
        var args = Array.prototype.slice.call(arguments);
        args[0] = masters.get(target.context);
        return nativeDisconnect.apply(this, args);
      }
      return nativeDisconnect.apply(this, arguments);
    };

    // Find the prototype that defines createMediaElementSource.
    var owner = Ctx.prototype;
    while (owner && !Object.prototype.hasOwnProperty.call(owner, 'createMediaElementSource')) {
      owner = Object.getPrototypeOf(owner);
    }

    var nativeSource = owner ? owner.createMediaElementSource : null;
    if (owner) {
      owner.createMediaElementSource = function (el) {
        var source = nativeSource.apply(this, arguments);
        routed.add(el);
        register(el);
        apply(el);
        return source;
      };
    }

    // One context per page for elements we boost. Made with the native
    // constructor and wired with nativeConnect, so it never gets a master.
    var boostCtx = null;
    var hasElementSource = false; // an element source is routed for good

    function boostContext() {
      if (!boostCtx) {
        boostCtx = new Ctx();
        // Elements we routed go silent when it stops running, so try to
        // get it back, and report 'click' if that needs a gesture.
        boostCtx.addEventListener('statechange', function () {
          if (boostCtx.state === 'running') {
            applyAll();
          } else {
            resumeBoost();
            report();
          }
        });
        // Without a user gesture on the page it stays suspended; try again
        // on the next one.
        ['click', 'keydown'].forEach(function (type) {
          window.addEventListener(type, resumeBoost, true);
        });
      }
      if (boostCtx.state === 'running') return boostCtx;
      resumeBoost();
      return null;
    }

    // Needed while boosting, and at any factor once an element source is
    // routed, as that element only plays through our context.
    function resumeBoost() {
      if (boostCtx.state === 'running' || boostCtx.state === 'closed') return;
      if (gain() <= 1 && !hasElementSource) return;
      try {
        boostCtx.resume().catch(function () {});
      } catch (e) {
        /* closed or not allowed */
      }
    }

    // Element -> its own GainNode -> speakers. A stream (WebRTC) is read
    // with createMediaStreamSource, as routing the element itself has given
    // silence in Chrome for remote streams.
    function route(el) {
      var stream = streamOf(el);
      if (!stream && !(nativeSource && boostSafe(el))) return;
      var ctx = boostContext();
      if (!ctx) return;
      var source;
      try {
        source = stream ? ctx.createMediaStreamSource(stream) : nativeSource.call(ctx, el);
      } catch (e) {
        return; // e.g. a stream with no audio tracks
      }
      var node = ctx.createGain();
      nativeConnect.call(source, node);
      nativeConnect.call(node, ctx.destination);
      boosted.set(el, { source: source, node: node, stream: stream });
      if (!stream) hasElementSource = true;
    }

    // Only for streams; an element source cannot be undone.
    function unroute(el) {
      var b = boosted.get(el);
      nativeDisconnect.call(b.source);
      nativeDisconnect.call(b.node);
      boosted.delete(el);
    }

    // The page gave a boosted stream element a new srcObject.
    function restream(el) {
      var b = boosted.get(el);
      var stream = streamOf(el);
      nativeDisconnect.call(b.source);
      if (stream) {
        try {
          b.source = boostCtx.createMediaStreamSource(stream);
          b.stream = stream;
          nativeConnect.call(b.source, b.node);
          return;
        } catch (e) {
          /* no audio tracks: put the element back below */
        }
      }
      unroute(el);
    }

    function running() {
      return !!boostCtx && boostCtx.state === 'running';
    }

    boost = { route: route, unroute: unroute, restream: restream, running: running };
  }

  function scan(node) {
    if (!node || node.nodeType !== 1) return;
    if (node instanceof HTMLMediaElement) adopt(node);
    if (node.querySelectorAll) {
      var found = node.querySelectorAll('audio, video');
      for (var i = 0; i < found.length; i++) adopt(found[i]);
    }
  }

  new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var added = records[i].addedNodes;
      for (var j = 0; j < added.length; j++) scan(added[j]);
    }
  }).observe(document, { childList: true, subtree: true });

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || data.source !== 'tabvolume-ext') return;

    // Each apply and ping also sends the reason again, even if unchanged:
    // the worker may have lost it (e.g. its storage was cleared).
    if (data.type === 'apply') {
      if (typeof data.factor === 'number') factor = clampFactor(data.factor);
      muted = !!data.muted;
      applyAll(true);
      return;
    }

    // The isolated-world script may have started listening after we already
    // announced, so let it ask.
    if (data.type === 'ping') {
      if (hasMedia()) announce();
      report(true);
    }
  });

  // This document is going away: clear its reason. Back from the
  // back/forward cache, send it again.
  window.addEventListener('pagehide', function () {
    post(null);
  });
  window.addEventListener('pageshow', function (event) {
    if (event.persisted) report(true);
  });

  scan(document.documentElement);
  document.addEventListener('DOMContentLoaded', function () {
    scan(document.documentElement);
  });

  // Always posts, as heldReason starts unset.
  report();
})();
