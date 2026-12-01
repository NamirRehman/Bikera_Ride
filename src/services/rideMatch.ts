import type { Principal } from '@dfinity/principal';
import type { Identity } from '@dfinity/agent';

import { getBikeraRewardsActor, getBikeraXpActor } from '../utils/actors';
import { fromE8s } from '../utils/formatStats';

export type RideMatchRow = { time: number; amount: number; distance?: number; sessionId?: string };

const ns = (ms: number) => BigInt(Math.trunc(ms)) * 1_000_000n;
const ms = (timestamp: bigint) => Number(timestamp / 1_000_000n);

export async function fetchRideMatchRows(
  userId: Principal,
  oldestMs: number,
  newestMs: number,
  identity?: Identity,
): Promise<{ xp: RideMatchRow[]; rewards: RideMatchRow[] }> {
  const from = ns(oldestMs - 5 * 60_000);
  const end = newestMs + 5 * 60_000;
  const [xp, rewards] = await Promise.allSettled([
    getBikeraXpActor({}, identity).getXPInRange(userId, from, ns(end)),
    getBikeraRewardsActor({}, identity).getRewardsInRange(userId, from, ns(end + 5 * 60_000)),
  ]);
  return {
    xp: xp.status === 'fulfilled' ? xp.value.transactions.flatMap((tx) =>
      'Distance' in tx.reason ? [{ time: ms(tx.timestamp), amount: Number(tx.amount), distance: Number(tx.reason.Distance), sessionId: tx.metadata?.[0] }] : []
    ) : [],
    rewards: rewards.status === 'fulfilled' ? rewards.value.rewards.map((reward) =>
      ({ time: ms(reward.timestamp), amount: fromE8s(reward.amount) })
    ) : [],
  };
}

export async function fetchHistoryEarnings(userId: Principal, startMs: number, endMs: number, identity?: Identity) {
  const [xp, imera] = await Promise.all([
    getBikeraXpActor({}, identity).getXPInRange(userId, ns(startMs), ns(endMs)),
    getBikeraRewardsActor({}, identity).getRewardsInRange(userId, ns(startMs), ns(endMs)),
  ]);
  return {
    xp: Number(xp.total), imera: fromE8s(imera.total),
    matches: {
      xp: xp.transactions.flatMap((tx): RideMatchRow[] => 'Distance' in tx.reason ? [{
        time: ms(tx.timestamp), amount: Number(tx.amount), distance: Number(tx.reason.Distance), sessionId: tx.metadata?.[0],
      }] : []),
      rewards: imera.rewards.map((reward) => ({ time: ms(reward.timestamp), amount: fromE8s(reward.amount) })),
    },
  };
}

export async function fetchPeriodEarnings(userId: Principal, startMs: number, endMs: number, identity?: Identity) {
  const { xp, imera } = await fetchHistoryEarnings(userId, startMs, endMs, identity);
  return { xp, imera };
}
