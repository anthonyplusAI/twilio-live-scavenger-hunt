import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const playerSource = readFileSync(new URL('../../public/player.js', import.meta.url), 'utf8')
  .replace(/\bimport\(/, 'loadFixtureSDK(');
const turn = () => new Promise(setImmediate);
const pendingUntilAbort = signal => new Promise((_, reject) => {
  signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
});
const testFrame = new Blob(['frame'], { type: 'image/jpeg' });

function phone({ encodeFrame = send => send(testFrame), upload = async () => Response.json({ ok: true }),
  mediaMode = 'twilio', respondReady, respondMediaToken, importSDK } = {}) {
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
  const nativeTrack = { readyState: 'live', addEventListener() {}, stop() {} };
  const nativeStream = { getVideoTracks: () => [nativeTrack], getTracks: () => [nativeTrack] };
  let sdkLoads = 0;
  let canvasCaptures = 0;
  let publishedStream;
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
      body: { append() {} },
      createElement(kind) {
        if (kind === 'video')
          return { videoWidth: 1280, videoHeight: 720, readyState: 2, play: async () => {}, remove() {} };
        return {
          getContext: () => ({ fillRect() {}, drawImage() {} }), toBlob: encodeFrame,
          captureStream() { canvasCaptures += 1; return {}; },
        };
      },
    },
    navigator: { mediaDevices: { getUserMedia: async () => nativeStream } },
    HTMLCanvasElement: class { captureStream() {} },
    HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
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
        return respondMediaToken?.(options) ?? Response.json({ mode: mediaMode, token: 'token', roomName: 'heat' });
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
    async loadFixtureSDK(url) {
      sdkLoads += 1;
      await importSDK?.(url);
      return {
        async connectPlayer({ stream }) {
          publishedStream = stream;
          connections += 1;
          return { disconnect() { disconnects += 1; } };
        },
      };
    },
    lobby: state(false),
    mediaMode,
  });
  vm.runInContext(playerSource, context);
  vm.runInContext(`app.event = { name: 'Live Scavenger Hunt', mediaMode, leadCapture: { enabled: false } };
    app.state = lobby; app.player = { ...lobby.roster[0], heat: 1 }; app.view = 'preview'; app.token = 'player-token';
    app.camera = {}; app.cameraVideo = { videoWidth: 540, videoHeight: 960 };`, context);
  return {
    goLive: () => vm.runInContext('goLive()', context),
    captureCamera: () => vm.runInContext('app.camera = null; enableCamera()', context),
    previewStream: () => element('camera').srcObject,
    retryConnection: () => vm.runInContext('ensureMediaReady()', context),
    html: () => element('screen').innerHTML,
    counts: () => ({ connections, disconnects, readyRequests }),
    media: () => ({ sdkLoads, canvasCaptures, nativeStream, publishedStream }),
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

test('a cold Video SDK load overlaps the token request without starting the room early', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const player = phone({ respondMediaToken: () => promise });
  const goLive = player.goLive();
  await turn();
  try {
    assert.equal(player.media().sdkLoads, 1);
    assert.equal(player.counts().connections, 0);
  } finally { resolve(Response.json({ mode: 'twilio', token: 'token', roomName: 'heat' })); }
  await goLive;
  assert.equal(player.counts().connections, 1);
});

test('camera permission warms Video in live mode without publishing or loading it in rehearsal', async () => {
  for (const mediaMode of ['twilio', 'rehearsal']) {
    const player = phone({ mediaMode });
    await player.captureCamera();
    assert.equal(player.media().sdkLoads, mediaMode === 'twilio' ? 1 : 0);
    assert.equal(player.counts().connections, 0);
    await player.goLive();
    assert.equal(player.media().sdkLoads, mediaMode === 'twilio' ? 1 : 0);
  }
});

test('Go live retries a failed SDK preload with a fresh module URL', async () => {
  const firstImport = Promise.withResolvers();
  const token = Promise.withResolvers();
  const moduleMap = new Map();
  const player = phone({
    respondMediaToken: () => token.promise,
    importSDK(url) {
      // Browsers reuse the failed module response when importing the same URL.
      if (!moduleMap.has(url))
        moduleMap.set(url, moduleMap.size === 0 ? firstImport.promise : Promise.resolve());
      return moduleMap.get(url);
    },
  });
  await player.captureCamera();
  const goLive = player.goLive();
  await turn();
  firstImport.reject(new Error('The SDK request received a 503'));
  await turn();
  token.resolve(Response.json({ mode: 'twilio', token: 'token', roomName: 'heat' }));
  await goLive;
  assert.deepEqual([...moduleMap.keys()], ['/vendor/video-client.js', '/vendor/video-client.js?retry=1']);
  assert.equal(player.counts().connections, 1);
});

test('a stalled Video SDK import times out and Retry loads a fresh URL', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const imports = [];
  let failure;
  const player = phone({ importSDK(url) {
    imports.push(url);
    if (imports.length === 1) return new Promise(() => {});
  } });
  const goLive = player.goLive().catch(error => { failure = error; });
  await turn();
  t.mock.timers.tick(11_000);
  await turn();
  assert.match(failure?.message || '', /Retry connection/);
  await goLive;
  assert.equal(player.counts().connections, 0);

  await player.retryConnection();
  assert.deepEqual(imports, ['/vendor/video-client.js', '/vendor/video-client.js?retry=1']);
  assert.equal(player.counts().connections, 1);
});

test('a landscape camera previews and publishes the original native stream', async () => {
  const player = phone();
  await player.captureCamera();
  await player.goLive();
  const { canvasCaptures, nativeStream, publishedStream } = player.media();
  assert.equal(player.previewStream(), nativeStream);
  assert.equal(publishedStream, nativeStream);
  assert.equal(canvasCaptures, 0);
});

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
