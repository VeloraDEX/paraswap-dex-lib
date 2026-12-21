// Take lists: which orders a take names, in which order, and their encoding.
//
// Specification: limitorder-org/v1-periphery, docs/OLO_INDEXING.md, section
// 3.1 (the list) and section 6, "Building a take": a take fills one version;
// its list names that version's orders on the consumed side, best price
// first, each at the tick seen, so every order it fills fills at a price the
// taker saw or better; an order that moved is skipped, not reverted. Orders
// after the last one the quote fills are backups.
import { DeepReadonly } from 'ts-essentials';
import { MarketVersion } from './types';
import { subOrder } from './book-state';
import { simulateTake, TakeOutcome, WalkEntry, WalkOrder } from './math';

export type ListedOrder =
  | { kind: 'pool'; pos: number; order: WalkOrder }
  | {
      kind: 'sub';
      maker: string;
      slot: number;
      index: number;
      order: WalkOrder;
    };

/**
 * The version's orders a take consumes (asks for a buy, bids for a sell) with
 * open units, best price first; within a tick, coarser units first so that
 * finer ones absorb the residual (section 6, "Absorbers").
 */
export function consumedOrders(
  ver: DeepReadonly<MarketVersion>,
  buy: boolean,
): ListedOrder[] {
  const out: ListedOrder[] = [];
  for (const [pos, o] of Object.entries(ver.positions)) {
    if (o.isBid !== buy && o.open > 0n) {
      out.push({ kind: 'pool', pos: Number(pos), order: { ...o } });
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
  out.sort((a, b) => {
    const dt = buy ? a.order.tick - b.order.tick : b.order.tick - a.order.tick;
    if (dt) return dt;
    if (a.order.q !== b.order.q) return b.order.q - a.order.q;
    return orderKey(a) < orderKey(b) ? -1 : 1;
  });
  return out;
}

const orderKey = (o: ListedOrder) =>
  o.kind === 'pool'
    ? `0_${o.pos.toString().padStart(10, '0')}`
    : `1_${o.maker}_${o.slot.toString().padStart(5, '0')}_${o.index}`;

/** Each order named at the tick seen: the taker's bound there. */
export const toEntries = (orders: ListedOrder[]): WalkEntry[] =>
  orders.map(o => ({ order: o.order, entryTick: o.order.tick }));

export type PlannedTake = {
  outcome: TakeOutcome;
  /** The orders to list: those up to the last one that fills, then backups. */
  listed: ListedOrder[];
  /** The entries the walk over `listed` reads (base mode stops at the amount). */
  read: number;
};

/**
 * The walk of `amount` over `orders` and the list to send for it: the orders
 * up to the last one that fills, then `backups` more. The walk over the
 * shortened list is the same as over the whole one (nothing after the last
 * fill filled).
 */
export function planTake(
  orders: ListedOrder[],
  buy: boolean,
  amount: bigint,
  feePpm: number,
  backups: number,
): PlannedTake {
  const entries = toEntries(orders);
  const outcome = simulateTake(
    { buy, amount, quoteMode: buy, feePpm },
    entries,
  );
  const last = outcome.fills.length
    ? outcome.fills[outcome.fills.length - 1].index
    : -1;
  const listed = orders.slice(0, Math.min(orders.length, last + 1 + backups));
  // base mode reads up to its last fill when the amount is filled, else the
  // whole list; quote mode reads every entry
  const filledAll = !buy && outcome.base === amount;
  const read = filledAll ? last + 1 : listed.length;
  return { outcome, listed, read };
}

/** The list's bytes (section 3.1): pool segments (kind 0) and batch groups (kind 1), in order. */
export function encodeTakeList(orders: ListedOrder[]): string {
  const parts: string[] = [];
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
      body.push(rec);
      bytes += rec.length / 2;
      i++;
    }
    parts.push(hex(kind === 'pool' ? 0 : 1, 1) + hex(bytes, 2) + body.join(''));
  }
  return '0x' + parts.join('');
}

const hex = (v: number, bytes: number) =>
  v.toString(16).padStart(bytes * 2, '0');

/** The gas of a take through the router (see GAS in config.ts). */
export function takeGas(
  plan: PlannedTake,
  gas: {
    SWAP_BASE: number;
    POOL_FILL: number;
    SUB_FILL_FIRST_OF_SLOT: number;
    SUB_FILL_SAME_SLOT: number;
    ENTRY_READ: number;
  },
): number {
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
  // the first fill is in SWAP_BASE
  return plan.outcome.fills.length ? g - gas.POOL_FILL : g;
}
