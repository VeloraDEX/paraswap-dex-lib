// Take lists: which orders a take names, in which order, and their encoding.
//
// Specification: limitorder-org/v1-periphery, docs/OLO_INDEXING.md, section
// 3.1 (the list) and section 6, "Building a take": a take fills one version;
// its list names that version's orders on the consumed side, best price
// first, each at the tick seen, so every order it fills fills at a price the
// taker saw or better; an order that moved is skipped, not reverted. Orders
// after the last one the quote fills are backups. A Flip to Make pair's
// pending flip is an order too: the leg the flip grows, which a router FLIPS
// hop rests just before the take (docs/OLO_ROUTER.md, "Flips").
import { DeepReadonly } from 'ts-essentials';
import { MarketVersion, PoolState } from './types';
import { subOrder } from './book-state';
import { simulateTake, TakeOutcome, WalkEntry, WalkOrder } from './math';
import { flipTag, FlipKind, simulateFlip } from './flip';

/** A pending flip an order needs first. */
export type PendingFlip = {
  strategy: string;
  pairId: number;
  /** The pair's version's tag, 0 for the current version. */
  tag: bigint;
  probes: number;
  kind: FlipKind;
  /**
   * A pair moved from an older version: that version, and the positions the
   * flip empties there (the pair's live legs, which rest again in the current
   * version).
   */
  moves?: { version: number; positions: number[] };
};

export type ListedOrder =
  | {
      kind: 'pool';
      pos: number;
      order: WalkOrder;
      flip?: PendingFlip;
      /** A flip's leg only: the resting order at its position it replaces. */
      replaces?: ListedOrder;
    }
  | {
      kind: 'sub';
      maker: string;
      slot: number;
      index: number;
      order: WalkOrder;
      flip?: undefined;
    };

/**
 * The legs pending flips would grow on the consumed side of a market's current
 * version (asks for a buy, bids for a sell), each as the order it rests after
 * its flip. Each pair is flipped on the state alone, so two flips could rest in
 * one free position, which on chain only the first gets: a flip that writes a
 * position an earlier one writes is left out.
 */
export function pendingFlipOrders(
  state: DeepReadonly<PoolState>,
  marketId: number,
  buy: boolean,
  now: number,
  probes: number,
): ListedOrder[] {
  const out: ListedOrder[] = [];
  const taken = new Set<string>(); // the positions the flips kept write
  for (const [strategy, s] of Object.entries(state.strategies)) {
    if (!s.enabled) continue;
    for (const [id, pair] of Object.entries(s.pairs)) {
      if (pair.marketId !== marketId) continue;
      const pairId = Number(id);
      const written = new Map<string, unknown>();
      const flip = simulateFlip(
        state,
        strategy,
        pairId,
        probes,
        now,
        written as Map<string, any>,
      );
      const leg = buy ? flip?.ask : flip?.bid;
      if (!flip || !leg || leg.order.open === 0n) continue;
      const writes = [...written.keys()];
      if (writes.some(k => taken.has(k))) continue;
      writes.forEach(k => taken.add(k));
      // a move empties the pair's legs in its older version (`${version}_${pos}`)
      const emptied = [...written]
        .filter(([k, o]) => o === undefined && k.startsWith(`${pair.version}_`))
        .map(([k]) => Number(k.split('_')[1]));
      out.push({
        kind: 'pool',
        pos: leg.pos,
        order: {
          tick: leg.order.tick,
          q: leg.order.q,
          open: leg.order.open,
          isBid: leg.order.isBid,
        },
        flip: {
          strategy,
          pairId,
          tag: flipTag(state, marketId, pair.version),
          probes,
          kind: flip.kind,
          ...(flip.kind === 'move' && {
            moves: { version: pair.version, positions: emptied },
          }),
        },
      });
    }
  }
  return out;
}

/**
 * The version's orders a take consumes (asks for a buy, bids for a sell) with
 * open units, and the pending flips' legs (`flips`, which replace the resting
 * leg at their position), best price first; within a tick, coarser units first
 * so that finer ones absorb the residual (section 6, "Absorbers").
 */
export function consumedOrders(
  ver: DeepReadonly<MarketVersion>,
  buy: boolean,
  flips: ListedOrder[] = [],
): ListedOrder[] {
  const flipAt = new Map<number, ListedOrder & { kind: 'pool' }>();
  const out: ListedOrder[] = [];
  for (const f of flips) {
    if (f.kind !== 'pool') continue;
    const mine = { ...f };
    flipAt.set(f.pos, mine);
    out.push(mine);
  }
  for (const [pos, o] of Object.entries(ver.positions)) {
    if (o.isBid !== buy && o.open > 0n) {
      const resting: ListedOrder = {
        kind: 'pool',
        pos: Number(pos),
        order: { tick: o.tick, q: o.q, open: o.open, isBid: o.isBid },
      };
      const flip = flipAt.get(Number(pos));
      if (flip) flip.replaces = resting;
      else out.push(resting);
    }
  }
  for (const [key, word] of Object.entries(ver.slots)) {
    const [maker, slot] = key.split('_');
    for (let index = 0; index < 4; index++) {
      const o = subOrder(word, index);
      if (o && o.isBid !== buy && o.open > 0n) {
        out.push({ kind: 'sub', maker, slot: Number(slot), index, order: o });
      }
    }
  }
  return out.sort(byPrice(buy));
}

/**
 * The positions of an older `version` that the pending flips empty. Their
 * orders are priced in the current version, as the legs the flips rest there,
 * so the older version's pool leaves them out: the same base or quote is not
 * offered in two pools.
 */
export function movedPositions(
  flips: ListedOrder[],
  version: number,
): Set<number> {
  const out = new Set<number>();
  for (const f of flips) {
    if (f.flip?.moves?.version === version)
      f.flip.moves.positions.forEach(p => out.add(p));
  }
  return out;
}

/** Best price first; within a tick, coarser units first; a resting order before a flip's leg (no flip gas). */
const byPrice = (buy: boolean) => (a: ListedOrder, b: ListedOrder) => {
  const dt = buy ? a.order.tick - b.order.tick : b.order.tick - a.order.tick;
  if (dt) return dt;
  if (a.order.q !== b.order.q) return b.order.q - a.order.q;
  if (!!a.flip !== !!b.flip) return a.flip ? 1 : -1;
  return orderKey(a) < orderKey(b) ? -1 : 1;
};

const orderKey = (o: ListedOrder) =>
  o.kind === 'pool'
    ? `0_${o.pos.toString().padStart(10, '0')}`
    : `1_${o.maker}_${o.slot.toString().padStart(5, '0')}_${o.index}`;

/** Each order named at the tick seen: the taker's bound there. */
export const toEntries = (orders: ListedOrder[]): WalkEntry[] =>
  orders.map(o => ({ order: o.order, entryTick: o.order.tick }));

export type PlannedTake = {
  outcome: TakeOutcome;
  /** The orders to list: those up to the last one that fills (a flip's leg only when it fills), then backups. */
  listed: ListedOrder[];
  /** The entries the walk over `listed` reads (base mode stops at the amount). */
  read: number;
  /** The flips the listed orders need, in list order. */
  flips: { flip: PendingFlip; index: number }[];
};

/**
 * The walk of `amount` over `orders` and the list to send for it: the orders up
 * to the last one that fills, then `backups` more resting orders. A flip's leg
 * the walk reaches but does not fill is left out, with its flip: leaving out an
 * entry that fills nothing changes no fill.
 */
export function planTake(
  orders: ListedOrder[],
  buy: boolean,
  amount: bigint,
  feePpm: number,
  backups: number,
  maxFlips = Infinity,
): PlannedTake {
  let candidates = orders;
  let outcome: TakeOutcome;
  // A flip leaves the list when it fills past the first `maxFlips` or fills
  // nothing; one that replaced a resting order gives that order back, and the
  // walk runs again, until no flip leaves.
  for (;;) {
    outcome = simulateTake(
      { buy, amount, quoteMode: buy, feePpm },
      toEntries(candidates),
    );
    const filledAt = new Set(outcome.fills.map(f => f.index));
    const over = new Set(
      outcome.fills
        .filter(f => candidates[f.index].flip)
        .slice(maxFlips)
        .map(f => f.index),
    );
    const leaving = (o: ListedOrder, i: number) =>
      !!o.flip &&
      (over.has(i) || (!filledAt.has(i) && o.kind === 'pool' && !!o.replaces));
    if (!candidates.some(leaving)) break;
    candidates = candidates
      .flatMap((o, i) =>
        !leaving(o, i)
          ? [o]
          : o.kind === 'pool' && o.replaces
          ? [o.replaces]
          : [],
      )
      .sort(byPrice(buy));
  }
  const filled = new Set(outcome.fills.map(f => f.index));
  const last = outcome.fills.length
    ? outcome.fills[outcome.fills.length - 1].index
    : -1;
  const listed: ListedOrder[] = [];
  const fills = new Map<number, bigint>();
  for (let i = 0; i <= last; i++) {
    if (candidates[i].flip && !filled.has(i)) continue;
    if (filled.has(i)) {
      fills.set(listed.length, outcome.fills.find(f => f.index === i)!.units);
    }
    listed.push(candidates[i]);
  }
  for (let i = last + 1, n = 0; i < candidates.length && n < backups; i++) {
    if (candidates[i].flip) continue;
    listed.push(candidates[i]);
    n++;
  }
  // the fills re-indexed over the listed orders
  outcome = {
    ...outcome,
    fills: [...fills].map(([index, units]) => ({ index, units })),
  };
  // base mode reads up to its last fill when the amount is filled, else the
  // whole list; quote mode reads every entry
  const lastListed = outcome.fills.length
    ? outcome.fills[outcome.fills.length - 1].index
    : -1;
  const read = !buy && outcome.base === amount ? lastListed + 1 : listed.length;
  const flips = listed
    .map((o, index) => ({ flip: o.flip, index }))
    .filter((f): f is { flip: PendingFlip; index: number } => !!f.flip);
  return { outcome, listed, read, flips };
}

/**
 * The list's bytes (section 3.1): pool segments (kind 0) and batch groups
 * (kind 1), in order; and the byte offset of each order's entry in them.
 */
export function encodeTakeList(orders: ListedOrder[]): {
  list: string;
  offsets: number[];
} {
  const parts: string[] = [];
  const offsets: number[] = [];
  let at = 0;
  let i = 0;
  while (i < orders.length) {
    const kind = orders[i].kind;
    const body: string[] = [];
    let bytes = 0;
    while (i < orders.length && orders[i].kind === kind) {
      const o = orders[i];
      const rec =
        o.kind === 'pool'
          ? hex(o.pos, 4) + hex(o.order.tick, 4)
          : o.maker.replace(/^0x/, '').toLowerCase() +
            hex(o.slot, 2) +
            hex(1 << o.index, 1) +
            hex(o.order.tick, 4);
      if (bytes + rec.length / 2 > 0xffff) break;
      offsets.push(at + 3 + bytes); // past the segment's 3-byte header
      body.push(rec);
      bytes += rec.length / 2;
      i++;
    }
    parts.push(hex(kind === 'pool' ? 0 : 1, 1) + hex(bytes, 2) + body.join(''));
    at += 3 + bytes;
  }
  return { list: '0x' + parts.join(''), offsets };
}

const hex = (v: number | bigint, bytes: number) =>
  v.toString(16).padStart(bytes * 2, '0');

export type GasModel = {
  SWAP_BASE: number;
  POOL_FILL: number;
  SUB_FILL_FIRST_OF_SLOT: number;
  SUB_FILL_SAME_SLOT: number;
  ENTRY_READ: number;
  ROUTE_EXTRA: number;
  FLIP: Record<FlipKind, number>;
  /** Once per strategy whose pairs a take flips (its contracts read cold). */
  FLIP_STRATEGY: number;
};

/** The gas of a take through the router (see GAS in config.ts), its flips included. */
export function takeGas(plan: PlannedTake, gas: GasModel): number {
  let g = gas.SWAP_BASE;
  const slotsSeen = new Set<string>();
  const filled = new Set(plan.outcome.fills.map(f => f.index));
  for (let i = 0; i < plan.read; i++) {
    const o = plan.listed[i];
    if (!filled.has(i)) {
      g += gas.ENTRY_READ;
    } else if (o.kind === 'pool') {
      g += gas.POOL_FILL;
    } else {
      const key = `${o.maker}_${o.slot}`;
      g += slotsSeen.has(key)
        ? gas.SUB_FILL_SAME_SLOT
        : gas.SUB_FILL_FIRST_OF_SLOT;
      slotsSeen.add(key);
    }
  }
  if (plan.flips.length) {
    g += gas.ROUTE_EXTRA;
    for (const { flip } of plan.flips) g += gas.FLIP[flip.kind];
    g += new Set(plan.flips.map(f => f.flip.strategy)).size * gas.FLIP_STRATEGY;
  }
  // the first fill is in SWAP_BASE
  return plan.outcome.fills.length ? g - gas.POOL_FILL : g;
}

/**
 * A FLIPS hop for OloRouter's `swapRoute` (docs/OLO_ROUTER.md, Interface,
 * `hops`): C 32 | take 32 | keep 14 | the list's length 2 | the list | the
 * flips' count 1 | per flip: strategy 20 | pair id 4 | restPos 4 | probes 1 |
 * the byte offset of its entry in the list 2 | its pair's version tag 7.
 */
export function encodeFlipsHop(
  c: string,
  take: bigint,
  list: string,
  flips: {
    strategy: string;
    pairId: number;
    tag: bigint;
    probes: number;
    entry: number;
  }[],
): string {
  const listHex = list.replace(/^0x/, '');
  return (
    '0x' +
    hex(BigInt(c), 32) +
    hex(take, 32) +
    hex(0, 14) +
    hex(listHex.length / 2, 2) +
    listHex +
    hex(flips.length, 1) +
    flips
      .map(
        f =>
          f.strategy.replace(/^0x/, '').toLowerCase() +
          hex(f.pairId, 4) +
          hex(0, 4) +
          hex(f.probes, 1) +
          hex(f.entry, 2) +
          hex(f.tag, 7),
      )
      .join('')
  );
}
