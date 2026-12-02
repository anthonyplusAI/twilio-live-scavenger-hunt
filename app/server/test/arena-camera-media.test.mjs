import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../public/arena.js', import.meta.url), 'utf8')
  .replace(/import\(([^)]+)\)/g, 'loadVideoClient($1)');

class Element extends EventTarget {
  constructor(tagName = 'DIV') {
    super();
    this.tagName = tagName;
    this.dataset = {};
    this.style = { setProperty() {} };
    this.children = [];
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
    };
  }

  append(child) {
    child.remove();
    child.parentElement = this;
    this.children.push(child);
  }

  prepend(child) {
    this.append(child);
    this.children.unshift(this.children.pop());
  }

  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }

  replaceChildren() { this.children.slice().forEach(child => child.remove()); }

  replaceWith(replacement) {
    const parent = this.parentElement;
    const index = parent.children.indexOf(this);
    this.remove();
    parent.children.splice(index, 0, replacement);
    replacement.parentElement = parent;
  }
  setAttribute() {}
  play() { return Promise.resolve(); }

  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(selector.startsWith('.') && (child.classList.contains(selector.slice(1)) ||
        child.className?.split(' ').includes(selector.slice(1))) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function arena(mode, { stallAuth = false, stallToken = false, importSdk } = {}) {
  let now = 10_000;
  let version = 0;
  let authFailure = 0;
  let timerId = 0;
  const timers = new Map();
  const advance = ms => {
    now += ms;
    for (const [id, { due, callback }] of timers) {
      if (due > now) continue;
      timers.delete(id);
      callback();
    }
  };
  const stalled = signal => new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const nodes = new Map();
  const imageRequests = [];
  const connections = [];
  const tokenRequests = [];
  const requestSignals = [];
  const sdkRequests = [];
  const snapshotRequests = [];
  const streams = [];
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  const tiles = element('players');
  function tileTemplate() {
    const content = {};
    return {
      content,
      set innerHTML(markup) {
        const [, id, label] = markup.match(/data-player-id="([^"]*)"[^]*?<span class="tile-state">([^<]*)/);
        const tile = new Element('ARTICLE');
        tile.dataset.playerId = id;
        const art = new Element();
        art.classList.add('feed-art');
        tile.append(art);
        const status = new Element('SPAN');
        status.classList.add('tile-state');
        status.textContent = label;
        tile.append(status);
        content.firstElementChild = tile;
      },
    };
  }
  class Image extends Element {
    constructor() { super('IMG'); }
    set src(value) {
      this.url = value;
      if (value.startsWith('/api/')) imageRequests.push(this);
    }
    get src() { return this.url; }
    removeAttribute(name) { if (name === 'src') this.url = ''; }
    load() {
      this.naturalWidth = 100;
      this.naturalHeight = 160;
      this.onload();
    }
  }
  const decodedStill = 'data:image/jpeg;base64,fixture';
  let lastStillSource;
  const canvas = {
    getContext: () => ({ drawImage(element) { lastStillSource = element; } }),
    toDataURL: () => decodedStill,
  };
  const context = vm.createContext({
    location: { pathname: '/e/test/arena', search: '' }, URLSearchParams, URL, AbortController,
    document: {
      getElementById: element,
      createElement(tag) {
        if (tag === 'img') return new Image();
        if (tag === 'canvas') return canvas;
        if (tag === 'template') return tileTemplate();
        return new Element(tag.toUpperCase());
      },
    },
    window: {}, addEventListener() {}, getComputedStyle: () => ({}), Image,
    EventSource: class extends EventTarget {
      constructor(url) { super(); this.url = url; streams.push(this); }
    },
    setInterval() { return 1; },
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, delay) {
      timers.set(++timerId, { due: now + delay, callback });
      return timerId;
    },
    clearTimeout(id) { timers.delete(id); },
    crypto: { randomUUID: () => 'ae795341-2d85-49dc-be1b-0e2aa3dcfbb6' },
    fetch(url, { signal } = {}) {
      if (url === '/api/auth/session') {
        requestSignals.push(signal);
        if (stallAuth) return stalled(signal);
        return authFailure
          ? Promise.resolve({ ok: false, status: authFailure, json: async () => ({ error: 'Session error' }) })
          : Promise.resolve({ ok: true, json: async () => ({ csrfToken: 'test' }) });
      }
      if (url.includes('/media-token?')) {
        requestSignals.push(signal);
        tokenRequests.push(url);
        if (stallToken) return stalled(signal);
        return Promise.resolve({ ok: true, json: async () => ({ mode: 'twilio', roomName: 'room', token: 'token' }) });
      }
      // Hold the boot snapshot while tests drive state through the event stream.
      snapshotRequests.push({ url, signal });
      return stalled(signal);
    },
    loadVideoClient: async url => {
      sdkRequests.push(url);
      await importSdk?.(url);
      return {
        async connectWall(callbacks) {
          const connection = { ...callbacks, disconnect() { callbacks.onDisconnected(); } };
          connections.push(connection);
          return connection;
        },
      };
    },
  });
  vm.runInContext(source, context);
  return {
    connections, imageRequests, tokenRequests, requestSignals, sdkRequests, snapshotRequests, streams, decodedStill, advance,
    tile: () => tiles.children.find(tile => tile.dataset.playerId === 'a'),
    signInLink: () => element('cameraSignIn'),
    lastStillSource: () => lastStillSource,
    async state({ mediaConnected = false, status = 'joined', heat = 1, inRoster = true, phase = 'lobby', secondPlayer = false } = {}) {
      const roster = inRoster ? [{ id: 'a', alias: 'Ada', slot: 1, status, mediaConnected }] : [];
      if (secondPlayer) roster.push({ id: 'b', alias: 'Bea', slot: 2, status: 'joined', mediaConnected: false });
      context.payload = {
        event: { name: 'Test event', mediaMode: mode }, serverTime: now,
        state: { phase, heat, version: ++version, roster },
      };
      vm.runInContext('applyState(payload)', context);
      await vm.runInContext('ensureMedia()', context);
    },
    async authError(status) {
      authFailure = status;
      advance(5_001);
      await vm.runInContext('ensureMedia()', context);
    },
    tick() {
      advance(700);
      vm.runInContext('refreshCameraFrames()', context);
    },
  };
}

function camera() {
  const video = new Element('VIDEO');
  video.readyState = 0;
  video.playing = () => {
    video.readyState = 3;
    video.videoWidth = 100;
    video.videoHeight = 160;
    video.dispatchEvent(new Event('playing'));
  };
  return video;
}

test('a subscribed camera can play while its roster entry is waiting for the Video callback', async () => {
  const wall = arena('twilio');
  await wall.state();
  const video = camera();
  wall.connections[0].onTrack({ identity: 'p:a', element: video, track: {} });
  video.playing();
  assert.equal(wall.tile().classList.contains('is-live'), true);
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Live');

  const liveTile = wall.tile();
  await wall.state({ mediaConnected: true });
  assert.ok(wall.tile() === liveTile);

  await wall.state({ status: 'ready' });
  assert.equal(wall.tile().querySelector('.feed-video'), video);
  await wall.state({ inRoster: false });
  assert.equal(video.parentElement, null);
});

test('the roster cannot mark a camera Live before playback', async () => {
  const wall = arena('twilio');
  await wall.state({ mediaConnected: true });
  const video = camera();
  wall.connections[0].onTrack({ identity: 'p:a', element: video, track: {} });
  assert.equal(wall.tile().classList.contains('is-live'), false);
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Camera connecting');
});

test('an old track cannot clear its replacement or play in the next heat', async () => {
  const wall = arena('twilio');
  await wall.state({ mediaConnected: true });
  const original = wall.connections[0];
  const first = camera();
  const replacement = camera();
  original.onTrack({ identity: 'p:a', element: first, track: {} });
  first.playing();
  original.onTrack({ identity: 'p:a', element: replacement, track: {} });
  replacement.playing();
  original.onTrackRemoved({ identity: 'p:a', element: first });
  assert.equal(wall.tile().classList.contains('is-live'), true);
  assert.equal(wall.tile().querySelector('.feed-video'), replacement);

  await wall.state({ heat: 2, mediaConnected: true });
  original.onTrack({ identity: 'p:a', element: first, track: {} });
  first.playing();
  assert.equal(wall.tile().classList.contains('is-live'), false);
  assert.equal(wall.tile().querySelector('.feed-video'), null);
});

test('only player Video identities render on the wall', async () => {
  const wall = arena('twilio');
  await wall.state({ mediaConnected: true });
  const video = camera();
  wall.connections[0].onTrack({ identity: 'wall:test:a', element: video, track: {} });
  video.playing();
  assert.equal(wall.tile().querySelector('.feed-video'), null);
});

test('room reconnects keep the same unique page identity', async () => {
  const wall = arena('twilio');
  await wall.state();
  wall.connections[0].onDisconnected();
  wall.advance(1_000);
  await new Promise(setImmediate);
  assert.deepEqual(wall.tokenRequests.map(path => new URL(path, 'https://example.com').searchParams.get('displayId')),
    ['ae795341-2d85-49dc-be1b-0e2aa3dcfbb6', 'ae795341-2d85-49dc-be1b-0e2aa3dcfbb6']);
});

test('the next rehearsal poll recovers from a missing first JPEG', async () => {
  const wall = arena('rehearsal');
  await wall.state({ mediaConnected: true });
  wall.tick();
  wall.imageRequests[0].onerror();
  wall.tick();
  assert.equal(wall.imageRequests.length, 2);
});

test('a rehearsal JPEG reuses its decoded image across roster redraws', async () => {
  const wall = arena('rehearsal');
  await wall.state({ mediaConnected: true });
  wall.tick();
  const [image] = wall.imageRequests;
  image.load();
  assert.equal(wall.imageRequests.length, 1);
  assert.equal(wall.tile().querySelector('.rehearsal-frame'), image);

  await wall.state({ mediaConnected: true, status: 'ready' });
  assert.equal(wall.tile().querySelector('.rehearsal-frame'), image);
});

test('a stalled rehearsal JPEG expires without replacing the last good frame', async () => {
  const wall = arena('rehearsal');
  await wall.state({ mediaConnected: true });
  wall.tick();
  const [good] = wall.imageRequests;
  good.load();

  wall.tick();
  const stalled = wall.imageRequests[1];
  wall.advance(5_000);
  wall.tick();
  assert.equal(wall.imageRequests.length, 3);
  assert.equal(stalled.src, '');
  assert.ok(wall.tile().querySelector('.rehearsal-frame') === good);

  stalled.load();
  stalled.onerror();
  wall.tick();
  assert.equal(wall.imageRequests.length, 3);
  assert.ok(wall.tile().querySelector('.rehearsal-frame') === good);

  const replacement = wall.imageRequests[2];
  replacement.load();
  assert.ok(wall.tile().querySelector('.rehearsal-frame') === replacement);
});

test('a JPEG requested in an old heat cannot appear in the next heat', async () => {
  const wall = arena('rehearsal');
  await wall.state({ mediaConnected: true });
  wall.tick();
  const [oldImage] = wall.imageRequests;
  await wall.state({ heat: 2, mediaConnected: true });
  oldImage.load();
  assert.equal(wall.tile().querySelector('.rehearsal-frame'), null);
  assert.equal(wall.tile().classList.contains('is-live'), false);
});

test('a JPEG that arrives after sign-out is never mounted', async () => {
  const wall = arena('rehearsal');
  await wall.state({ mediaConnected: true });
  wall.tick();
  const [image] = wall.imageRequests;
  await wall.authError(401);
  image.load();
  assert.equal(wall.tile().classList.contains('is-live'), false);
  assert.ok(!wall.tile().querySelector('.rehearsal-frame'));
});

test('the result uses the last playable Twilio frame and removes the live video', async () => {
  const wall = arena('twilio');
  await wall.state();
  const video = camera();
  wall.connections[0].onTrack({ identity: 'p:a', element: video, track: {} });
  video.playing();

  await wall.state({ phase: 'result', status: 'finished' });
  assert.ok(wall.tile().querySelector('.frozen-frame'));
  assert.equal(wall.tile().querySelector('.frozen-frame').src, wall.decodedStill);
  assert.equal(video.parentElement, null);
  assert.equal(wall.tile().classList.contains('is-live'), false);
});

test('transient auth checks leave a verified wall playing until its 15-second lease expires', async () => {
  const wall = arena('twilio');
  await wall.state();
  const video = camera();
  wall.connections[0].onTrack({ identity: 'p:a', element: video, track: {} });
  video.playing();

  await wall.authError(503);
  assert.equal(wall.tile().classList.contains('is-live'), true);
  assert.ok(wall.tile().querySelector('.feed-video') === video);

  wall.advance(10_000);
  assert.equal(wall.tile().classList.contains('is-live'), false);
  assert.ok(!wall.tile().querySelector('.feed-video'));
});

test('a transient auth check does not mint a replacement wall token', async () => {
  const wall = arena('twilio');
  await wall.state();
  await wall.authError(503);
  wall.connections[0].onDisconnected();
  wall.advance(1_000);
  await new Promise(setImmediate);
  assert.equal(wall.tokenRequests.length, 1);
});

for (const [label, options] of [['auth', { stallAuth: true }], ['wall token', { stallToken: true }]]) {
  test(`a stuck ${label} request is aborted`, async () => {
    const wall = arena('twilio', options);
    const starting = wall.state();
    const outcome = starting.catch(error => error.name);
    await new Promise(setImmediate);
    const signal = wall.requestSignals.at(-1);
    assert.ok(signal?.aborted === false);
    wall.advance(8_001);
    assert.equal(signal.aborted, true);
    await outcome;
    assert.equal(wall.connections.length, 0);
  });
}

test('sign-out clears the wall’s frozen result frames', async () => {
  const wall = arena('twilio');
  await wall.state();
  const video = camera();
  wall.connections[0].onTrack({ identity: 'p:a', element: video, track: {} });
  video.playing();
  await wall.state({ phase: 'result', status: 'finished' });

  await wall.authError(401);
  assert.ok(!wall.tile().querySelector('.frozen-frame'));
  assert.equal(wall.tile().classList.contains('is-frozen'), false);
});


test('an occupied signed-out arena offers the current wall as its sign-in destination', async () => {
  const wall = arena('twilio');
  await wall.authError(401);
  await wall.state({ mediaConnected: true, status: 'ready' });

  assert.equal(wall.signInLink().hidden, false);
  assert.equal(wall.signInLink().href, '/login?next=%2Fe%2Ftest%2Farena');
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Sign in');
  assert.equal(wall.connections.length, 0);
  wall.tick();
  assert.equal(wall.imageRequests.length, 0);

  await wall.state({ inRoster: false });
  assert.equal(wall.signInLink().hidden, true);
});

test('a signed-in Twilio tile shows fresh same-heat snapshots until its video plays', async () => {
  const wall = arena('twilio');
  await wall.state({ mediaConnected: true, status: 'ready', heat: 3 });
  wall.tick();
  assert.equal(wall.imageRequests.length, 1);
  const [snapshot] = wall.imageRequests;
  assert.equal(new URL(snapshot.src, 'https://example.com').searchParams.get('live'), '3');
  snapshot.load();
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Snapshots');
  assert.ok(wall.tile().querySelector('.camera-snapshot') === snapshot);

  const video = camera();
  wall.connections[0].onTrack({ identity: 'p:a', element: video, track: {} });
  assert.deepEqual(wall.tile().querySelector('.feed-art').children, [video, snapshot]);
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Snapshots');
  video.playing();
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Live');
  assert.equal(wall.tile().querySelector('.camera-snapshot'), null);
  wall.tick();
  assert.equal(wall.imageRequests.length, 1);
});

test('the Twilio snapshot expires when the wall cannot refresh it', async () => {
  const wall = arena('twilio');
  await wall.state({ mediaConnected: true, status: 'ready' });
  wall.tick();
  assert.equal(wall.imageRequests.length, 1);
  wall.imageRequests[0].load();
  wall.tick();
  assert.equal(wall.imageRequests.length, 1);
  wall.tick();
  assert.equal(wall.imageRequests.length, 2);
  wall.imageRequests[1].onerror();
  wall.advance(5_000);

  assert.equal(wall.tile().querySelector('.camera-snapshot'), null);
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Camera connecting');
});


const fallbackTransitions = [
  ['a new heat', wall => wall.state({ heat: 2, mediaConnected: true })],
  ['result', wall => wall.state({ phase: 'result', status: 'finished', mediaConnected: true })],
  ['sign-out', wall => wall.authError(401)],
];
for (const [label, transition] of fallbackTransitions) {
  test(`an in-flight Twilio snapshot is discarded after ${label}`, async () => {
    const wall = arena('twilio');
    await wall.state({ mediaConnected: true });
    wall.tick();
    const [image] = wall.imageRequests;
    await transition(wall);
    image.load();
    assert.equal(wall.tile().querySelector('.camera-snapshot'), null);
    assert.equal(wall.tile().classList.contains('is-snapshot'), false);
  });
}


test('the result freezes a visible Twilio snapshot instead of an older video frame', async () => {
  const wall = arena('twilio');
  await wall.state({ mediaConnected: true, status: 'ready' });
  const video = camera();
  wall.connections[0].onTrack({ identity: 'p:a', element: video, track: {} });
  video.playing();
  video.dispatchEvent(new Event('waiting'));
  wall.advance(1_200);

  wall.tick();
  const [snapshot] = wall.imageRequests;
  snapshot.load();
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Snapshots');

  await wall.state({ phase: 'result', status: 'finished', mediaConnected: true });
  assert.ok(wall.lastStillSource() === snapshot);
  assert.ok(wall.tile().querySelector('.frozen-frame'));
  assert.equal(wall.tile().querySelector('.camera-snapshot'), null);
});


test('a live tile stays mounted through readiness, added slots, and hunt state', async () => {
  const wall = arena('twilio');
  await wall.state({ mediaConnected: true });
  const video = camera();
  wall.connections[0].onTrack({ identity: 'p:a', element: video, track: {} });
  video.playing();
  const tile = wall.tile();
  const originalParent = video.parentElement;

  await wall.state({ status: 'ready', mediaConnected: true });
  assert.ok(wall.tile() === tile);
  await wall.state({ status: 'ready', mediaConnected: true, secondPlayer: true });
  assert.ok(wall.tile() === tile);
  await wall.state({ phase: 'hunt', status: 'active', mediaConnected: true, secondPlayer: true });
  assert.ok(wall.tile() === tile);
  assert.ok(video.parentElement === originalParent);
});

test('a short video wait keeps the live image while a sustained stall allows snapshots', async () => {
  const wall = arena('twilio');
  await wall.state({ mediaConnected: true, status: 'ready' });
  const video = camera();
  wall.connections[0].onTrack({ identity: 'p:a', element: video, track: {} });
  video.playing();

  video.dispatchEvent(new Event('waiting'));
  wall.tick();
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Live');
  assert.equal(wall.imageRequests.length, 0);
  video.playing();
  wall.tick();
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Live');

  video.dispatchEvent(new Event('waiting'));
  wall.advance(1500);
  wall.tick();
  assert.equal(wall.imageRequests.length, 1);
  wall.imageRequests[0].load();
  assert.equal(wall.tile().querySelector('.tile-state').textContent, 'Snapshots');
});

test('a terminal wall disconnect reconnects while the lobby state is unchanged', async () => {
  const wall = arena('twilio');
  await wall.state();
  wall.connections[0].onDisconnected();
  assert.equal(wall.tokenRequests.length, 1);
  wall.advance(1_000);
  await new Promise(setImmediate);
  assert.equal(wall.tokenRequests.length, 2);
  assert.equal(wall.connections.length, 2);
});

test('the Video bundle starts loading while an authorized wall token is in flight', async () => {
  const wall = arena('twilio', { stallToken: true });
  const opening = wall.state().catch(() => {});
  await new Promise(setImmediate);
  assert.equal(wall.tokenRequests.length, 1);
  assert.equal(wall.sdkRequests.length, 1);
  assert.equal(wall.connections.length, 0);
  wall.advance(8_001);
  await opening;
});

test('the arena consumes SSE while its first public HTTP snapshot is stalled', async () => {
  const wall = arena('twilio');
  assert.equal(wall.streams.length, 1);
  const payload = {
    event: { name: 'Test event', mediaMode: 'twilio' },
    state: { phase: 'lobby', heat: 1, version: 1, roster: [{ id: 'a', alias: 'Ada', slot: 1, status: 'ready', mediaConnected: true }] },
  };
  wall.streams[0].dispatchEvent(new MessageEvent('state', { data: JSON.stringify(payload) }));
  await new Promise(setImmediate);
  assert.ok(wall.tile());
  assert.equal(wall.connections.length, 1);
  const initialSignal = wall.snapshotRequests[0].signal;
  assert.equal(initialSignal.aborted, false);
  wall.advance(8_001);
  assert.equal(initialSignal.aborted, true);
  assert.ok(wall.tile());
});


test('an SDK module failure retries a fresh URL and reuses the successful import', async () => {
  const failedUrls = new Set();
  const wall = arena('twilio', { importSdk(url) {
    if (!url.includes('?')) failedUrls.add(url);
    if (failedUrls.has(url)) throw new Error('Cached SDK 503');
  } });
  await assert.rejects(wall.state(), /Cached SDK 503/);
  wall.advance(1_000);
  await new Promise(setImmediate);
  assert.deepEqual(wall.sdkRequests, ['/vendor/video-client.js', '/vendor/video-client.js?retry=1']);
  assert.equal(wall.connections.length, 1);

  wall.connections[0].onDisconnected();
  wall.advance(1_000);
  await new Promise(setImmediate);
  assert.equal(wall.sdkRequests.length, 2);
  assert.equal(wall.connections.length, 2);
});

test('a stalled SDK import is shared across heats and releases the room after ten seconds', async () => {
  const wall = arena('twilio', { importSdk(url) {
    if (!url.includes('?')) return new Promise(() => {});
  } });
  const first = wall.state().catch(() => {});
  await new Promise(setImmediate);
  const next = wall.state({ heat: 2 }).catch(() => {});
  await new Promise(setImmediate);
  assert.deepEqual(wall.sdkRequests, ['/vendor/video-client.js']);
  assert.equal(wall.connections.length, 0);

  wall.advance(10_001);
  await new Promise(setImmediate);
  wall.advance(1_000);
  await new Promise(setImmediate);
  assert.deepEqual(wall.sdkRequests, ['/vendor/video-client.js', '/vendor/video-client.js?retry=1']);
  assert.equal(wall.connections.length, 1);
  await Promise.all([first, next]);
});
