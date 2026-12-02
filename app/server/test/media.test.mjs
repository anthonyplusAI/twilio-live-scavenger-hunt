import test from 'node:test';
import assert from 'node:assert/strict';
import { MediaService } from '../media.mjs';

const credentials = {
  TWILIO_ACCOUNT_SID: `AC${'1'.repeat(32)}`,
  TWILIO_API_KEY_SID: `SK${'2'.repeat(32)}`,
  TWILIO_API_KEY_SECRET: 'unit-test-secret',
  TWILIO_AUTH_TOKEN: 'webhook-secret',
};
const event = { id: 'event-uuid-123', maxPlayers: 6 };
const player = { id: 'player-uuid-456', heat: 3, slot: 2 };
const displayId = 'cdaa3395-a6fa-46de-8978-18e86e407fc7';
const jwtPayload = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

function fakeClient() {
  const stored = new Map();
  const creates = [];
  const participants = new Map();
  const disconnects = [];
  let fetches = 0;
  function rooms(name) {
    const participantResource = sid => ({
      async update({ status }) {
        disconnects.push({ room: name, sid, status });
        const participant = participants.get(sid);
        if (participant) participant.status = status;
        return participant;
      },
    });
    participantResource.list = async ({ identity }) => [...participants.values()]
      .filter(participant => participant.identity === identity && participant.status === 'connected');
    return {
      async fetch() {
        fetches += 1;
        const room = stored.get(name) || [...stored.values()].find(item => item.sid === name);
        if (!room) throw Object.assign(new Error('Not found'), { status: 404 });
        return room;
      },
      participants: participantResource,
    };
  }
  rooms.create = async options => {
    creates.push(options);
    const room = { sid: `RM${String(stored.size + 1).padStart(32, '0')}`, uniqueName: options.uniqueName, status: 'in-progress' };
    stored.set(options.uniqueName, room);
    return room;
  };
  return { video: { v1: { rooms } }, creates, disconnects,
    connect(identity) { participants.set(`PA${participants.size + 1}`, { sid: `PA${participants.size + 1}`, identity, status: 'connected' }); },
    get fetches() { return fetches; } };
}

test('defaults to local rehearsal; off without credentials is unconfigured', async () => {
  const rehearsal = new MediaService({ env: {} });
  assert.equal(rehearsal.mode(), 'rehearsal');
  assert.deepEqual(await rehearsal.playerToken(event, player), { mode: 'rehearsal' });
  assert.equal(rehearsal.preflight().status, 'rehearsal');
  const unconfigured = new MediaService({ env: { REHEARSAL_MODE: 'off' } });
  assert.equal(unconfigured.mode(), 'unconfigured');
  assert.deepEqual(await unconfigured.wallToken(event, 3), { mode: 'unconfigured' });
  assert.equal(unconfigured.preflight().status, 'unconfigured');
  const forced = new MediaService({ env: { ...credentials, REHEARSAL_MODE: 'on' } });
  assert.equal(forced.mode(), 'rehearsal');
});

test('missing webhook Auth Token never enters live Video mode', async () => {
  const { TWILIO_AUTH_TOKEN: _, ...videoCredentials } = credentials;
  const rehearsal = new MediaService({ publicBaseUrl: 'https://booth.example', env: videoCredentials });
  assert.equal(rehearsal.mode(), 'rehearsal');
  assert.deepEqual(await rehearsal.playerToken(event, player), { mode: 'rehearsal' });
  assert.equal(rehearsal.preflight().status, 'warning');
  assert.match(rehearsal.preflight().detail, /TWILIO_AUTH_TOKEN/);

  const off = new MediaService({ publicBaseUrl: 'https://booth.example', env: { ...videoCredentials, REHEARSAL_MODE: 'off' } });
  assert.equal(off.mode(), 'unconfigured');
  assert.deepEqual(await off.wallToken(event, 3), { mode: 'unconfigured' });
  assert.equal(off.preflight().status, 'unconfigured');
  assert.match(off.preflight().detail, /TWILIO_AUTH_TOKEN/);
});

test('creates one unrecorded Group Room and issues room scoped player and wall tokens', async () => {
  const client = fakeClient();
  const media = new MediaService({ publicBaseUrl: 'https://booth.example', env: credentials, twilioClient: client });
  assert.equal(media.preflight().status, 'ok');
  const roomName = media.roomName(event, 3);
  assert.match(roomName, /^live-scavenger-hunt-[a-f0-9]{20}-h3$/);
  assert.notEqual(roomName, media.roomName(event, 4));
  assert.notEqual(roomName, media.roomName({ id: 'other-event', maxPlayers: 6 }, 3));
  const [first, second, wall] = await Promise.all([
    media.playerToken(event, player),
    media.playerToken(event, { ...player, id: 'other-player' }),
    media.wallToken(event, 3, displayId),
  ]);
  assert.equal(client.creates.length, 1);
  assert.deepEqual(client.creates[0], {
    uniqueName: roomName,
    type: 'group',
    mediaRegion: 'gll',
    maxParticipants: 8,
    recordParticipantsOnConnect: false,
    statusCallback: 'https://booth.example/webhooks/twilio/video',
    statusCallbackMethod: 'POST',
    emptyRoomTimeout: 1,
    unusedRoomTimeout: 5,
  });
  assert.equal(first.mode, 'twilio');
  assert.equal(first.identity, `p:${player.id}`);
  assert.equal(first.roomName, roomName);
  assert.equal(jwtPayload(first.token).grants.video.room, roomName);
  assert.equal(jwtPayload(first.token).grants.identity, `p:${player.id}`);
  assert.equal(jwtPayload(second.token).grants.identity, 'p:other-player');
  assert.equal(jwtPayload(wall.token).grants.video.room, roomName);
  assert.equal(jwtPayload(wall.token).grants.identity, `wall:${displayId}`);
});

test('room capacity keeps space for six players and two arena displays after a live limit increase', async () => {
  const client = fakeClient();
  const media = new MediaService({ publicBaseUrl: 'https://booth.example', env: credentials, twilioClient: client });
  const smallHeat = { ...event, maxPlayers: 2 };
  await media.playerToken(smallHeat, player);
  assert.equal(client.creates[0].maxParticipants, 8);
  assert.equal(client.creates.length, 1);
});

test('arena displays share a heat room with distinct identities that stay stable on retry', async () => {
  const media = new MediaService({ publicBaseUrl: 'https://booth.example', env: credentials, twilioClient: fakeClient() });
  const main = await media.wallToken(event, 3, displayId);
  const staff = await media.wallToken(event, 3, '641dcc1d-ba93-4584-8b5a-4eb2b6e50341');
  const retry = await media.wallToken(event, 3, displayId);
  assert.equal(main.roomName, staff.roomName);
  assert.notEqual(main.identity, staff.identity);
  assert.equal(main.identity, retry.identity);
  assert.equal(jwtPayload(staff.token).grants.identity, staff.identity);
  const legacy = await media.wallToken(event, 3);
  assert.notEqual(legacy.identity, (await media.wallToken(event, 3)).identity);
});

test('queued players cannot obtain Twilio tokens and public HTTPS is required', async () => {
  const client = fakeClient();
  const media = new MediaService({ publicBaseUrl: 'http://localhost:3000', env: credentials, twilioClient: client });
  assert.equal(media.preflight().status, 'warning');
  await assert.rejects(media.playerToken(event, { ...player, slot: null }), /Wait for a slot/);
  await assert.rejects(media.playerToken(event, player), /public HTTPS/);
  assert.equal(client.creates.length, 0);
});

test('disconnecting a removed player ends their Twilio room participation and clears the cached frame', async () => {
  const client = fakeClient();
  const media = new MediaService({ publicBaseUrl: 'https://booth.example', env: credentials, twilioClient: client });
  await media.playerToken(event, player);
  client.connect(`p:${player.id}`);
  media.storeFrame(event.id, player.id, Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]));
  const result = await media.disconnectPlayer(event, player);
  assert.equal(result.disconnected, 1);
  assert.deepEqual(client.disconnects, [{ room: `RM${String(1).padStart(32, '0')}`, sid: 'PA1', status: 'disconnected' }]);
  assert.equal(media.getFrame(event.id, player.id), null);
});

test('stores only bounded JPEG frames in memory and expires them', () => {
  let currentTime = 1_700_000_000_000;
  const media = new MediaService({ env: {}, now: () => currentTime });
  const image = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const receipt = media.storeFrame('event-a', 'player-a', image);
  assert.equal(receipt.bytes, 6);
  assert.equal(receipt.receivedAt, new Date(currentTime).toISOString());
  image[2] = 0x99;
  assert.equal(media.getFrame('event-a', 'player-a')[2], 0x01);
  assert.equal(media.getFrame('event-b', 'player-a'), null);
  assert.throws(() => media.storeFrame('event-a', 'player-a', Buffer.from('not a jpeg')), /JPEG/);
  assert.throws(() => media.storeFrame('event-a', 'player-a', Buffer.alloc(150_001, 0xff)), /150 KB/);
  currentTime += 15_001;
  assert.equal(media.pruneFrames(), 1);
  assert.equal(media.getFrame('event-a', 'player-a'), null);
});

test('live frames remain scoped to the newest heat while unscoped evidence stays available', () => {
  let now = 1_700_000_000_000;
  const media = new MediaService({ env: {}, now: () => now });
  const prior = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
  const fresh = Buffer.from([0xff, 0xd8, 0x02, 0xff, 0xd9]);
  const evidence = Buffer.from([0xff, 0xd8, 0x03, 0xff, 0xd9]);

  media.storeFrame(event.id, player.id, fresh, { heat: 4 });
  media.storeFrame(event.id, player.id, prior, { heat: 3 });
  media.storeFrame(event.id, player.id, evidence);

  assert.equal(media.getFrame(event.id, player.id, { liveHeat: 3 }), null);
  assert.deepEqual(media.getFrame(event.id, player.id, { liveHeat: 4 }), fresh);
  assert.deepEqual(media.getFrame(event.id, player.id), evidence);

  now += 4_001;
  assert.equal(media.getFrame(event.id, player.id, { liveHeat: 4 }), null);
  assert.deepEqual(media.getFrame(event.id, player.id), evidence);
});
