const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { Principal } = require('@dfinity/principal');

// Exercise the actual service code without a phone, network calls or account mutations.
function loadService(name, mocks = {}, globals = {}) {
  const file = path.join(__dirname, '../src/services', `${name}.ts`);
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Error, setTimeout, clearTimeout,
    URLSearchParams, AbortController, fetch: () => { throw new Error('Unexpected network request'); },
    require(specifier) {
      if (Object.hasOwn(mocks, specifier)) return mocks[specifier];
      if (specifier === './integration-utils') return loadService('integration-utils', {}, globals);
      if (specifier === '../utils/batch' || specifier === '../utils/formatStats') return loadService(specifier, {}, globals);
      if (specifier === '@dfinity/principal') return { Principal };
      throw new Error(`Unexpected dependency: ${specifier}`);
    },
    ...globals,
  }, { filename: file });
  return module.exports;
}

const rider = Principal.fromUint8Array(Uint8Array.from([1]));
const other = Principal.fromUint8Array(Uint8Array.from([2]));
const identity = { getPrincipal: () => rider };
const principal = rider.toText();
const plain = (value) => JSON.parse(JSON.stringify(value));

const rideStart = 1_794_844_800_000;
const sharedRide = {
  sessionId: 'live-ride', startMs: rideStart, endMs: rideStart + 45_000,
  distanceM: 200.3, durationSeconds: 45, maxKmh: 18.8, avgKmh: 16.2,
  route: [0, 1000, 45_000].map((offset) => ({ latitude: 1, longitude: 2, timestampMs: rideStart + offset })),
};
const startedAt = BigInt(rideStart) * 1_000_000n;
const endedAt = BigInt(sharedRide.endMs) * 1_000_000n;

test('a completed shared ride without a live session uses the backend ride ID and nanosecond timestamps', async () => {
  const service = loadService('sharedRide', { '../utils/actors': {
    getBikeraUserActor: (_options, signed) => {
      assert.equal(signed, identity);
      return { submitCompletedRide: async (payload) => {
        assert.equal(payload.startPoint.timestamp, startedAt);
        assert.equal(payload.endPoint.timestamp, endedAt);
        assert.equal(payload.distance, 200n);
        assert.equal(payload.duration, 45_000n);
        assert.equal(payload.maxSpeed, 19n);
        return { ok: 'completed-ride' };
      } };
    },
  } });
  const saved = await service.saveSharedRide({ ...sharedRide, sessionId: null }, identity);
  assert.equal(saved.id, 'completed-ride');
  assert.equal(saved.distance, 200n);
});

test('a lost finish response reuses the original session and appends only unsaved points', async () => {
  let finished = false;
  let updates = 0;
  const actor = {
    getActivitySession: async () => [{
      id: 'live-ride', isActive: !finished, startTime: startedAt,
      endTime: finished ? [endedAt] : [], distance: finished ? 200n : 10n,
      route: [{ timestamp: startedAt }],
    }],
    updateActivitySessionWithPoints: async (id, distance, _max, _avg, points, owner) => {
      updates++;
      assert.equal(id, 'live-ride');
      assert.equal(distance, 200n);
      assert.equal(points.length, 2);
      assert.equal(points[0].timestamp, startedAt + 1_000_000_000n);
      assert.equal(owner.toText(), principal);
      return { ok: 'updated' };
    },
    endActivitySession: async () => { finished = true; throw Error('connection lost'); },
    submitCompletedRide: async () => { assert.fail('The live ride must not be copied'); },
  };
  const { saveSharedRide } = loadService('sharedRide', { '../utils/actors': { getBikeraUserActor: () => actor } });
  assert.equal((await saveSharedRide(sharedRide, identity)).id, 'live-ride');
  assert.equal((await saveSharedRide(sharedRide, identity)).id, 'live-ride');
  assert.equal(updates, 1);
});

test('a rejected live distance update leaves the ride available for retry', async () => {
  const { saveSharedRide } = loadService('sharedRide', { '../utils/actors': { getBikeraUserActor: () => ({
    getActivitySession: async () => [{ isActive: true, endTime: [], distance: 0n, route: [] }],
    updateActivitySessionWithPoints: async () => ({ err: 'Temporarily unavailable' }),
    endActivitySession: async () => { assert.fail('Do not close a ride with an unsaved distance'); },
  }) } });
  await assert.rejects(saveSharedRide(sharedRide, identity), /Temporarily unavailable/);
});

test('race sync checks every active page, verifies membership and uses the saved ride ID', async () => {
  const searched = [];
  const checked = [];
  const sent = [];
  const race = (id, startTime = startedAt, endTime = endedAt) => ({ id, startTime, endTime });
  const expired = Array.from({ length: 50 }, (_, index) => race(`past-${index}`, 0n, startedAt - 1n));
  const { submitSessionToJoinedPools } = loadService('poolRideSubmit', { '../utils/actors': {
    getBikeraPoolsActor: ({ agentOptions }) => {
      assert.equal(agentOptions.identity, identity);
      return {
        getActivePools: async (limit, offset) => {
          assert.equal(limit, 50n);
          searched.push(offset);
          if (offset < 100n) return expired;
          return [race('member', endedAt, endedAt + 10n), race('nonmember'), race('duplicate'), race('failed'), race('future', endedAt + 1n)];
        },
        isParticipant: async (id, owner) => { assert.equal(owner.toText(), principal); checked.push(id); return id !== 'nonmember'; },
        submitRide: async ({ poolId, sessionId }) => {
          assert.equal(sessionId, 'completed-ride');
          sent.push(poolId);
          if (poolId === 'duplicate') return { err: 'Session already submitted to this pool' };
          if (poolId === 'failed') return { err: 'Rate limit exceeded' };
          return { ok: {} };
        },
      };
    },
  } });
  const result = await submitSessionToJoinedPools({ id: 'completed-ride', startTime: startedAt, endTime: endedAt, distance: 200n }, identity);
  assert.deepEqual(searched, [0n, 50n, 100n]);
  assert.deepEqual(checked, ['member', 'nonmember', 'duplicate', 'failed']);
  assert.deepEqual(sent, ['member', 'duplicate', 'failed']);
  assert.equal(result.submitted, 1);
  assert.equal(result.failed, true);
});

test('history counts only distance XP for a ride and reads period reward and XP totals', async () => {
  const { fetchRideMatchRows, fetchPeriodEarnings } = loadService('rideMatch', { '../utils/actors': {
    getBikeraXpActor: () => ({ getXPInRange: async (owner, from, to) => {
      assert.equal(owner.toText(), principal);
      assert.ok(from < to);
      return { total: 22n, transactions: [
        { reason: { Distance: 200n }, amount: 2n, timestamp: startedAt },
        { reason: { Mining: 5n }, amount: 20n, timestamp: startedAt },
      ] };
    } }),
    getBikeraRewardsActor: () => ({ getRewardsInRange: async () => ({
      total: 50_000n, rewards: [{ amount: 50_000n, timestamp: startedAt }],
    }) }),
  } });
  const match = await fetchRideMatchRows(rider, rideStart, sharedRide.endMs);
  assert.equal(match.xp.length, 1);
  assert.equal(match.xp[0].distance, 200);
  assert.equal(match.rewards[0].amount, 0.0005);
  const period = await fetchPeriodEarnings(rider, rideStart, sharedRide.endMs);
  assert.equal(period.xp, 22);
  assert.equal(period.imera, 0.0005);
});

test('iMERA formatting preserves small rewards and large whole-token balances', () => {
  const { formatImeraFromE8s } = loadService('../utils/formatStats');
  assert.equal(formatImeraFromE8s('50000', { maxFractionDigits: 4 }), '0.0005');
  assert.equal(formatImeraFromE8s('1000000000000000'), '10,000,000.00');
});

test('country updates preserve the signed rider’s bio and handle backend rejection', async () => {
  let bio = 'Bike commuter';
  let stored = null;
  let rejected = false;
  const { saveUserCountry, clearUserCountry } = loadService('userCountry', {
    '@react-native-async-storage/async-storage': { default: {
      setItem: async (_key, value) => { stored = value; },
      removeItem: async () => { stored = null; },
    } },
    './dataCache': { dataCache: { invalidate: async () => {} } },
    '../utils/actors': { getBikeraUserActor: (_options, signed) => {
      assert.equal(signed, identity);
      return {
        getUserProfile: async () => [{ bio: [bio] }],
        updateProfile: async (_name, _email, _display, nextBio, _avatar, _links, owner) => {
          assert.equal(owner.toText(), principal);
          assert.equal(nextBio.length, 1);
          if (rejected) return { err: 'Profile update refused' };
          bio = nextBio[0];
          return { ok: null };
        },
      };
    } },
  });
  const account = { identity, principalText: principal };
  await saveUserCountry('pk', account);
  assert.equal(bio, '[PK] Bike commuter');
  assert.equal(stored, 'PK');
  rejected = true;
  await assert.rejects(clearUserCountry(account), /Profile update refused/);
  assert.equal(stored, 'PK');
  rejected = false;
  bio = '[PK]';
  await clearUserCountry(account);
  assert.equal(bio, '');
  assert.equal(stored, null);
});

test('private owner queries reject missing, anonymous and changed identities', async () => {
  let actorCalls = 0;
  const evidence = loadService('rideEvidence', { '../utils/actors': {
    getBikeraUserActor: () => { actorCalls++; throw new Error('must not query'); },
  } });
  for (const invalid of [null, {}, { getPrincipal: () => Principal.anonymous() }, { getPrincipal: () => other }]) {
    await assert.rejects(evidence.getRideEvidenceOverview(invalid, principal), /Sign in|session has changed/);
  }
  assert.equal(actorCalls, 0);
});

test('evidence queries use the same signed owner and a 30-day range', async () => {
  const calls = [];
  const totals = { completedMeters: 2000n, attestedMeters: 1000n, rejectedMeters: 0n };
  const evidence = loadService('rideEvidence', { '../utils/actors': {
    getBikeraUserActor: (_options, signed) => {
      assert.equal(signed, identity);
      return {
        getActivitySessions: async (owner, limit) => { calls.push(owner.toText()); assert.equal(limit[0], 10n); return [{ id: 'done', endTime: [1n] }, { id: 'active', endTime: [] }]; },
        getDistanceInRange: async (owner, start, end) => { calls.push(owner.toText()); assert.equal(end - start, 30n * 86_400_000_000_000n); return totals; },
      };
    },
  } });
  const result = await evidence.getRideEvidenceOverview(identity, principal);
  assert.deepEqual(calls, [principal, principal]);
  assert.equal(result.rides.length, 1);
  assert.equal(result.rides[0].id, 'done');
  assert.equal(result.totals, totals);
});

test('ride provenance and both historical timestamp units export correctly', () => {
  const evidence = loadService('rideEvidence', { '../utils/actors': {} });
  assert.equal(evidence.rideEvidence().level, 'phone');
  assert.equal(evidence.rideEvidence({ deviceRecorded: true, attestations: [{ ShadowWorker: null }] }).level, 'confirmed');
  assert.equal(evidence.rideEvidence({ deviceRecorded: false, attestations: [{ Strava: null }] }).label, 'Strava');
  const points = evidence.sessionRoutePoints({ route: [
    { latitude: 1, longitude: 2, timestamp: 1793800000000n },
    { latitude: 3, longitude: 4, timestamp: 1793800000000000000n },
  ] });
  assert.equal(points[0].timestampMs, points[1].timestampMs);
});

test('account erasure preserves identity and deletes partner data after the profile', async () => {
  const calls = [];
  const service = loadService('accountData', { './rideFiles': { eraseLocalRides: async (owner) => { assert.equal(owner, principal); calls.push('local'); } }, '../utils/actors': {
    getBikeraUserActor: (_options, signed) => { assert.equal(signed, identity); return { eraseUserDataGDPR: async (owner) => { assert.equal(owner.toText(), principal); calls.push('profile'); return { ok: null }; } }; },
    getBikeraMobilityActor: (_options, signed) => { assert.equal(signed, identity); return { eraseRiderData: async () => { calls.push('partner'); return { ok: null }; } }; },
  } });
  assert.equal((await service.eraseRiderAccount(identity, principal)).partnerError, null);
  assert.deepEqual(calls, ['profile', 'partner', 'local']);
});

test('profile deletion failure stops; partner failure reports partial deletion', async () => {
  let partnerCalls = 0;
  let localCalls = 0;
  const actors = {
    getBikeraUserActor: () => ({ eraseUserDataGDPR: async () => ({ err: 'Profile unavailable' }) }),
    getBikeraMobilityActor: () => ({ eraseRiderData: async () => { partnerCalls++; return { err: 'Partner unavailable' }; } }),
  };
  const service = loadService('accountData', { '../utils/actors': actors, './rideFiles': { eraseLocalRides: async () => { localCalls++; } } });
  await assert.rejects(service.eraseRiderAccount(identity, principal), /Profile unavailable/);
  assert.equal(partnerCalls, 0);
  assert.equal(localCalls, 0);
  actors.getBikeraUserActor = () => ({ eraseUserDataGDPR: async () => ({ ok: null }) });
  assert.equal((await service.eraseRiderAccount(identity, principal)).partnerError, 'Partner unavailable');
  assert.equal(partnerCalls, 1);
  assert.equal(localCalls, 1);
});

test('local route erasure removes only the requested owner, preserving other accounts', async () => {
  const index = [{ id: 'mine', ownerPrincipal: principal }, { id: 'theirs', ownerPrincipal: other.toText() }, { id: 'guest' }];
  const files = new Map([['index.json', JSON.stringify(index)], ['mine.json', '{}'], ['theirs.json', '{}'], ['guest.json', '{}']]);
  class File {
    constructor(_directory, name) { this.name = name; }
    get exists() { return files.has(this.name); }
    textSync() { return files.get(this.name); }
    write(value) { files.set(this.name, value); }
    delete() { files.delete(this.name); }
  }
  const invalidated = [];
  const rides = loadService('rideFiles', {
    'expo-file-system': { File, Directory: class {}, Paths: { document: 'test' } }, 'expo-sharing': {},
    './dataCache': { dataCache: { invalidate: async (...args) => invalidated.push(args) } },
  });
  await rides.eraseLocalRides(principal);
  assert.equal(files.has('mine.json'), false);
  assert.equal(files.has('theirs.json'), true);
  assert.equal(files.has('guest.json'), true);
  assert.equal(JSON.parse(files.get('index.json')).length, 2);
  assert.deepEqual(invalidated, [['history', principal]]);
});

test('local route cleanup failures are reported after successful canister erasure', async () => {
  const service = loadService('accountData', {
    '../utils/actors': {
      getBikeraUserActor: () => ({ eraseUserDataGDPR: async () => ({ ok: null }) }),
      getBikeraMobilityActor: () => ({ eraseRiderData: async () => ({ ok: null }) }),
    },
    './rideFiles': { eraseLocalRides: async () => { throw new Error('Storage unavailable'); } },
  });
  const result = await service.eraseRiderAccount(identity, principal);
  assert.equal(result.partnerError, null);
  assert.equal(result.localError, 'Storage unavailable');
});

function mobility(mocks = {}, globals = {}) {
  return loadService('mobility', {
    '../utils/actors': {}, 'react-native': { Platform: { OS: 'ios' } },
    '../config': { MOBILITY_CONNECTOR_URL: 'https://connector.example' }, ...mocks,
  }, globals);
}

test('hand-off sends real system and vehicle fields with a signed identity', async () => {
  const service = mobility({ '../utils/actors': { getBikeraMobilityActor: (_options, signed) => {
    assert.equal(signed, identity);
    return { recordHandoff: async (request) => {
      assert.deepEqual(plain(request), { operatorId: 'donkey_republic', systemId: 'copenhagen', vehicleId: ['bike-1'], vehicleTypeId: ['electric'], stationId: [], latitude: [55.6], longitude: [12.5] });
      return { ok: { id: 'handoff-1' } };
    } };
  } } });
  assert.equal((await service.recordHandoff(identity, { operatorId: 'donkey_republic', systemId: 'copenhagen', vehicleId: 'bike-1', vehicleTypeId: 'electric', lat: 55.6, lon: 12.5 })).id, 'handoff-1');
});

test('slow hand-off rejects at its 3-second deadline instead of blocking the operator', async () => {
  let deadline;
  const service = mobility({ '../utils/actors': { getBikeraMobilityActor: () => ({ recordHandoff: () => new Promise(() => {}) }) } }, {
    setTimeout: (callback, ms) => { deadline = ms; return setTimeout(callback, 1); },
  });
  await assert.rejects(service.recordHandoff(identity, { operatorId: 'x', systemId: 'city' }), /still ride/);
  assert.equal(deadline, 3000);
});

test('availability rejects HTTP errors and invalid coordinates; keeps bicycles only', async () => {
  let requests = 0;
  const service = mobility({}, { fetch: async (url) => {
    requests++;
    assert.match(url, /radius=1500&limit=60&system=operator%3Acity/);
    return { ok: true, json: async () => ({ vehicles: [{ id: 'bike', vehicleType: { formFactor: 'bicycle' } }, { id: 'scooter', vehicleType: { formFactor: 'scooter' } }], stations: [] }) };
  } });
  await assert.rejects(service.getNearbyBikes(91, 0), /Choose a city/);
  assert.equal(requests, 0);
  const result = await service.getNearbyBikes(55, 12, 'operator:city');
  assert.equal(result.vehicles.length, 1);
  assert.equal(result.vehicles[0].id, 'bike');
  const failed = mobility({}, { fetch: async () => ({ ok: false, status: 503 }) });
  await assert.rejects(failed.getMobilitySystems(), /503/);
});

test('platform rental links and rider-visible fare estimates use the correct units', () => {
  const uris = { ios: 'operator://ios', android: 'operator://android', web: 'https://operator.example' };
  for (const os of ['ios', 'android', 'web']) {
    const service = mobility({ 'react-native': { Platform: { OS: os } } });
    assert.equal(service.rentalLink(uris), uris[os]);
    assert.match(service.formatFare(1250n, 'USD'), /12\.50/);
  }
});

test('camera permission is enabled and iOS app entitlements are not duplicated', () => {
  const config = require('../app.json').expo;
  assert.ok(config.android.permissions.includes('android.permission.CAMERA'));
  assert.ok(!config.android.blockedPermissions.includes('android.permission.CAMERA'));
  assert.equal(new Set(config.ios.infoPlist.UIBackgroundModes).size, config.ios.infoPlist.UIBackgroundModes.length);
  assert.equal(new Set(config.ios.associatedDomains).size, config.ios.associatedDomains.length);
  const builds = require('../eas.json').build;
  assert.equal(builds.production.ios.autoIncrement, true);
  assert.equal(builds.production.android.autoIncrement, true);
  assert.equal(builds['production-apk'].android.autoIncrement, true);
});

const ns = value => BigInt(value) * 1_000_000n;
function accountSession(id, start = rideStart, overrides = {}) {
  return {
    id, userId: rider, startTime: ns(start), endTime: [ns(start + 360_000)], isActive: false,
    duration: 360_000n, distance: 1200n, avgSpeed: 2n, maxSpeed: 22n, route: [],
    provenance: { deviceRecorded: true, attestations: [] }, ...overrides,
  };
}
const historyService = actors => loadService('ride-history', { '../utils/actors': actors || {} });

test('history reads signed completed account sessions even when no validator routes exist, including later pages', async () => {
  const offsets = [];
  const records = Array.from({ length: 21 }, (_, i) => accountSession(`ride-${i}`, rideStart + i * 3_600_000));
  records.push(accountSession('active', rideStart, { isActive: true, endTime: [] }));
  // Older timestamps were milliseconds. Duration fields have also used several units.
  records[0].startTime = BigInt(rideStart);
  records[0].endTime = [BigInt(rideStart + 360_000)];
  const service = historyService({ getBikeraUserActor: (_options, signed) => {
    assert.equal(signed, identity);
    return { getActivitySessions: async (owner, [limit], [offset]) => {
      assert.equal(owner.toText(), principal);
      assert.equal(limit, 20n);
      offsets.push(offset);
      return records.slice(Number(offset), Number(offset + limit));
    } };
  } });
  const source = await service.fetchSessionHistory(principal, identity);
  assert.equal(source.owner, principal);
  assert.deepEqual(offsets, [0n, 20n]);
  const rides = service.buildRideHistory(source.rides, [], [], []);
  assert.equal(rides.length, 21);
  assert.equal(rides[0].id, 'ride-20');
  assert.equal(rides.at(-1).duration, 360);
  assert.equal(rides.at(-1).avgSpeed, 12);
  assert.equal(rides.at(-1).distance, 1.2);
  assert.equal(rides.at(-1).status, 'account');
  assert.ok(rides.every(ride => ride.xpEarned === 0));
  assert.doesNotThrow(() => JSON.stringify(source));
  await assert.rejects(service.fetchSessionHistory(principal, null), /Sign in/);
  await assert.rejects(service.fetchSessionHistory(other.toText(), identity), /session has changed/);
});

test('legacy history queries are signed, paginate, and retain unverified rides', async () => {
  const route = { routeId: 'legacy', createdAt: endedAt, duration: 45n, totalDistance: 200n, avgSpeed: 16n, maxSpeed: 19n, isValid: false };
  const calls = [];
  const service = historyService({ getBikeraValidatorActor: options => {
    assert.equal(options.agentOptions.identity, identity);
    return { getUserRoutePage: async (owner, [since], activity, offset, limit) => {
      assert.equal(owner.toText(), principal);
      assert.equal(since, startedAt);
      assert.equal(activity.length, 0);
      assert.equal(limit, 50n);
      calls.push(offset);
      return { total: 2n, rows: offset === 0n ? [route] : [{ ...route, routeId: 'valid', isValid: true }] };
    } };
  } });
  const source = await service.fetchRouteHistory(principal, identity, rideStart);
  assert.deepEqual(calls, [0n, 1n]);
  assert.deepEqual(plain(source.rides.map(ride => ride.status)), ['unverified', 'validated']);
  assert.equal(source.rides[0].duration, 45);
});

test('saved summaries are owner queries; only a missing optional method may fall back to older history APIs', async () => {
  let failure;
  const service = historyService({ getBikeraUserActor: (_options, signed) => {
    assert.equal(signed, identity);
    return { getSavedRideSummaries: async () => {
      if (failure) throw Error(failure);
      return [{ id: 'browser-ride', startTime: startedAt, endTime: endedAt, distance: 200n }];
    } };
  } });
  const [summary] = (await service.fetchSavedSummaryHistory(principal, identity)).rides;
  assert.equal(summary.id, 'browser-ride');
  assert.equal(summary.status, 'summary');
  assert.equal(summary.xpEarned, 0);
  failure = "Canister has no query method 'getSavedRideSummaries'";
  assert.equal((await service.fetchSavedSummaryHistory(principal, identity)).rides.length, 0);
  failure = 'Network connection lost';
  await assert.rejects(service.fetchSavedSummaryHistory(principal, identity), /Network connection lost/);
});

test('history merges account, local, legacy and saved summaries without duplicating a shared ride or inventing rewards', async () => {
  const service = historyService({ getBikeraUserActor: () => ({ getActivitySessions: async () => [accountSession('shared')] }) });
  const { rides: sessions } = await service.fetchSessionHistory(principal, identity);
  const baseFile = { title: 'Recorded ride', source: 'bikera', ownerPrincipal: principal, pointCount: 2,
    startedAtMs: rideStart, endedAtMs: rideStart + 360_000, distanceM: 1200 };
  const routes = [{ ...sessions[0], id: 'legacy', key: 'validated:legacy', status: 'validated' }];
  const summaries = [{ ...sessions[0], id: 'browser', key: 'summary:browser', status: 'summary', routeType: 'bike' }];
  const local = [
    { ...baseFile, id: 'local-shared', shareWithAccount: true, accountSessionId: 'shared' },
    { ...baseFile, id: 'private', shareWithAccount: false },
    { ...baseFile, id: 'browser', shareWithAccount: false },
  ];
  const rides = service.buildRideHistory(sessions, routes, summaries, local, {
    xp: [{ time: rideStart, amount: 3, distance: 1200, sessionId: 'shared' }],
    rewards: [{ time: rideStart + 360_000, amount: 0.001 }],
  });
  assert.equal(rides.length, 3);
  assert.equal(rides.reduce((sum, ride) => sum + ride.distance, 0).toFixed(1), '3.6');
  const shared = rides.find(ride => ride.id === 'shared');
  assert.equal(shared.status, 'validated');
  assert.equal(shared.routeType, 'bike');
  assert.equal(shared.xpEarned, 3);
  assert.equal(shared.imeraEarned, 0.001);
  assert.ok(rides.filter(ride => ride !== shared).every(ride => ride.xpEarned === 0 && ride.imeraEarned === 0));
  assert.equal(service.filterRideHistory(rides, rideStart, 'bike').length, 3);
  assert.equal(service.filterRideHistory(rides, rideStart + 1, 'all').length, 0);
  assert.ok(!sessions[0].xpEarned, 'Combining rows must not mutate the cached source');
});

test('ambiguous matches stay separate; an exact file receipt takes priority over time matching', async () => {
  const service = historyService({ getBikeraUserActor: () => ({ getActivitySessions: async () => [accountSession('shared')] }) });
  const { rides: sessions } = await service.fetchSessionHistory(principal, identity);
  const file = { title: 'Ride', source: 'bikera', pointCount: 2, startedAtMs: rideStart,
    endedAtMs: rideStart + 360_000, distanceM: 1200, shareWithAccount: true };
  const exact = { ...file, id: 'receipt', accountSessionId: 'shared' };
  const legacy = { ...file, id: 'legacy' };
  const rides = service.buildRideHistory(sessions, [], [], [legacy, exact]);
  assert.deepEqual(plain(rides.map(ride => ride.id).sort()), ['legacy', 'shared']);
  assert.equal(service.buildRideHistory(sessions, [], [], [legacy, { ...legacy, id: 'ambiguous' }]).length, 3);
});

test('private local saves refresh history and an account receipt updates the same file only for its owner', async () => {
  const stored = new Map();
  const invalidated = [];
  class File {
    constructor(_directory, name) { this.name = name; }
    get exists() { return stored.has(this.name); }
    textSync() { return stored.get(this.name); }
    async text() { return this.textSync(); }
    write(value) { stored.set(this.name, value); }
  }
  const service = loadService('rideFiles', {
    'expo-file-system': { File, Directory: class { exists = true; }, Paths: { document: 'test' } },
    'expo-sharing': {}, './dataCache': { dataCache: { invalidate: async (...args) => invalidated.push(args) } },
  });
  const ride = { id: 'local', title: 'Ride', source: 'bikera', shareWithAccount: false,
    startedAtMs: rideStart, endedAtMs: rideStart + 45_000, distanceM: 200, points: sharedRide.route };
  await service.saveLocalRide(ride, principal);
  await assert.rejects(service.linkLocalRideToSession('local', other.toText(), 'shared'), /another account/);
  await service.linkLocalRideToSession('local', principal, 'shared');
  const mine = await service.listLocalRides(principal);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].accountSessionId, 'shared');
  assert.equal(mine[0].shareWithAccount, true);
  assert.equal((await service.listLocalRides(other.toText())).length, 0);
  assert.equal((await service.loadLocalRide('local')).points.length, 3);
  assert.deepEqual(invalidated, [['history', principal], ['history', principal]]);
});

test('a ride saved while History is unfocused bypasses the focus throttle; failed refresh keeps previous rows', async () => {
  // Minimal hook host: execute the actual hook with retained state/refs across
  // focus changes, rather than asserting its source code contains a fix.
  const slots = [];
  const effects = [];
  let cursor = 0;
  let focused = true;
  let focusEffect;
  let cacheListener;
  let cached = { v: [] };
  let calls = 0;
  let offline = false;
  let nextResponse;
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    startTransition: fn => fn(),
    useState(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { value: initial };
      return [slots[index].value, value => { slots[index].value = typeof value === 'function' ? value(slots[index].value) : value; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { current: initial };
      return slots[index];
    },
    useCallback(fn, deps) {
      const index = cursor++;
      if (!slots[index] || !sameDeps(slots[index].deps, deps)) slots[index] = { value: fn, deps };
      return slots[index].value;
    },
    useEffect(fn, deps) {
      const index = cursor++;
      if (!slots[index] || !sameDeps(slots[index].deps, deps)) {
        const previous = slots[index];
        slots[index] = { deps };
        effects.push(() => { previous?.cleanup?.(); slots[index].cleanup = fn(); });
      }
    },
  };
  const cache = {
    peekSync: () => ({ data: cached, isStale: false }),
    get: async () => ({ data: cached, isStale: false }),
    set: async (_type, value) => { cached = value; },
    subscribe: listener => { cacheListener = listener; return () => {}; },
  };
  const { useCachedData } = loadService('../hooks/useCachedData', {
    react,
    '@react-navigation/native': { useIsFocused: () => focused, useFocusEffect: callback => { focusEffect = callback; } },
    '../services/dataCache': { dataCache: cache },
    '../services/requestDeduplicator': { requestDeduplicator: { execute: (_key, fn) => fn(), cancel() {} } },
    '../services/appStateManager': { appStateManager: { on() {}, off() {} } },
    '../services/startupGate': { startupGate: { isUnlocked: () => true } },
    '../utils/yieldToMain': { yieldToMain: async () => {} },
  }, { __DEV__: false });
  const fetcher = async () => {
    calls++;
    if (offline) throw Error('Offline');
    if (nextResponse) {
      const response = nextResponse;
      nextResponse = null;
      return response;
    }
    return ['completed-ride'];
  };
  const render = () => {
    cursor = 0;
    const result = useCachedData({ type: 'history', identifier: `${principal}:sessions-v2`, fetcher, refetchOnFocus: true });
    while (effects.length) effects.shift()();
    return result;
  };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  render();
  focusEffect();
  await flush();
  assert.equal(calls, 0, 'Initially the fresh cached empty list is allowed');

  focused = false;
  render();
  cached = null;
  cacheListener({ kind: 'invalidateMany', keys: [{ type: 'history', identifier: principal }] });
  focused = true;
  render();
  focusEffect();
  await flush();
  assert.equal(calls, 1, 'Finishing a ride must invalidate the hook even when unfocused');
  let result = render();
  assert.deepEqual(plain(result.data), ['completed-ride']);

  offline = true;
  await result.refetch();
  result = render();
  assert.deepEqual(plain(result.data), ['completed-ride']);
  assert.match(result.error.message, /Offline/);
  offline = false;
  await result.refetch();
  result = render();
  assert.equal(result.error, null);
  assert.deepEqual(plain(result.data), ['completed-ride']);

  // A slow query sent before Stop must not restore its empty list after the
  // ride invalidates History, even if that response arrives while unfocused.
  let release;
  nextResponse = new Promise(resolve => { release = resolve; });
  const outdatedRefresh = result.refetch();
  await flush();
  focused = false;
  render();
  cached = null;
  cacheListener({ kind: 'invalidateMany', keys: [{ type: 'history', identifier: principal }] });
  release([]);
  await outdatedRefresh;
  await flush();
  assert.equal(cached, null, 'The response from before Stop must not repopulate the invalidated cache');
  focused = true;
  render();
  focusEffect();
  await flush();
  result = render();
  assert.deepEqual(plain(result.data), ['completed-ride']);
});

test('the runtime Candid interface can decode account ride summaries', async () => {
  const { IDL } = require('@dfinity/candid');
  const file = path.join(__dirname, '../src/declarations/bikera_user/bikera_user.did.js');
  const { idlFactory } = await import(`data:text/javascript,${encodeURIComponent(fs.readFileSync(file, 'utf8'))}`);
  const method = idlFactory({ IDL })._fields.find(([name]) => name === 'getSavedRideSummaries')[1];
  assert.deepEqual(method.annotations, ['query']);
  const summary = { id: 'web-ride', startTime: startedAt, endTime: endedAt, distance: 200n };
  assert.deepEqual(IDL.decode(method.retTypes, IDL.encode(method.retTypes, [[summary]])), [[summary]]);
});

test('stopping a shared ride makes the finished session visible in History before validator or XP processing', async () => {
  let session = accountSession('live-ride', rideStart, { isActive: true, endTime: [], distance: 0n });
  const actor = {
    getActivitySession: async () => [session],
    updateActivitySessionWithPoints: async (_id, distance, maxSpeed, avgSpeed, route) => {
      session = { ...session, distance, maxSpeed, avgSpeed, route };
      return { ok: 'updated' };
    },
    endActivitySession: async () => {
      session = { ...session, isActive: false, endTime: [endedAt] };
      return { ok: 'finished' };
    },
    getActivitySessions: async () => [session],
  };
  const actors = { getBikeraUserActor: (_options, signed) => { assert.equal(signed, identity); return actor; } };
  const { saveSharedRide } = loadService('sharedRide', { '../utils/actors': actors });
  const history = historyService(actors);
  assert.equal((await history.fetchSessionHistory(principal, identity)).rides.length, 0);
  const saved = await saveSharedRide(sharedRide, identity);
  const source = await history.fetchSessionHistory(principal, identity);
  const [ride] = history.buildRideHistory(source.rides, [], [], []);
  assert.equal(ride.id, saved.id);
  assert.equal(ride.distance, 0.2);
  assert.equal(ride.duration, 45);
  assert.equal(ride.status, 'account');
  assert.equal(ride.xpEarned, 0);
});
