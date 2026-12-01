import type { Identity } from '@dfinity/agent';
import { getBikeraUserActor, getBikeraValidatorActor } from '../utils/actors';
import { requireRiderIdentity } from './integration-utils';
import type { LocalRideSummary } from './rideFiles';
import type { RideMatchRow } from './rideMatch';
import { rideDurationSeconds } from '../utils/formatStats';

export type HistoryStatus = 'account' | 'confirmed' | 'validated' | 'unverified' | 'local' | 'summary';
export type ActivityFilter = 'all' | 'bike' | 'walk' | 'run';
export type HistoryRide = {
  id: string;
  key: string;
  startedAt: number;
  endedAt: number;
  distance: number; // km
  duration: number; // seconds
  avgSpeed: number;
  maxSpeed: number | null;
  routeType: Exclude<ActivityFilter, 'all'>;
  status: HistoryStatus;
  accountSessionId?: string;
  shareWithAccount?: boolean;
  xpEarned: number;
  imeraEarned: number;
};
export type HistorySource = { owner: string; rides: HistoryRide[] };

export const HISTORY_STATUS_LABELS: Record<HistoryStatus, string> = {
  account: 'Saved to account', confirmed: 'Independently verified', validated: 'Validated route',
  unverified: 'Unverified route', local: 'On this device', summary: 'Saved summary · Unverified',
};

/** Old records used milliseconds; current canisters use nanoseconds. Cache only numbers. */
export function historyTimestampMs(value: bigint): number {
  return Number(value > 1_000_000_000_000_000n ? value / 1_000_000n : value);
}

const activityType = (speed: number): HistoryRide['routeType'] => speed < 5 ? 'walk' : speed < 15 ? 'run' : 'bike';
const baseRide = (id: string, status: HistoryStatus, startedAt: number, endedAt: number, distanceM: number): HistoryRide => {
  const duration = Math.max(0, Math.floor((endedAt - startedAt) / 1_000));
  return {
    id, key: `${status}:${id}`, status, startedAt, endedAt, distance: distanceM / 1_000, duration,
    avgSpeed: duration ? distanceM * 3.6 / duration : 0, maxSpeed: null, routeType: 'bike',
    xpEarned: 0, imeraEarned: 0,
  };
};

/** The account session is saved before validation/XP processing, so it is the primary history source. */
export async function fetchSessionHistory(owner: string, identity: Identity | null): Promise<HistorySource> {
  const signed = requireRiderIdentity(identity, owner);
  const actor = getBikeraUserActor({}, signed);
  const rides: HistoryRide[] = [];
  for (let offset = 0;;) {
    const batch = await actor.getActivitySessions(signed.getPrincipal(), [20n], [BigInt(offset)]);
    for (const session of batch) {
      const [end] = session.endTime;
      if (session.isActive || end === undefined) continue;
      const ride = baseRide(session.id, session.provenance.attestations.length ? 'confirmed' : 'account',
        historyTimestampMs(session.startTime), historyTimestampMs(end), Number(session.distance));
      const max = Number(session.maxSpeed);
      ride.maxSpeed = max > 0 && max + 0.5 >= ride.avgSpeed ? max : null;
      ride.routeType = session.provenance.attestations.some(source => 'ShadowWorker' in source)
        ? 'bike' : activityType(Number(session.avgSpeed));
      rides.push(ride);
    }
    offset += batch.length;
    if (batch.length < 20) break;
  }
  return { owner, rides };
}

/** Legacy routes must also use the rider's identity: anonymous queries can return an empty page. */
export async function fetchRouteHistory(owner: string, identity: Identity | null, sinceMs: number): Promise<HistorySource> {
  const signed = requireRiderIdentity(identity, owner);
  const actor = getBikeraValidatorActor({ agentOptions: { identity: signed } });
  const rides: HistoryRide[] = [];
  for (let offset = 0;;) {
    const page = await actor.getUserRoutePage(signed.getPrincipal(), [BigInt(Math.trunc(sinceMs)) * 1_000_000n], [], BigInt(offset), 50n);
    for (const route of page.rows) {
      const endedAt = historyTimestampMs(route.createdAt);
      const duration = rideDurationSeconds(route.duration);
      const ride = baseRide(route.routeId, route.isValid ? 'validated' : 'unverified',
        endedAt - duration * 1_000, endedAt, Number(route.totalDistance));
      ride.avgSpeed = Number(route.avgSpeed);
      ride.maxSpeed = Number(route.maxSpeed);
      ride.routeType = activityType(ride.avgSpeed);
      rides.push(ride);
    }
    offset += page.rows.length;
    if (!page.rows.length || BigInt(offset) >= page.total) break;
  }
  return { owner, rides };
}

export async function fetchSavedSummaryHistory(owner: string, identity: Identity | null): Promise<HistorySource> {
  const signed = requireRiderIdentity(identity, owner);
  try {
    const summaries = await getBikeraUserActor({}, signed).getSavedRideSummaries();
    return { owner, rides: summaries.map(ride => baseRide(ride.id, 'summary',
      historyTimestampMs(ride.startTime), historyTimestampMs(ride.endTime), Number(ride.distance))) };
  } catch (error) {
    // Summaries are an additive API. Older deployments still have sessions and routes.
    if (/has no (?:query )?method ['"]?getSavedRideSummaries|query method ['"]?getSavedRideSummaries['"]? (?:not found|does not exist)/i.test(String(error))) {
      return { owner, rides: [] };
    }
    throw error;
  }
}

function matches(a: HistoryRide, b: HistoryRide): boolean {
  return Math.abs(a.startedAt - b.startedAt) <= 90_000 && Math.abs(a.endedAt - b.endedAt) <= 120_000 &&
    Math.abs(a.distance - b.distance) <= Math.max(0.05, a.distance * 0.2);
}

/** Merge representations before filtering or paging, otherwise a ride can disappear or count twice. */
export function buildRideHistory(
  sessions: HistoryRide[], routes: HistoryRide[], summaries: HistoryRide[], files: LocalRideSummary[],
  earnings: { xp: RideMatchRow[]; rewards: RideMatchRow[] } = { xp: [], rewards: [] },
): HistoryRide[] {
  const account = sessions.map(ride => ({ ...ride }));
  const matched = new Set<string>();
  const legacy = routes.filter(route => {
    const candidates = account.filter(ride => !matched.has(ride.id) && matches(ride, route));
    if (candidates.length !== 1 || routes.filter(other => matches(candidates[0], other)).length !== 1) return true;
    const [ride] = candidates;
    matched.add(ride.id);
    if (ride.status === 'account' && route.status === 'validated') ride.status = 'validated';
    return false;
  }).map(ride => ({ ...ride }));

  const accountById = new Map(account.map(ride => [ride.id, ride]));
  const exactIds = new Set(files.map(file => file.accountSessionId));
  const local = files.map(file => ({
    ...baseRide(file.id, 'local', file.startedAtMs, file.endedAtMs, file.distanceM),
    accountSessionId: file.accountSessionId, shareWithAccount: file.shareWithAccount,
  }));
  const linked = new Set<string>();
  const remaining = local.filter(file => {
    const exact = file.accountSessionId ? accountById.get(file.accountSessionId) : undefined;
    const candidates = !exact && file.shareWithAccount
      ? account.filter(ride => !exactIds.has(ride.id) && matches(ride, file)) : [];
    const candidate = exact ?? (candidates.length === 1 && local.filter(other =>
      other.shareWithAccount && !accountById.has(other.accountSessionId ?? '') && matches(candidates[0], other),
    ).length === 1 ? candidates[0] : undefined);
    if (!candidate || linked.has(candidate.id)) return true;
    linked.add(candidate.id);
    candidate.routeType = 'bike';
    return false;
  });
  const savedIds = new Set(summaries.map(ride => ride.id));
  const result = [...account, ...legacy, ...summaries.map(ride => ({ ...ride })), ...remaining.filter(ride => !savedIds.has(ride.id))];

  // Only real transactions count. An unverified/private ride must not display estimated XP.
  for (const tx of earnings.xp) {
    const candidates = result.filter(ride => ['account', 'confirmed', 'validated', 'unverified'].includes(ride.status) &&
      (tx.sessionId ? ride.id === tx.sessionId : tx.distance !== undefined &&
        Math.abs(tx.time - ride.endedAt) <= 5 * 60_000 &&
        Math.abs(tx.distance - ride.distance * 1_000) <= ride.distance * 100));
    if (candidates.length === 1) candidates[0].xpEarned += tx.amount;
  }
  for (const reward of earnings.rewards) {
    const candidates = result.filter(ride => ['account', 'confirmed', 'validated'].includes(ride.status) &&
      Math.abs(reward.time - ride.endedAt) <= 10 * 60_000);
    if (candidates.length === 1) candidates[0].imeraEarned += reward.amount;
  }
  return result.sort((a, b) => b.startedAt - a.startedAt || a.key.localeCompare(b.key));
}

export function filterRideHistory(rides: HistoryRide[], sinceMs: number, activity: ActivityFilter): HistoryRide[] {
  return rides.filter(ride => ride.startedAt >= sinceMs && (activity === 'all' || ride.routeType === activity));
}
