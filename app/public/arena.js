const slug = decodeURIComponent(location.pathname.split('/')[2] || 'demo');
const apiBase = `/api/e/${encodeURIComponent(slug)}`;
const adminBase = `/api/admin/e/${encodeURIComponent(slug)}`;
const routeBase = `/e/${encodeURIComponent(slug)}`;
const githubRepoUrl = 'https://github.com/anthonyplusAI/twilio-live-scavenger-hunt';
const requestedDemo = new URLSearchParams(location.search).get('demo');
const previewMode = ['hunt', 'vote', 'win', 'lose', 'tie', 'no-match'].includes(requestedDemo) ? requestedDemo : null;
const screen = document.getElementById('screen');
const players = document.getElementById('players');
const field = document.getElementById('field');
const $ = id => document.getElementById(id);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const pad = value => String(value || 0).padStart(2, '0');
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const countdownRetryDelays = [350, 700, 1_400, 2_800, 2_800];
const wallAuthMaxAge = 15_000;
const snapshotInterval = 1_400;
const snapshotDisplayAge = 5_000;
const liveFrameHold = 1_200;
const wallRetryDelays = [750, 1_500, 3_000, 5_000];
const displayId = globalThis.crypto?.randomUUID?.();

const app = {
  event: null,
  state: null,
  serverOffset: 0,
  lastServerTime: 0,
  lastPayloadAt: 0,
  lastSnapshotAttemptAt: 0,
  snapshotRequest: null,
  countdownBoundaryKey: null,
  countdownBoundaryWake: null,
  countdownRefreshAttempts: 0,
  countdownNextAttemptAt: 0,
  resultFrameHeat: null,
  resultFrames: new Map(),
  resultFrameTried: new Set(),
  lastGoodFrames: new Map(),
  connected: false,
  mediaStatus: 'Connecting',
  wallRoom: null,
  wallRetryTimer: null,
  wallRetryCount: 0,
  videoClient: null,
  videoClientRetries: 0,
  videoTracks: new Map(),
  cameraFrames: new Map(),
  evidenceSent: new Map(),
  evidenceBusy: new Set(),
  csrfToken: null,
  wallAuthorized: false,
  wallAuthUntil: 0,
  wallAuthExpiry: null,
  authCheckFailed: false,
  lastAuthCheckAt: 0,
  authBusy: null,
  renderSignature: '',
  previousPhase: null,
  previousCountdown: null,
  resultEffectKey: null,
};

$('operatorLink').href = `${routeBase}/operator`;
$('cameraSignIn').href = `/login?next=${encodeURIComponent(`${routeBase}/arena`)}`;
$('joinLink').href = `${routeBase}/play`;
$('joinQr').src = `${apiBase}/qr.svg?target=play`;
$('voteLink').href = `${routeBase}/vote`;
$('voteQr').src = `${apiBase}/qr.svg?target=vote`;
$('githubStarLink').href = previewMode ? githubRepoUrl : `${routeBase}/github?source=arena_link`;
$('githubQr').src = `${apiBase}/qr.svg?target=github${previewMode ? '&preview=1' : ''}`;

const now = () => Date.now() + app.serverOffset;
const timeLeft = deadline => deadline ? Math.max(0, Math.ceil((new Date(deadline).getTime() - now()) / 1000)) : 0;
const roster = () => Array.isArray(app.state?.roster) ? app.state.roster : [];
const canShowCamera = player => player.slot && ['joined', 'ready', 'locked', 'active'].includes(player.status);
const cameraPlayer = id => roster().find(player => player.id === id && canShowCamera(player));
const phase = () => app.state?.phase || 'lobby';
const winnerIds = () => Array.isArray(app.state?.winners) ? app.state.winners : [];
const cameraIdleStatus = () => app.wallAuthorized ? 'Camera connecting' : 'Sign in';
const frameStatus = () => app.event.mediaMode === 'twilio' ? 'Snapshots' : 'Live';

async function fetchJson(url, options = {}) {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  let value;
  try { value = await response.json(); } catch { value = {}; }
  if (!response.ok) {
    const error = new Error(value.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return value;
}

async function fetchWallJson(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    return await fetchJson(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function loadWallVideoClient() {
  if (app.videoClient) return app.videoClient;
  // Browsers can cache a failed module load for the lifetime of the page.
  const query = app.videoClientRetries ? `?retry=${app.videoClientRetries}` : '';
  let timeout;
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error('The wall video player took too long to load.')), 10_000);
  });
  app.videoClient = Promise.race([import(`/vendor/video-client.js${query}`), deadline])
    .catch(error => {
      app.videoClient = null;
      app.videoClientRetries += 1;
      throw error;
    })
    .finally(() => clearTimeout(timeout));
  return app.videoClient;
}

function countdownDeadline() {
  if (previewMode || app.state?.paused || !['countdown', 'locked'].includes(phase())) return null;
  const deadline = Date.parse(app.state?.countdownEndsAt || '');
  return Number.isFinite(deadline) ? deadline : null;
}

function resetCountdownBoundary() {
  clearTimeout(app.countdownBoundaryWake);
  app.countdownBoundaryWake = null;
  app.countdownBoundaryKey = null;
  app.countdownRefreshAttempts = 0;
  app.countdownNextAttemptAt = 0;
}

function trackCountdownBoundary() {
  const deadline = countdownDeadline();
  if (deadline === null) { resetCountdownBoundary(); return; }
  const key = `${app.state.heat}:${deadline}`;
  if (key !== app.countdownBoundaryKey) {
    resetCountdownBoundary();
    app.countdownBoundaryKey = key;
  }
  if (deadline > now() && !app.countdownBoundaryWake) {
    app.countdownBoundaryWake = setTimeout(() => {
      app.countdownBoundaryWake = null;
      maybeRefreshCountdown();
    }, Math.max(0, deadline - now() + 25));
  }
}

function maybeRefreshCountdown() {
  const deadline = countdownDeadline();
  if (deadline === null) { resetCountdownBoundary(); return; }
  trackCountdownBoundary();
  if (now() < deadline) return;
  clearTimeout(app.countdownBoundaryWake);
  app.countdownBoundaryWake = null;
  if (app.snapshotRequest || app.countdownRefreshAttempts >= countdownRetryDelays.length ||
      Date.now() < app.countdownNextAttemptAt) return;
  const attempt = app.countdownRefreshAttempts++;
  app.countdownNextAttemptAt = Date.now() + countdownRetryDelays[attempt];
  void refreshSnapshot();
}

function refreshSnapshot() {
  if (app.snapshotRequest) return app.snapshotRequest;
  app.lastSnapshotAttemptAt = Date.now();
  app.snapshotRequest = fetchWallJson(apiBase)
    .then(payload => {
      if (!payload?.state) return false;
      applyState(payload);
      return true;
    })
    .catch(() => { app.connected = false; return false; })
    .finally(() => { app.snapshotRequest = null; });
  return app.snapshotRequest;
}

function clearResultFrames() {
  for (const source of app.resultFrames.values()) {
    if (source.startsWith('blob:')) URL.revokeObjectURL(source);
  }
  app.resultFrames.clear();
  app.resultFrameTried = new Set();
  app.resultFrameHeat = null;
  for (const tile of players.children) {
    if (!tile.classList.contains('is-frozen')) continue;
    tile.querySelector('.frozen-frame')?.remove();
    tile.querySelector('.freeze-tag')?.remove();
    tile.classList.remove('is-frozen');
  }
}

function captureStill(element, { maxWidth = 480, maxHeight = 854, quality = .78 } = {}) {
  if (!element) return null;
  const video = element.tagName === 'VIDEO';
  const width = video ? element.videoWidth : element.naturalWidth;
  const height = video ? element.videoHeight : element.naturalHeight;
  if (!width || !height || (video && element.readyState < 2)) return null;
  try {
    const scale = Math.min(1, maxWidth / width, maxHeight / height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    canvas.getContext('2d', { alpha: false }).drawImage(element, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', quality);
  } catch { return null; }
}

function rememberPlayerFrame(playerId, element, force = false) {
  if (previewMode || !app.wallAuthorized || phase() === 'result' || !cameraPlayer(playerId)) return;
  const previous = app.lastGoodFrames.get(playerId);
  if (!force && previous?.heat === app.state.heat && Date.now() - previous.at < 1_600) return;
  const source = captureStill(element, { maxWidth: 320, maxHeight: 568, quality: .62 });
  if (source) app.lastGoodFrames.set(playerId, { heat: app.state.heat, at: Date.now(), source });
}

function rememberLiveFrames() {
  if (app.event?.mediaMode !== 'twilio' || !app.wallAuthorized || phase() === 'result') return;
  for (const [playerId, { element, playing }] of app.videoTracks) {
    if (playing) rememberPlayerFrame(playerId, element);
  }
}

function captureResultFrames(nextState) {
  if (previewMode || nextState.phase !== 'result' || app.resultFrameHeat === nextState.heat) return;
  clearResultFrames();
  app.resultFrameHeat = nextState.heat;
  for (const player of nextState.roster || []) {
    const tile = app.state?.heat === nextState.heat ? playerTile(player.id) : null;
    const source = tile?.classList.contains('is-live')
      ? tile.querySelector(tile.classList.contains('is-snapshot') ? '.camera-snapshot' : '.feed-video') : null;
    const frame = captureStill(source) ||
      (app.lastGoodFrames.get(player.id)?.heat === nextState.heat ? app.lastGoodFrames.get(player.id).source : null);
    if (frame) app.resultFrames.set(player.id, frame);
  }
  app.lastGoodFrames.clear();
}

function showResultFrame(playerId, source) {
  if (phase() !== 'result' || !app.wallAuthorized) return;
  const tile = playerTile(playerId);
  const art = tile?.querySelector('.feed-art');
  if (!art) return;
  let image = art.querySelector('.frozen-frame');
  if (!image) {
    image = document.createElement('img');
    image.className = 'feed-video frozen-frame';
    image.alt = '';
    art.append(image);
  }
  image.src = source;
  if (!art.querySelector('.freeze-tag')) {
    const tag = document.createElement('span');
    tag.className = 'freeze-tag';
    tag.textContent = 'FINAL FRAME';
    art.append(tag);
  }
  tile.classList.add('is-frozen');
}

async function fetchMissingResultFrame(playerId, heat) {
  const requests = app.resultFrameTried;
  const currentResult = () => app.wallAuthorized && app.resultFrameTried === requests &&
    app.resultFrameHeat === heat && phase() === 'result';
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (!currentResult()) return;
    try {
      const response = await fetch(`${apiBase}/frame/${encodeURIComponent(playerId)}?t=${Date.now()}`,
        { credentials: 'same-origin', cache: 'no-store' });
      if (response.status === 404) return;
      if (response.ok) {
        if (!response.headers.get('Content-Type')?.startsWith('image/jpeg')) return;
        const blob = await response.blob();
        if (!blob.size) return;
        const source = URL.createObjectURL(blob);
        if (!currentResult() || !roster().some(player => player.id === playerId)) {
          URL.revokeObjectURL(source);
          return;
        }
        app.resultFrames.set(playerId, source);
        showResultFrame(playerId, source);
        return;
      }
      if (![401, 403, 429, 500, 502, 503, 504].includes(response.status)) return;
    } catch { /* A short network interruption can recover during the result hold. */ }
    if (attempt < 3) {
      await new Promise(resolve => setTimeout(resolve, [750, 1_500, 3_000][attempt]));
    }
  }
}

function requestMissingResultFrames() {
  if (previewMode || !app.wallAuthorized || phase() !== 'result') return;
  const heat = app.state.heat;
  app.resultFrameHeat ??= heat;
  for (const player of roster()) {
    if (!player.slot || app.resultFrames.has(player.id) || app.resultFrameTried.has(player.id)) continue;
    app.resultFrameTried.add(player.id);
    void fetchMissingResultFrame(player.id, heat);
  }
}

function applyState(payload) {
  if (!payload?.state) return;
  const incomingVersion = Number(payload.state.version);
  const currentVersion = Number(app.state?.version);
  const incomingServerTime = payload.serverTime == null ? NaN : new Date(payload.serverTime).getTime();
  if (app.state && Number.isFinite(incomingVersion) && Number.isFinite(currentVersion) &&
      (incomingVersion < currentVersion ||
        (incomingVersion === currentVersion && Number.isFinite(incomingServerTime) &&
          incomingServerTime < app.lastServerTime))) return;
  const nextHeat = payload.state.heat;
  captureResultFrames(payload.state);
  if (payload.state.phase !== 'result' && app.resultFrameHeat !== null) clearResultFrames();
  if (payload.state.phase === 'lobby') {
    const currentIds = new Set((payload.state.roster || []).map(player => player.id));
    for (const id of app.lastGoodFrames.keys()) if (!currentIds.has(id)) app.lastGoodFrames.delete(id);
  }
  const previousPlayers = roster().filter(canShowCamera);
  const modeChanged = payload.event && app.event && payload.event.mediaMode !== app.event.mediaMode;
  if (app.state && (nextHeat !== app.state.heat || modeChanged)) {
    clearWallRetry();
    disconnectWall();
    clearCameraFrames();
    app.lastGoodFrames.clear();
    app.mediaStatus = 'Video reconnecting';
  }
  if (payload.serverTime) app.serverOffset = new Date(payload.serverTime).getTime() - Date.now();
  if (Number.isFinite(incomingServerTime)) app.lastServerTime = incomingServerTime;
  if (payload.event) app.event = payload.event;
  app.state = payload.state;
  trackCountdownBoundary();
  for (const { id } of previousPlayers) {
    if (cameraPlayer(id)) continue;
    removeTrack(id);
    app.evidenceSent.delete(id);
  }
  for (const id of app.cameraFrames.keys()) {
    if (phase() === 'result' || !cameraPlayer(id)?.mediaConnected) removeCameraFrame(id);
  }
  app.lastPayloadAt = Date.now();
  app.connected = true;
  render();
  requestMissingResultFrames();
  ensureMedia().catch(() => {});
}

function activeVote() {
  const vote = app.state?.vote;
  return vote && ['open', 'active'].includes(vote.status) ? vote : null;
}

function setHeadline(text) {
  const node = $('headline');
  if (node.textContent !== text) {
    node.textContent = text;
    node.classList.remove('flash');
    void node.offsetWidth;
    node.classList.add('flash');
  }
  node.classList.toggle('is-long', text.length > 29 && text.length <= 46);
  node.classList.toggle('is-extra-long', text.length > 46);
}

function render() {
  if (!app.event || !app.state) return;
  const currentPhase = phase();
  const vote = activeVote();
  const signature = JSON.stringify({
    event: app.event,
    mediaStatus: app.mediaStatus,
    wallAuthorized: app.wallAuthorized,
    phase: currentPhase,
    paused: app.state.paused,
    heat: app.state.heat,
    ready: app.state.readyCount,
    locked: app.state.lockedCount,
    prompt: app.state.prompt,
    winners: winnerIds(),
    roster: roster(),
    vote: vote && { id: vote.id, type: vote.type, status: vote.status },
  });
  if (signature === app.renderSignature) { updateClock(); return; }
  app.renderSignature = signature;
  screen.dataset.phase = currentPhase;
  screen.classList.toggle('is-no-match', currentPhase === 'result' && winnerIds().length === 0);
  $('eventName').textContent = app.event.name || 'Live Scavenger Hunt';
  document.title = `${app.event.name || 'Live Scavenger Hunt'} · Live arena`;
  $('heatNumber').textContent = previewMode ? 'PREVIEW' : `HEAT ${pad(app.state.heat || 1)}`;
  $('liveMark').textContent = app.mediaStatus;
  const needsSignIn = !previewMode && currentPhase !== 'result' && !app.wallAuthorized &&
    app.event.mediaMode !== 'unconfigured' && roster().some(canShowCamera);
  $('cameraSignIn').hidden = !needsSignIn;
  screen.classList.toggle('has-camera-sign-in', needsSignIn);
  renderTiles();
  syncResultEffects();
  const voteOpen = Boolean(vote && !app.state.paused);
  screen.classList.toggle('has-active-vote', voteOpen);
  $('voteLink').hidden = !voteOpen;
  $('footerStatus').hidden = !!vote || !!app.state.paused || currentPhase !== 'result';

  if (app.state.paused) {
    $('eyebrow').textContent = 'Booth paused';
    setHeadline(currentPhase === 'lobby' ? 'BOOTH PAUSED.' : 'HEAT PAUSED.');
    $('subline').textContent = currentPhase === 'lobby'
      ? 'Scan to join now. Staff will resume the booth when ready.'
      : 'Scan to join the next heat. Play resumes after staff return.';
  } else if (vote) {
    $('eyebrow').textContent = 'Audience vote';
    setHeadline(vote.type === 'creative' ? 'CROWD, MAKE THE CALL.' : 'PICK A CATEGORY.');
    $('subline').textContent = vote.type === 'creative'
      ? 'Scan to choose a player. New players can still join.'
      : 'Scan to choose the next clue type. Waiting players keep their spots.';
  } else if (currentPhase === 'countdown' || currentPhase === 'locked') {
    $('eyebrow').textContent = 'The challenge is sealed';
    setHeadline('GET READY.');
    $('subline').textContent = 'Everyone sees the prompt at GO.';
  } else if (currentPhase === 'hunt' || currentPhase === 'active') {
    $('eyebrow').textContent = 'Find it first';
    // The public API omits this field until GO. Do not infer it from any deck.
    setHeadline(String(app.state.prompt?.text || 'GO!').toUpperCase());
    $('subline').textContent = 'Show it clearly to your camera.';
  } else if (currentPhase === 'review' || currentPhase === 'judging') {
    $('eyebrow').textContent = 'The find is in';
    setHeadline('CHECKING THE FIND.');
    $('subline').textContent = 'The referee is reviewing the evidence.';
  } else if (currentPhase === 'result') {
    const winners = winnerIds();
    const names = winners.map(id => roster().find(player => player.id === id)?.alias || 'Player');
    $('eyebrow').textContent = !winners.length ? 'The clock wins this one' : winners.length > 1 ? 'Two players found it' : 'First find confirmed';
    setHeadline(!winners.length ? 'NO MATCH.' : winners.length > 1 ? 'IT’S A TIE!' : `${names[0]} WINS!`);
    $('subline').textContent = !winners.length ? 'No verified find. Fresh clue coming up.' : winners.length > 1 ? `${names.join(' + ')} share the spotlight. Great hunt, everyone!` : 'What a find! Big cheers for everyone who played.';
    $('footerLine').textContent = 'Want to build this?';
    $('footerDetail').textContent = 'Ask us at the Twilio booth';
  } else {
    $('eyebrow').textContent = 'Find it first';
    setHeadline(roster().length ? 'CLAIM YOUR SPOT.' : 'LIVE SCAVENGER HUNT.');
    $('subline').textContent = lobbyMessage();
  }
  if (app.previousPhase === 'countdown' && currentPhase === 'hunt') {
    screen.classList.remove('show-go');
    void screen.offsetWidth;
    screen.classList.add('show-go');
    setTimeout(() => screen.classList.remove('show-go'), 900);
  }
  app.previousPhase = currentPhase;
  updateClock();
}

const cameraPortrait = '<svg class="camera-portrait" viewBox="0 0 160 200" aria-hidden="true" focusable="false"><path class="viewfinder" d="M18 46V29c0-7 4-11 11-11h17M114 18h17c7 0 11 4 11 11v17M18 154v17c0 7 4 11 11 11h17M114 182h17c7 0 11-4 11-11v-17"/><circle class="person-head" cx="80" cy="78" r="28"/><path class="person-shoulders" d="M29 170v-10c0-26 22-47 49-47h4c27 0 49 21 49 47v10H29Z"/><rect class="camera-badge" x="109" y="126" width="41" height="33" rx="8"/><path class="camera-glyph" d="M118 135h17v15h-17zM135 139l8-4v15l-8-4"/></svg>';

function tileMarkup(player, slot, winner, index) {
  const open = !player;
  const label = open ? 'Open spot' : player.alias || `Player ${pad(slot)}`;
  const finished = phase() === 'result' && !open;
  const status = winner ? winnerIds().length > 1 ? 'Co-winner' : 'Winner'
    : open ? 'Scan to play'
    : finished ? winnerIds().length ? 'Nice try' : 'Played'
    : previewMode ? player.mediaConnected ? 'Live' : player.status === 'ready' ? 'Ready' : 'Connecting'
    : cameraIdleStatus();
  const accessibleLabel = open ? `Open camera spot ${pad(slot)}. Scan to play.` : `${label}${winner ? ', winner' : finished ? ', played this heat' : ', player'}`;
  const art = previewMode && !open ? `<img class="portrait-svg demo-portrait" src="/assets/arena-preview-player-${index + 1}.svg" alt="">` : `<div class="camera-placeholder">${cameraPortrait}</div>`;
  const stamp = winner ? `<div class="winner-stamp" aria-hidden="true"><span>✦</span><strong>${winnerIds().length > 1 ? 'Shared win' : 'First find'}</strong></div>` : '';
  const showCameraStatus = !previewMode && !open && !finished ? 'has-camera-status' : '';
  return `<article class="player-tile ${open ? 'is-open' : 'is-ready'} ${showCameraStatus} ${winner ? 'is-winner' : finished && winnerIds().length ? 'is-played' : ''}" data-player-id="${open ? '' : escapeHtml(player.id)}" style="--tile-delay:${index * 55}ms" aria-label="${escapeHtml(accessibleLabel)}"><div class="feed-art">${art}</div>${stamp}<div class="tile-top"><span class="tile-number">${pad(slot)}</span><span class="tile-signal" aria-hidden="true"><i></i><i></i><i></i></span></div><div class="tile-bottom"><span class="tile-name">${escapeHtml(label)}</span><span class="tile-state">${status}</span></div></article>`;
}

function syncResultEffects() {
  const resultKey = phase() === 'result' ? `${app.state.heat}:${[...winnerIds()].sort().join(',')}` : null;
  if (resultKey === app.resultEffectKey) return;
  app.resultEffectKey = resultKey;
  const confetti = $('resultConfetti');
  confetti.replaceChildren();
  screen.classList.remove('show-result', 'has-winner', 'is-tie');
  if (resultKey === null) return;
  screen.classList.toggle('has-winner', winnerIds().length > 0);
  screen.classList.toggle('is-tie', winnerIds().length > 1);
  if (winnerIds().length) {
    const fragments = document.createDocumentFragment();
    for (let index = 0; index < 42; index += 1) {
      const piece = document.createElement('i');
      piece.style.setProperty('--x', `${(index * 37 + 11) % 100}%`);
      piece.style.setProperty('--delay', `${(index * 97) % 1020}ms`);
      piece.style.setProperty('--duration', `${2600 + (index * 71) % 1300}ms`);
      piece.style.setProperty('--drift', `${(index * 61) % 270 - 135}px`);
      piece.style.setProperty('--turn', `${index % 2 ? -720 : 720}deg`);
      fragments.append(piece);
    }
    confetti.append(fragments);
  }
  void screen.offsetWidth;
  screen.classList.add('show-result');
}

function renderTiles() {
  const active = roster().filter(player => player.slot).sort((a, b) => a.slot - b.slot);
  const max = clamp(app.event.maxPlayers || 6, 2, 6);
  const min = clamp(app.event.minPlayers || 2, 2, max);
  const inLobby = phase() === 'lobby';
  const count = inLobby ? clamp(Math.max(min, active.length + 1), 2, max) : clamp(Math.max(2, active.length), 2, max);
  const slots = Array.from({ length: count }, (_, index) => active.find(player => player.slot === index + 1) || null);
  // If a reconnect produced sparse slot numbers, keep everyone visible.
  for (const player of active) if (!slots.includes(player)) {
    const empty = slots.indexOf(null);
    if (empty >= 0) slots[empty] = player;
  }
  const currentTiles = [...players.children];
  const currentWinners = winnerIds();
  const result = phase() === 'result';
  let template;
  players.dataset.slots = String(count);
  slots.forEach((player, index) => {
    const slot = player?.slot || index + 1;
    const winner = Boolean(player && currentWinners.includes(player.id));
    const key = JSON.stringify([
      app.state.heat, player?.id, player?.alias, slot, app.wallAuthorized,
      result, winner, result ? currentWinners.length : 0,
      previewMode ? player?.status : null, previewMode ? player?.mediaConnected : null,
    ]);
    const current = currentTiles[index];
    // Keep playing media mounted as other slots and game statuses change.
    if (current?.dataset.renderKey === key) return;
    template ??= document.createElement('template');
    template.innerHTML = tileMarkup(player, slot, winner, index);
    const tile = template.content.firstElementChild;
    tile.dataset.renderKey = key;
    if (current) current.replaceWith(tile);
    else players.append(tile);
  });
  for (const tile of currentTiles.slice(count)) tile.remove();
  if (result) {
    for (const [id, source] of app.resultFrames) showResultFrame(id, source);
  } else {
    for (const [id, track] of app.videoTracks) attachTrack(id, track);
    for (const [id, { image }] of app.cameraFrames) {
      if (image) attachFeed(id, image);
    }
  }
  layoutTiles();
}

function layoutTiles() {
  const count = players.children.length;
  if (!count) return;
  const style = getComputedStyle(field);
  const width = field.clientWidth;
  const height = field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  if (width <= 0 || height <= 0) return;
  const gap = clamp(Math.round(Math.min(width, height) * .021), 5, 18);
  let best = null;
  for (let rows = 1; rows <= Math.min(count, 3); rows += 1) {
    const columns = Math.ceil(count / rows);
    const tileWidth = Math.floor(Math.min((width - 3 - gap * (columns - 1)) / columns, ((height - 3 - gap * (rows - 1)) / rows) * 9 / 16));
    if (tileWidth < 1) continue;
    const tileHeight = tileWidth * 16 / 9;
    const score = tileWidth * tileHeight;
    if (!best || score > best.score) best = { rows, columns, tileWidth, tileHeight, score };
  }
  if (!best) return;
  players.style.setProperty('--tile-w', `${best.tileWidth}px`);
  players.style.setProperty('--tile-h', `${best.tileHeight}px`);
  players.style.setProperty('--tile-gap', `${gap}px`);
  players.style.width = `${best.columns * best.tileWidth + (best.columns - 1) * gap + 1}px`;
  players.dataset.layout = best.rows === 1 ? 'line' : 'stagger';
}

function lobbyMessage() {
  const ready = Number(app.state?.readyCount || 0);
  const minimum = Number(app.event?.minPlayers || 2);
  const maximum = Number(app.event?.maxPlayers || 6);
  if (app.state?.readyDeadline && ['flexible', 'deadline'].includes(app.event?.startMode))
    return `More players can join for ${timeLeft(app.state.readyDeadline)}s.`;
  if (ready < minimum)
    return `Need ${minimum - ready} more to start · Up to ${maximum} can play.`;
  if (app.event?.startMode === 'capacity') return `Waiting for ${maximum - ready} more to fill the heat.`;
  if (app.event?.startMode === 'manual') return 'The booth team starts when ready.';
  return `Up to ${maximum} can play this heat.`;
}

function updateClock() {
  if (!app.state || !app.event) return;
  const vote = activeVote();
  const currentPhase = phase();
  let value = '', label = '', progress = 0;
  if (app.state.paused) {
    value = 'II'; label = 'Paused'; progress = 50;
  } else if (vote) {
    const seconds = timeLeft(vote.closesAt);
    value = String(seconds); label = 'Vote';
    const duration = vote.type === 'creative' ? app.event.vote?.creativeWindowSeconds : app.event.vote?.windowSeconds;
    progress = clamp(seconds / Math.max(1, duration || 30) * 100, 0, 100);
  } else if (currentPhase === 'lobby') {
    value = String(app.state.readyCount || 0); label = 'Ready';
    $('subline').textContent = lobbyMessage();
    progress = clamp((app.state.readyCount || 0) / (app.event.minPlayers || 2) * 100, 0, 100);
  } else if (currentPhase === 'countdown' || currentPhase === 'locked') {
    const seconds = timeLeft(app.state.countdownEndsAt);
    value = seconds ? String(seconds) : '…'; label = seconds ? 'To go' : 'Starting'; progress = 100;
  } else if (currentPhase === 'hunt' || currentPhase === 'active') {
    const seconds = timeLeft(app.state.roundEndsAt);
    value = String(seconds); label = 'Seconds';
    progress = clamp(seconds / Math.max(1, app.state.prompt?.seconds || app.event.roundSeconds || 45) * 100, 0, 100);
  } else if (currentPhase === 'review' || currentPhase === 'judging') {
    value = '···'; label = 'Checking'; progress = 42;
  } else {
    value = winnerIds().length === 0 ? 'NO' : winnerIds().length > 1 ? 'TIE' : '1ST';
    label = winnerIds().length === 0 ? 'Match' : 'Result'; progress = 100;
  }
  $('clockValue').textContent = value;
  $('clockLabel').textContent = label;
  $('clock').style.setProperty('--clock-progress', `${progress}%`);
  if ((currentPhase === 'countdown' || currentPhase === 'locked') && value !== app.previousCountdown) {
    app.previousCountdown = value;
    const node = $('countdownNumber');
    node.textContent = value;
    node.classList.remove('bump');
    void node.offsetWidth;
    node.classList.add('bump');
  }
}

function playerIdFromIdentity(identity) {
  return typeof identity === 'string' && identity.startsWith('p:') ? identity.slice(2) : '';
}

function playerTile(id) {
  return [...players.children].find(child => child.dataset.playerId === id);
}

function hasVideoPicture(id) {
  const entry = app.videoTracks.get(id);
  return Boolean(entry?.playing || entry?.stallTimer);
}

function setTileCamera(id) {
  const tile = playerTile(id);
  if (!tile || phase() === 'result') return;
  const label = hasVideoPicture(id) ? 'Live' : app.cameraFrames.get(id)?.image ? frameStatus() : '';
  tile.classList.toggle('is-live', Boolean(label));
  tile.classList.toggle('is-snapshot', label === 'Snapshots');
  tile.querySelector('.tile-state').textContent = label || cameraIdleStatus();
}

function attachFeed(id, element) {
  if (!app.wallAuthorized || phase() === 'result' || !cameraPlayer(id)) return false;
  const art = playerTile(id)?.querySelector('.feed-art');
  if (!art) return false;
  element.classList.add('feed-video');
  const moved = element.parentElement !== art;
  if (moved) {
    // An unplayed video sits behind the placeholder or current snapshot.
    if (element.tagName === 'VIDEO') art.prepend(element);
    else art.append(element);
  }
  setTileCamera(id);
  return moved;
}

function attachTrack(id, { element }) {
  if (attachFeed(id, element)) void element.play().catch(() => {});
}

function addTrack(id, element) {
  if (app.videoTracks.get(id)?.element === element) return;
  removeTrack(id);
  const listeners = new AbortController();
  const entry = { element, playing: false, stallTimer: null, listeners };
  app.videoTracks.set(id, entry);

  const updatePlayback = event => {
    if (event.type === 'waiting') {
      if (entry.playing && entry.stallTimer === null) {
        entry.stallTimer = setTimeout(() => {
          entry.stallTimer = null;
          setTileCamera(id);
        }, liveFrameHold);
      }
    } else {
      clearTimeout(entry.stallTimer);
      entry.stallTimer = null;
    }
    entry.playing = event.type === 'playing';
    if (entry.playing) {
      removeCameraFrame(id);
      rememberPlayerFrame(id, element);
    }
    if (element.parentElement === playerTile(id)?.querySelector('.feed-art')) setTileCamera(id);
  };
  for (const event of ['playing', 'waiting', 'pause', 'ended', 'emptied']) {
    element.addEventListener(event, updatePlayback, { signal: listeners.signal });
  }
  attachTrack(id, entry);
}

function removeTrack(id) {
  const entry = app.videoTracks.get(id);
  if (!entry) return;
  const { element, stallTimer, listeners } = entry;
  if (hasVideoPicture(id)) rememberPlayerFrame(id, element, true);
  clearTimeout(stallTimer);
  listeners.abort();
  element.remove();
  app.videoTracks.delete(id);
  setTileCamera(id);
}

function disconnectWall() {
  const room = app.wallRoom;
  app.wallRoom = null;
  for (const id of app.videoTracks.keys()) removeTrack(id);
  app.evidenceSent.clear();
  room?.session?.disconnect();
}

function clearWallRetry() {
  clearTimeout(app.wallRetryTimer);
  app.wallRetryTimer = null;
  app.wallRetryCount = 0;
}

function scheduleWallRetry() {
  if (app.wallRetryTimer !== null) return;
  const delay = wallRetryDelays[Math.min(app.wallRetryCount, wallRetryDelays.length - 1)];
  app.wallRetryCount += 1;
  app.wallRetryTimer = setTimeout(() => {
    app.wallRetryTimer = null;
    ensureMedia().catch(() => {});
  }, delay);
}

function removeCameraFrame(id) {
  const frame = app.cameraFrames.get(id);
  if (!frame) return;
  app.cameraFrames.delete(id);
  clearTimeout(frame.expiry);
  frame.pending?.removeAttribute('src');
  frame.image?.remove();
  setTileCamera(id);
}

function clearCameraFrames() {
  for (const id of app.cameraFrames.keys()) removeCameraFrame(id);
}

function revokeWallAuthorization(status) {
  clearTimeout(app.wallAuthExpiry);
  app.wallAuthorized = false;
  app.wallAuthUntil = 0;
  app.csrfToken = null;
  clearWallRetry();
  disconnectWall();
  clearCameraFrames();
  clearResultFrames();
  app.lastGoodFrames.clear();
  app.mediaStatus = status;
  render();
}

function canUseWallAuthorization() {
  if (!app.wallAuthorized || Date.now() >= app.wallAuthUntil) return false;
  if (!app.authCheckFailed) return true;
  // A transient API outage can leave already authorized media playing briefly.
  return Boolean(app.wallRoom?.session || app.resultFrames.size ||
    [...app.cameraFrames.values()].some(frame => frame.image));
}

async function wallSession() {
  if (app.authBusy) return app.authBusy;
  if (Date.now() - app.lastAuthCheckAt < 5_000) return canUseWallAuthorization();
  app.authBusy = (async () => {
    try {
      const session = await fetchWallJson('/api/auth/session');
      app.csrfToken = session.csrfToken;
      app.wallAuthorized = true;
      app.authCheckFailed = false;
      app.wallAuthUntil = Date.now() + wallAuthMaxAge;
      clearTimeout(app.wallAuthExpiry);
      app.wallAuthExpiry = setTimeout(() => revokeWallAuthorization('Video reconnecting'), wallAuthMaxAge);
      return true;
    } catch (error) {
      app.authCheckFailed = true;
      const denied = error.status === 401 || error.status === 403;
      if (!denied && canUseWallAuthorization()) return true;
      revokeWallAuthorization(denied ? 'Sign in for video' : 'Video reconnecting');
      return false;
    } finally {
      app.lastAuthCheckAt = Date.now();
    }
  })().finally(() => { app.authBusy = null; });
  return app.authBusy;
}

async function ensureMedia() {
  if (!app.event || !app.state) return;
  if (!await wallSession()) return;
  render();
  requestMissingResultFrames();
  if (app.event.mediaMode === 'rehearsal') {
    app.mediaStatus = 'Local rehearsal';
    render();
    return;
  }
  if (app.event.mediaMode !== 'twilio') {
    app.mediaStatus = 'Video setup needed';
    render();
    return;
  }
  if (app.wallRoom) return app.wallRoom.pending;
  if (app.authCheckFailed || app.wallRetryTimer !== null) return;
  const attempt = { heat: app.state.heat, session: null, pending: null };
  app.wallRoom = attempt;
  const currentRoom = () => app.wallRoom === attempt && app.wallAuthorized &&
    app.state.heat === attempt.heat && app.event.mediaMode === 'twilio';
  attempt.pending = (async () => {
    const query = displayId ? `role=wall&displayId=${displayId}` : 'role=wall';
    const [data, sdk] = await Promise.all([
      fetchWallJson(`${adminBase}/media-token?${query}`),
      loadWallVideoClient(),
    ]);
    if (!currentRoom()) return;
    if (data.mode !== 'twilio' || !data.token || !data.roomName) throw new Error('The wall video room is not ready.');
    const session = await sdk.connectWall({
      token: data.token,
      roomName: data.roomName,
      onTrack: ({ identity, element }) => {
        const id = playerIdFromIdentity(identity);
        if (id && currentRoom()) addTrack(id, element);
      },
      onTrackRemoved: ({ identity, element }) => {
        const id = playerIdFromIdentity(identity);
        if (currentRoom() && app.videoTracks.get(id)?.element === element) removeTrack(id);
      },
      onDisconnected: () => {
        if (!currentRoom()) return;
        attempt.session = null;
        disconnectWall();
        app.mediaStatus = 'Video reconnecting';
        scheduleWallRetry();
        render();
      },
    });
    if (!currentRoom()) {
      session.disconnect();
      return;
    }
    attempt.session = session;
    clearWallRetry();
    app.mediaStatus = 'Twilio Video live';
    render();
  })().catch(error => {
    if (currentRoom()) {
      disconnectWall();
      const denied = error.status === 401 || error.status === 403;
      app.mediaStatus = denied ? 'Sign in for video' : 'Video reconnecting';
      if (!denied) scheduleWallRetry();
      render();
    }
    throw error;
  });
  return attempt.pending;
}

function refreshCameraFrames() {
  const mode = app.event?.mediaMode;
  if (!['rehearsal', 'twilio'].includes(mode) || !app.state || !app.wallAuthorized || phase() === 'result') return;
  const heat = app.state.heat;
  const fallback = mode === 'twilio';
  for (const player of roster()) {
    const { id } = player;
    if (!canShowCamera(player) || !player.mediaConnected || !playerTile(id) || hasVideoPicture(id)) continue;
    let frame = app.cameraFrames.get(id);
    if (!frame) {
      frame = { image: null, pending: null, expiry: null, lastRequestedAt: -Infinity };
      app.cameraFrames.set(id, frame);
    }
    if (frame.pending || (fallback && Date.now() - frame.lastRequestedAt < snapshotInterval)) continue;
    const image = new Image();
    frame.pending = image;
    frame.lastRequestedAt = Date.now();
    const finish = () => {
      if (frame.pending !== image) return false;
      clearTimeout(timeout);
      frame.pending = null;
      return true;
    };
    const timeout = setTimeout(() => {
      if (finish()) image.removeAttribute('src');
    }, 4_000);
    image.onload = () => {
      if (!finish() || app.cameraFrames.get(id) !== frame || !app.wallAuthorized ||
          app.event?.mediaMode !== mode || app.state.heat !== heat ||
          phase() === 'result' || !cameraPlayer(id)?.mediaConnected || hasVideoPicture(id)) return;
      frame.image?.remove();
      frame.image = image;
      image.classList.add(fallback ? 'camera-snapshot' : 'rehearsal-frame');
      image.alt = '';
      attachFeed(id, image);
      if (!fallback) {
        rememberPlayerFrame(id, image);
        return;
      }
      clearTimeout(frame.expiry);
      frame.expiry = setTimeout(() => {
        image.remove();
        frame.image = null;
        setTileCamera(id);
      }, snapshotDisplayAge);
    };
    image.onerror = finish;
    const query = fallback ? `live=${encodeURIComponent(heat)}&` : '';
    image.src = `${apiBase}/frame/${encodeURIComponent(id)}?${query}t=${frame.lastRequestedAt}`;
  }
}

async function sendEvidence(playerId, video) {
  if (app.evidenceBusy.has(playerId) || !video?.videoWidth || !video?.videoHeight || video.readyState < 2) return;
  app.evidenceBusy.add(playerId);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(320, video.videoWidth);
    canvas.height = Math.round(canvas.width * video.videoHeight / video.videoWidth);
    canvas.getContext('2d', { alpha: false }).drawImage(video, 0, 0, canvas.width, canvas.height);
    const imageBase64 = canvas.toDataURL('image/jpeg', 0.45).split(',')[1];
    await fetchJson(`${adminBase}/evidence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': app.csrfToken },
      body: JSON.stringify({ playerId, imageBase64 }),
    });
  } catch (error) {
    if (error.status === 401 || error.status === 403) app.csrfToken = null;
  } finally { app.evidenceBusy.delete(playerId); }
}
function sampleEvidence() {
  if (app.event?.mediaMode !== 'twilio' || !app.wallAuthorized || !app.csrfToken || phase() !== 'hunt' || app.state?.paused) return;
  if (!['rule', 'ai-assisted'].includes(app.state.prompt?.judgeMode)) return;
  // Keep aggregate wall evidence below the server's 100/minute event limit,
  // including six-player heats and admin-configured long rounds.
  const interval = Math.max(app.state.prompt.judgeMode === 'ai-assisted' ? 2800 : 1400, roster().length * 750);
  for (const [playerId, { element, playing }] of app.videoTracks) {
    if (!playing || !cameraPlayer(playerId)?.mediaConnected) continue;
    if (Date.now() - (app.evidenceSent.get(playerId) || 0) < interval) continue;
    app.evidenceSent.set(playerId, Date.now());
    sendEvidence(playerId, element);
  }
}

async function initialize() {
  if (previewMode) {
    const requestedCountValue = new URLSearchParams(location.search).get('players');
    const requestedCount = requestedCountValue === null ? NaN : Number(requestedCountValue);
    const previewCount = Number.isInteger(requestedCount) ? clamp(requestedCount, 2, 6) : 4;
    const votePreview = previewMode === 'vote';
    const demoRoster = ['Maya', 'Jordan', 'Dev', 'Kai', 'Ari', 'Sam'].slice(0, previewCount).map((alias, index) => ({
      id: `preview-${alias.toLowerCase()}`, alias, slot: index + 1,
      status: votePreview ? 'ready' : 'finished', mediaConnected: true,
    }));
    const demoWinners = {
      win: [demoRoster[0].id], lose: [demoRoster[1].id],
      tie: [demoRoster[0].id, demoRoster[Math.min(2, previewCount - 1)].id], 'no-match': [],
    };
    app.event = { name: 'Live Scavenger Hunt', minPlayers: 2, maxPlayers: previewCount, roundSeconds: 45,
      vote: { windowSeconds: 30 }, mediaMode: 'rehearsal' };
    app.state = { phase: votePreview ? 'lobby' : previewMode === 'hunt' ? 'hunt' : 'result',
      heat: 1, readyCount: previewCount, lockedCount: votePreview ? 0 : previewCount,
      roster: demoRoster, winners: demoWinners[previewMode] || [],
      vote: votePreview ? { id: 'preview-category-vote', type: 'category', status: 'open',
        closesAt: new Date(Date.now() + 30_000).toISOString() } : null, paused: false,
      prompt: previewMode === 'hunt' ? { text: 'SHOW SOMETHING RED.', seconds: 20 } : null,
      roundEndsAt: previewMode === 'hunt' ? new Date(Date.now() + 14_000).toISOString() : null };
    app.mediaStatus = 'Visual preview';
    screen.classList.add('is-preview');
    $('previewReplay').hidden = previewMode === 'hunt' || votePreview;
    render();
    return;
  }
  const stream = new EventSource(`${apiBase}/stream`);
  stream.addEventListener('state', event => { try { applyState(JSON.parse(event.data)); } catch {} });
  stream.onopen = () => { app.connected = true; };
  stream.onerror = () => { app.connected = false; };
  setInterval(async () => {
    updateClock();
    maybeRefreshCountdown();
    refreshCameraFrames();
    rememberLiveFrames();
    sampleEvidence();
    if (Date.now() - app.lastPayloadAt > 12_000 &&
        Date.now() - app.lastSnapshotAttemptAt > 5_000) void refreshSnapshot();
  }, 700);
  setInterval(() => ensureMedia().catch(() => {}), 7_000);
  if (!await refreshSnapshot() && !app.state) {
    app.mediaStatus = 'Arena reconnecting';
    $('liveMark').textContent = app.mediaStatus;
    setHeadline('STAND BY.');
    $('subline').textContent = 'Connecting to the arena…';
  }
}

if ('ResizeObserver' in window) new ResizeObserver(layoutTiles).observe(field);
else addEventListener('resize', layoutTiles);
addEventListener('pagehide', () => {
  clearWallRetry();
  disconnectWall();
  clearCameraFrames();
  clearResultFrames();
  app.lastGoodFrames.clear();
});

// Keep booth controls out of the audience-facing scene until staff interact
// with the display. A keyboard Tab reveals them before focus moves into the nav.
const displayTools = $('displayTools');
let displayToolsTimer = null;
function hideDisplayTools() {
  if (displayTools.contains(document.activeElement)) return;
  screen.classList.remove('controls-visible');
  displayTools.inert = true;
  displayTools.setAttribute('aria-hidden', 'true');
}
function scheduleDisplayToolsHide() {
  clearTimeout(displayToolsTimer);
  displayToolsTimer = setTimeout(hideDisplayTools, 5_000);
}
function showDisplayTools() {
  displayTools.inert = false;
  displayTools.setAttribute('aria-hidden', 'false');
  screen.classList.add('controls-visible');
  scheduleDisplayToolsHide();
}
addEventListener('pointermove', event => {
  if (event.pointerType !== 'touch') showDisplayTools();
}, { passive: true });
addEventListener('pointerdown', showDisplayTools, { passive: true });
addEventListener('keydown', event => {
  if (event.key === 'Escape' && screen.classList.contains('controls-visible')) {
    if (displayTools.contains(document.activeElement)) document.activeElement.blur();
    hideDisplayTools();
  } else if (event.key === 'Tab') showDisplayTools();
});
displayTools.addEventListener('focusin', showDisplayTools);
displayTools.addEventListener('focusout', scheduleDisplayToolsHide);
displayTools.addEventListener('click', event => {
  // Pointer clicks give buttons focus in some browsers. Release that focus so
  // the control strip can fade away after the next five seconds of inactivity.
  if (event.detail > 0 && displayTools.contains(document.activeElement)) document.activeElement.blur();
  scheduleDisplayToolsHide();
});
$('previewReplay').addEventListener('click', () => {
  if (!previewMode) return;
  app.resultEffectKey = null;
  app.renderSignature = '';
  render();
  const headline = $('headline');
  headline.classList.remove('flash');
  void headline.offsetWidth;
  headline.classList.add('flash');
});
initialize();
