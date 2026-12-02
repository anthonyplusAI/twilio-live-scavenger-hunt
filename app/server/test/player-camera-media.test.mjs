import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const playerSource = readFileSync(new URL('../../public/player.js', import.meta.url), 'utf8')
  .replace("import('/vendor/video-client.js')", 'Promise.resolve(videoClient)');
const turn = () => new Promise(setImmediate);
const pendingUntilAbort = signal => new Promise((_, reject) => {
  signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
});
const testFrame = new Blob(['frame'], { type: 'image/jpeg' });

function phone({ encodeFrame = send => send(testFrame), upload = async () => Response.json({ ok: true }),
  respondReady, respondMediaToken } = {}) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      dataset: {}, textContent: '', innerHTML: '',
      addEventListener() {}, querySelector() { return null; }, setAttribute() {},
      play: async () => {},
    });
    return elements.get(id);
  };
  const storage = { getItem() { return null; }, removeItem() {} };
  let connections = 0;
  let disconnects = 0;
  let readyRequests = 0;
  let uploadTick;
  const state = (mediaConnected, status = 'joined') => ({
    phase: 'lobby', heat: 1, version: status === 'ready' ? 3 : mediaConnected ? 2 : 1,
    readyCount: status === 'ready' ? 1 : 0,
    roster: [{ id: 'ada', alias: 'Ada', slot: 1, status, mediaConnected }],
  });
  const context = vm.createContext({
    location: { pathname: '/e/live-scavenger-hunt/play', search: '' }, URLSearchParams,
    document: {
      getElementById: element,
      querySelectorAll() { return []; },
      createElement() {
        return { getContext: () => ({ drawImage() {} }), toBlob: encodeFrame };
      },
    },
    window: { addEventListener() {} }, localStorage: storage, sessionStorage: storage,
    innerWidth: 390, innerHeight: 844,
    Date, Blob, AbortController, setTimeout, clearTimeout,
    setInterval(callback, delay) {
      if (delay === 1600) uploadTick = callback;
      return 1;
    },
    clearInterval() {},
    async fetch(url, options) {
      if (url.endsWith('/media-token'))
        return respondMediaToken?.(options) ?? Response.json({ mode: 'twilio', token: 'token', roomName: 'heat' });
      if (url.endsWith('/frame')) return upload(options);
      if (url.endsWith('/ready')) {
        readyRequests += 1;
        const snapshot = state(true, 'ready');
        return respondReady?.(options, readyRequests) ??
          Response.json({ player: { ...snapshot.roster[0], heat: 1 }, state: snapshot });
      }
      // The normal boot fetch is held while the test provides a lobby.
      return new Promise(() => {});
    },
    videoClient: {
      async connectPlayer() {
        connections += 1;
        return { disconnect() { disconnects += 1; } };
      },
    },
    lobby: state(false),
  });
  vm.runInContext(playerSource, context);
  vm.runInContext(`app.event = { name: 'Live Scavenger Hunt', mediaMode: 'twilio', leadCapture: { enabled: false } };
    app.state = lobby; app.player = { ...lobby.roster[0], heat: 1 }; app.view = 'preview'; app.token = 'player-token';
    app.camera = {}; app.cameraVideo = { videoWidth: 540, videoHeight: 960 };`, context);
  return {
    goLive: () => vm.runInContext('goLive()', context),
    retryConnection: () => vm.runInContext('ensureMediaReady()', context),
    html: () => element('screen').innerHTML,
    counts: () => ({ connections, disconnects, readyRequests }),
    tickUpload: () => uploadTick?.(),
    confirmMedia(status) {
      context.payload = { state: state(true, status) };
      vm.runInContext('applyState(payload)', context);
    },
    advanceHeat() {
      context.payload = { state: { ...state(true, 'ready'), heat: 2, version: 4 } };
      vm.runInContext('applyState(payload)', context);
    },
  };
}

test('a stalled evidence upload does not delay the phone becoming ready', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const player = phone({ upload: () => promise });
  const goLive = player.goLive();
  await turn();
  try {
    assert.equal(player.counts().readyRequests, 1);
    assert.match(player.html(), /Your camera is connected/);
  } finally { resolve(Response.json({ ok: true })); }
  await goLive;
});

test('a hung upload times out so the next evidence frame can be sent', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const attempts = [];
  const player = phone({ upload: ({ signal }) => {
    attempts.push(signal);
    if (attempts.length > 1) return Response.json({ ok: true });
    return pendingUntilAbort(signal);
  } });
  void player.goLive();
  await turn();
  t.mock.timers.tick(10_000);
  await turn();
  await player.tickUpload();
  assert.equal(attempts[0]?.aborted, true);
  assert.equal(attempts.length, 2);
});

test('a JPEG finishing after the heat changes is discarded and the next upload carries its heat', async () => {
  const sentHeats = [];
  let finishFirstFrame;
  const player = phone({
    encodeFrame(send) {
      if (finishFirstFrame) send(testFrame);
      else finishFirstFrame = send;
    },
    upload({ headers }) {
      sentHeats.push(new Headers(headers).get('X-Camera-Heat'));
      return Response.json({ ok: true });
    },
  });
  await player.goLive();
  player.advanceHeat();
  finishFirstFrame(testFrame);
  await turn();
  assert.deepEqual(sentHeats, []);

  await player.tickUpload();
  assert.deepEqual(sentHeats, ['2']);
});

test('a temporary readiness failure keeps the camera published', async () => {
  const player = phone({ respondReady: () => Response.json({ error: 'Please retry.' }, { status: 503 }) });
  await assert.rejects(player.goLive(), /Please retry/);
  assert.deepEqual(player.counts(), { connections: 1, disconnects: 0, readyRequests: 1 });
});

test('delayed server confirmation readies the same camera publication', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let confirmed = false;
  const player = phone({ respondReady: () => confirmed
    ? Response.json({ player: { id: 'ada', alias: 'Ada', heat: 1, slot: 1, status: 'ready', mediaConnected: true } })
    : Response.json({ error: 'Connect your camera.', code: 'media_required' }, { status: 409 }) });
  const goLive = player.goLive().catch(() => {});
  await turn();
  t.mock.timers.tick(16_000);
  await goLive;
  const earlierRequests = player.counts().readyRequests;
  confirmed = true;
  player.confirmMedia();
  await turn();
  assert.ok(player.counts().readyRequests > earlierRequests);
  assert.equal(player.counts().connections, 1);
  assert.match(player.html(), /Your camera is connected/);
});

test('a hung readiness response body cannot consume camera confirmation', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let firstRequest;
  const player = phone({ respondReady: ({ signal }, attempt) => {
    if (attempt !== 1) return;
    firstRequest = signal;
    return { ok: true, json: () => pendingUntilAbort(signal) };
  } });
  const goLive = player.goLive();
  await turn();
  player.confirmMedia();
  assert.equal(player.counts().readyRequests, 1);
  t.mock.timers.tick(6_000);
  await turn();
  assert.equal(firstRequest?.aborted, true);
  assert.deepEqual(player.counts(), { connections: 1, disconnects: 0, readyRequests: 2 });
  await goLive;
  assert.match(player.html(), /1 READY/);
});

test('a readiness timeout does not report an error after the lobby confirms readiness', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const player = phone({ respondReady: ({ signal }) => ({
    ok: true, json: () => pendingUntilAbort(signal),
  }) });
  player.confirmMedia();
  const goLive = player.goLive().catch(error => error);
  await turn();
  player.confirmMedia('ready');
  assert.match(player.html(), /1 READY/);
  t.mock.timers.tick(6_000);
  assert.equal(await goLive, undefined);
  assert.deepEqual(player.counts(), { connections: 1, disconnects: 0, readyRequests: 1 });
  assert.match(player.html(), /1 READY/);
});

test('a stalled camera token request leaves the preview available for Retry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let firstRequest;
  let requests = 0;
  const player = phone({ respondMediaToken: ({ signal }) => {
    requests += 1;
    if (requests !== 1) return;
    firstRequest = signal;
    return pendingUntilAbort(signal);
  } });
  const goLive = player.goLive();
  const rejected = assert.rejects(goLive, /Retry connection/);
  await turn();
  t.mock.timers.tick(11_000);
  await turn();
  assert.equal(firstRequest?.aborted, true);
  await rejected;
  assert.match(player.html(), /CAMERA ON/);
  await player.retryConnection();
  assert.equal(player.counts().connections, 1);
  assert.match(player.html(), /1 READY/);
});
