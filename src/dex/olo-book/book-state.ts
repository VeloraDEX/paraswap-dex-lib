// OloBook's book, rebuilt from its logs: the part of the indexer state machine
// that pricing needs. That is the markets and their versions; every live
// order's tick, q, open and unclaimed units, side and owner; and, for Flip to
// Make, the genuine Broker clones (their pause and delegates' seats), their
// FlipStrategies (policy, live pairs) and each strategy's record of which pair
// a leg position belongs to.
//
// Specification: limitorder-org/v1-periphery, docs/OLO_INDEXING.md: identities
// and words (sections 1-2), the multicall stream (3.2), the events (4), the
// transitions (5.2); docs/BROKER_HOSTING.md: Delegates, FlipStrategy. Balances,
// fee pots, history and queue order are not kept: a take's price depends on
// none of them.
import { Interface, LogDescription } from '@ethersproject/abi';
import { Log } from '../../types';
import { getTopicLogDecoder } from '../../lib/topic-log-decoder';
import OloBookABI from '../../abi/olo-book/OloBook.json';
import BrokerABI from '../../abi/olo-book/Broker.json';
import BrokerFactoryABI from '../../abi/olo-book/BrokerFactory.json';
import FlipStrategyABI from '../../abi/olo-book/FlipStrategy.json';
import FlipStrategyFactoryABI from '../../abi/olo-book/FlipStrategyFactory.json';
import { Market, MarketVersion, PoolOrder, PoolState, Seat } from './types';
import { toUnits } from './math';

export const oloBookIface = new Interface(OloBookABI);
export const brokerIface = new Interface(BrokerABI);
export const brokerFactoryIface = new Interface(BrokerFactoryABI);
export const strategyIface = new Interface(FlipStrategyABI);
export const strategyFactoryIface = new Interface(FlipStrategyFactoryABI);

/** A log the state cannot follow: the state must be rebuilt from the chain. */
export class OloStateError extends Error {}

const M26 = (1n << 26n) - 1n;
const M30 = (1n << 30n) - 1n;
const M32 = (1n << 32n) - 1n;
const M61 = (1n << 61n) - 1n;
const M64 = (1n << 64n) - 1n;
const M112 = (1n << 112n) - 1n;

export const toWordHex = (w: bigint) => '0x' + w.toString(16).padStart(64, '0');
const lower = (a: string) => a.toLowerCase();
const wordAddress = (w: bigint) =>
  '0x' + (w & ((1n << 160n) - 1n)).toString(16).padStart(40, '0');

// ----------------------------------------------------------- config words

/** A config word's fields (section 1.1). */
export function decodeConfig(c: bigint) {
  return {
    baseId: Number(c & 0xffffffffn),
    quoteId: Number((c >> 32n) & 0xffffffffn),
    spacing: Number((c >> 64n) & 0x3ffn),
    minQuote: (c >> 74n) & ((1n << 96n) - 1n),
    proprietary: ((c >> 170n) & 1n) === 1n,
    feePpm: Number((c >> 188n) & 0xfffffn),
    version: Number((c >> 208n) & 0xffffn),
    marketId: Number(c >> 224n),
    hasTag: ((c >> 174n) & ((1n << 50n) - 1n)) !== 0n,
  };
}

/** The market key K of a config word: every bit but the tag's. */
export const keyOf = (c: bigint) => c & ~(((1n << 50n) - 1n) << 174n);

/** A version's tag: its C's bits 174-223. */
export const tagOf = (c: bigint) => (c >> 174n) & ((1n << 50n) - 1n);

/** The tag a take's params carry (bits 206-255) for a version's C. */
export const tagCarried = (c: bigint) => tagOf(c) << 206n;

// ------------------------------------------------------------ order words

export type SubOrder = {
  tick: number;
  q: number;
  open: bigint;
  isBid: boolean;
};

/** Sub-order i of a slot's main word (section 2): undefined when empty. */
export function subOrder(word: bigint, i: number): SubOrder | undefined {
  const sub = (word >> BigInt(2 + 61 * i)) & M61;
  if (sub === 0n) return undefined;
  return {
    tick: Number(sub & M26),
    q: Number((sub >> 26n) & 0x1fn),
    open: (sub >> 31n) & M30,
    isBid: ((word >> BigInt(246 + i)) & 1n) === 1n,
  };
}

const liveMask = (word: bigint) => {
  let mask = 0;
  for (let i = 0; i < 4; i++) {
    if (((word >> BigInt(2 + 61 * i)) & M61) !== 0n) mask |= 1 << i;
  }
  return mask;
};

/** Whether a slot holds an order a take can fill (open units somewhere). */
const slotHasOpen = (word: bigint) => {
  for (let i = 0; i < 4; i++) {
    if (((word >> BigInt(2 + 61 * i + 31)) & M30) !== 0n) return true;
  }
  return false;
};

/** A pool position's word (`orderWord`, section 2) as a live order (open or filled units), or undefined. */
export function decodePositionWord(word: bigint): PoolOrder | undefined {
  const open = (word >> 33n) & M30;
  const filled = (word >> 63n) & M30;
  if (open === 0n && filled === 0n) return undefined;
  return {
    tick: Number(word & M26),
    q: Number((word >> 26n) & 0x7fn),
    open,
    filled,
    isBid: ((word >> 93n) & 1n) === 1n,
    owner: wordAddress(word >> 96n),
  };
}

export const sameOrder = (a?: PoolOrder, b?: PoolOrder) =>
  a === b ||
  (!!a &&
    !!b &&
    a.tick === b.tick &&
    a.q === b.q &&
    a.open === b.open &&
    a.filled === b.filled &&
    a.isBid === b.isBid &&
    a.owner === b.owner);

export const slotKey = (maker: string, slot: number) =>
  `${maker.toLowerCase()}_${slot}`;

export const bindingKey = (
  strategy: string,
  marketId: number,
  version: number,
  pos: number,
) => `${strategy.toLowerCase()}_${marketId}_${version}_${pos}`;

/** A FlipStrategy's pair word (PairSet, PairCancelled; BROKER_HOSTING.md). */
export function decodePairWord(w: bigint) {
  return {
    bidPos: Number(w & M32),
    askPos: Number((w >> 32n) & M32),
    bidTick: Number((w >> 64n) & M26),
    askTick: Number((w >> 90n) & M26),
    marketId: Number((w >> 176n) & M32),
    version: Number((w >> 208n) & 0xffffn),
  };
}

/** A Broker's seat word (DelegateAdded): expiry 0-63, generation 64-127, actions 128-143, allMarkets 144. */
export function decodeSeatWord(w: bigint): Seat {
  return {
    expiry: Number(w & M64),
    generation: (w >> 64n) & M64,
    actions: Number((w >> 128n) & 0xffffn),
    allMarkets: ((w >> 144n) & 1n) === 1n,
    retired: false,
    markets: {},
  };
}

// ------------------------------------------------------------------ state

export const emptyState = (): PoolState => ({
  markets: {},
  clones: {},
  strategies: {},
  bindings: {},
});

/** A copy the reducer may change without touching `state` (states are kept per block for reorgs). */
export function cloneState(state: PoolState): PoolState {
  const markets: Record<string, Market> = {};
  for (const [id, m] of Object.entries(state.markets)) {
    const versions: Record<string, MarketVersion> = {};
    for (const [v, ver] of Object.entries(m.versions)) {
      const positions: Record<string, PoolOrder> = {};
      for (const [pos, o] of Object.entries(ver.positions)) {
        positions[pos] = { ...o };
      }
      versions[v] = { ...ver, positions, slots: { ...ver.slots } };
    }
    markets[id] = { ...m, versions };
  }
  const clones: PoolState['clones'] = {};
  for (const [a, c] of Object.entries(state.clones)) {
    const seats: Record<string, Seat> = {};
    for (const [who, s] of Object.entries(c.seats)) {
      seats[who] = { ...s, markets: { ...s.markets } };
    }
    clones[a] = { paused: c.paused, seats };
  }
  const strategies: PoolState['strategies'] = {};
  for (const [a, s] of Object.entries(state.strategies)) {
    const pairs: Record<string, any> = {};
    for (const [id, p] of Object.entries(s.pairs)) pairs[id] = { ...p };
    strategies[a] = { ...s, pairs };
  }
  return { markets, clones, strategies, bindings: { ...state.bindings } };
}

function versionOf(
  state: PoolState,
  marketId: number,
  version: number,
): MarketVersion {
  const ver = state.markets[marketId]?.versions[version];
  if (!ver) {
    throw new OloStateError(`unknown version ${marketId}.${version}`);
  }
  return ver;
}

/** The version a stream's header word names (section 3.2): a K is the current one. */
function versionOfWord(state: PoolState, w: bigint): MarketVersion | undefined {
  const cfg = decodeConfig(w);
  const market = state.markets[cfg.marketId];
  if (!market) return undefined;
  if (!cfg.hasTag) return market.versions[market.currentVersion];
  const ver = market.versions[cfg.version];
  return ver && BigInt(ver.c) === w ? ver : undefined;
}

// ---------------------------------------------------------- the reducer

/**
 * What the reducer needs beside the state: the contracts it follows, and what
 * one transaction carries from log to log (the positions its orders rested in,
 * which a strategy's PairSet or Flipped then binds to a pair).
 */
export class ReduceContext {
  readonly book: string;
  readonly brokerFactory: string;
  readonly flipStrategyFactory: string;
  /** Clones and strategies the logs created: the caller subscribes to them. */
  discovered: string[] = [];
  private tx = '';
  /** `${marketId}_${version}_${pos}` -> owner, positions an order rested in, in this transaction. */
  private rested = new Map<string, string>();
  /** Orders a claim ended in this transaction: a `modify`'s Claimed comes before its Modified, which continues the order. */
  private ended = new Map<string, PoolOrder>();
  /** broker -> strategies made for it in this transaction before its BrokerCreated (`createWith`). */
  orphans = new Map<string, string[]>();

  constructor(a: {
    book: string;
    brokerFactory: string;
    flipStrategyFactory: string;
  }) {
    this.book = lower(a.book);
    this.brokerFactory = lower(a.brokerFactory);
    this.flipStrategyFactory = lower(a.flipStrategyFactory);
  }

  enter(log: Readonly<Log>) {
    const tx = `${log.blockNumber}_${log.transactionHash ?? ''}`;
    if (tx !== this.tx) {
      this.tx = tx;
      this.rested.clear();
      this.ended.clear();
      this.orphans.clear();
    }
  }

  end(marketId: number, version: number, pos: number, order: PoolOrder) {
    this.ended.set(`${marketId}_${version}_${pos}`, order);
  }

  endedOrder(marketId: number, version: number, pos: number) {
    return this.ended.get(`${marketId}_${version}_${pos}`);
  }

  rest(marketId: number, version: number, pos: number, owner: string) {
    this.rested.set(`${marketId}_${version}_${pos}`, owner);
  }

  /** The owner of an order that rested at the position in this transaction, once. */
  takeRested(marketId: number, version: number, pos: number) {
    const key = `${marketId}_${version}_${pos}`;
    const owner = this.rested.get(key);
    if (owner !== undefined) this.rested.delete(key);
    return owner;
  }
}

/**
 * Applies one log to `state` in place (`state` must be a copy the caller
 * owns). Returns false for a log that changes nothing pricing reads. Throws
 * OloStateError for a book log the state cannot follow.
 */
export function applyLog(
  state: PoolState,
  log: Readonly<Log>,
  ctx: ReduceContext,
): boolean {
  ctx.enter(log);
  const from = lower(log.address);
  if (from === ctx.book) return applyBookLog(state, log, ctx);
  if (from === ctx.brokerFactory) return applyBrokerFactoryLog(state, log, ctx);
  if (from === ctx.flipStrategyFactory) {
    return applyStrategyFactoryLog(state, log, ctx);
  }
  if (state.strategies[from]) return applyStrategyLog(state, from, log, ctx);
  if (state.clones[from]) return applyCloneLog(state, from, log);
  return false;
}

const parse = (iface: Interface, log: Readonly<Log>) => {
  try {
    return getTopicLogDecoder(iface).decode(log);
  } catch {
    return undefined; // an event pricing does not read
  }
};

// ------------------------------------------------------------ the book

function applyBookLog(
  state: PoolState,
  log: Readonly<Log>,
  ctx: ReduceContext,
): boolean {
  const ev = parse(oloBookIface, log);
  if (!ev) return false;
  switch (ev.name) {
    case 'MarketListed':
      return onMarketListed(state, ev);
    case 'MarketConfigSet':
      return onMarketConfigSet(state, ev);
    case 'Placed':
      return onPlaced(state, ev, ctx);
    case 'Modified':
      return onModified(state, ev.args.packed.toBigInt(), ctx);
    case 'Cancelled':
      return onCancelled(state, ev.args.packed.toBigInt());
    case 'Claimed':
      return onClaimed(state, ev.args.packed.toBigInt(), ctx);
    case 'BatchUpdated':
      return onBatchUpdated(state, ev);
    case 'Take':
      return onTake(state, ev);
    case 'Ops':
      return onOps(state, lower(ev.args.maker), ev.args.ops as string, ctx);
    default:
      return false;
  }
}

function onMarketListed(state: PoolState, ev: LogDescription): boolean {
  const c: bigint = ev.args.config.toBigInt();
  const cfg = decodeConfig(c);
  const marketId = Number(ev.args.marketId);
  if (cfg.marketId !== marketId || cfg.version !== 1) {
    throw new OloStateError(`MarketListed ${marketId}: malformed config`);
  }
  state.markets[marketId] = {
    marketId,
    base: lower(ev.args.base as string),
    quote: lower(ev.args.quote as string),
    minQuote: cfg.minQuote,
    proprietary: cfg.proprietary,
    currentVersion: 1,
    versions: {
      1: {
        version: 1,
        c: toWordHex(c),
        feePpm: cfg.feePpm,
        positions: {},
        slots: {},
      },
    },
  };
  return true;
}

function onMarketConfigSet(state: PoolState, ev: LogDescription): boolean {
  const c: bigint = ev.args.config.toBigInt();
  const cfg = decodeConfig(c);
  const marketId = Number(ev.args.marketId);
  const market = state.markets[marketId];
  const version = Number(ev.args.version);
  if (
    !market ||
    version !== market.currentVersion + 1 ||
    cfg.version !== version ||
    cfg.marketId !== marketId ||
    keyOf(c) !== keyOf(BigInt(market.versions[market.currentVersion].c))
  ) {
    throw new OloStateError(`MarketConfigSet ${marketId}.${version}`);
  }
  market.versions[version] = {
    version,
    c: toWordHex(c),
    feePpm: cfg.feePpm,
    positions: {},
    slots: {},
  };
  market.currentVersion = version;
  return true;
}

/** The maker events' packed word (section 4.1). */
function decodeMakerPacked(packed: bigint) {
  return {
    tick: Number(packed & M26),
    isBid: ((packed >> 26n) & 1n) === 1n,
    q: Number((packed >> 27n) & 0x1fn),
    amount: (packed >> 32n) & M112,
    pos: Number((packed >> 144n) & 0xffffffffn),
    version: Number((packed >> 176n) & 0xffffn),
    marketId: Number((packed >> 192n) & 0xffffffffn),
  };
}

// Placed: a new order at the position (a fresh owner, no fills).
function onPlaced(
  state: PoolState,
  ev: LogDescription,
  ctx: ReduceContext,
): boolean {
  const p = decodeMakerPacked(ev.args.packed.toBigInt());
  const owner = lower(ev.args.maker as string);
  versionOf(state, p.marketId, p.version).positions[p.pos] = {
    tick: p.tick,
    q: p.q,
    open: p.amount / 10n ** BigInt(p.q),
    filled: 0n,
    isBid: p.isBid,
    owner,
  };
  ctx.rest(p.marketId, p.version, p.pos, owner);
  return true;
}

// Modified: the same order at its new tick and amount, its fills paid.
function onModified(
  state: PoolState,
  packed: bigint,
  ctx: ReduceContext,
): boolean {
  const p = decodeMakerPacked(packed);
  const ver = versionOf(state, p.marketId, p.version);
  // a fully filled order modified: its Claimed, just before, ended it for a moment
  const order =
    ver.positions[p.pos] ?? ctx.endedOrder(p.marketId, p.version, p.pos);
  if (!order) throw new OloStateError(`Modified: no order at ${p.pos}`);
  ver.positions[p.pos] = {
    ...order,
    tick: p.tick,
    q: p.q,
    open: p.amount / 10n ** BigInt(p.q),
    filled: 0n,
    isBid: p.isBid,
  };
  return true;
}

function onCancelled(state: PoolState, packed: bigint): boolean {
  const p = decodeMakerPacked(packed);
  delete versionOf(state, p.marketId, p.version).positions[p.pos];
  return true;
}

// Claimed: the fills paid; an order with nothing open ends.
function onClaimed(
  state: PoolState,
  packed: bigint,
  ctx: ReduceContext,
): boolean {
  const p = decodeMakerPacked(packed);
  const ver = versionOf(state, p.marketId, p.version);
  const order = ver.positions[p.pos];
  if (order) ctx.end(p.marketId, p.version, p.pos, order);
  claimPosition(ver, p.pos);
  return true;
}

function claimPosition(ver: MarketVersion, pos: number) {
  const order = ver.positions[pos];
  if (!order) return;
  if (order.open === 0n) delete ver.positions[pos];
  else ver.positions[pos] = { ...order, filled: 0n };
}

// BatchUpdated: the event's word is the slot's main word after the call.
function onBatchUpdated(state: PoolState, ev: LogDescription): boolean {
  const packed: bigint = ev.args.packed.toBigInt();
  const slot = Number((packed >> 128n) & 0xffffn);
  const version = Number((packed >> 144n) & 0xffffn);
  const marketId = Number((packed >> 160n) & 0xffffffffn);
  const ver = versionOf(state, marketId, version);
  const word: bigint = ev.args.word.toBigInt();
  setSlotWord(ver, slotKey(ev.args.maker, slot), word);
  return true;
}

/** A slot's main word kept, or the slot dropped when no sub-order has open units. */
export function setSlotWord(ver: MarketVersion, key: string, word: bigint) {
  if (liveMask(word) === 0 || !slotHasOpen(word)) delete ver.slots[key];
  else ver.slots[key] = word;
}

// Take: each fill record takes units from its order (section 4.4, 5.2).
function onTake(state: PoolState, ev: LogDescription): boolean {
  const marketKey = BigInt(ev.args.marketKey.toString());
  const ver = versionOf(
    state,
    Number(marketKey >> 16n),
    Number(marketKey & 0xffffn),
  );
  const packed: bigint = ev.args.packed.toBigInt();
  const buy = (packed & 1n) === 1n;
  const count = Number(packed >> 8n);
  const fills = hexToBytes(ev.args.fills as string);
  let records = 0;
  let base = 0n;
  let at = 0;
  const need = (n: number) => {
    if (at + n > fills.length) throw new OloStateError('Take: fills cut short');
  };
  while (at < fills.length) {
    need(4);
    const kind = fills[at];
    const len = readUint(fills, at + 1, 3);
    at += 4;
    need(len);
    const end = at + len;
    if (kind === 0) {
      if (len % 9 !== 0) throw new OloStateError('Take: pool records');
      for (; at < end; at += 9) {
        const pos = readUint(fills, at, 4);
        const q = fills[at + 4];
        const units = BigInt(readUint(fills, at + 5, 4));
        const order = ver.positions[pos];
        if (
          !order ||
          order.isBid === buy ||
          order.q !== q ||
          units > order.open
        ) {
          throw new OloStateError(`Take: pool fill at ${pos}`);
        }
        // a filled order stays, its fills unclaimed, until a claim or cancel ends it
        ver.positions[pos] = {
          ...order,
          open: order.open - units,
          filled: order.filled + units,
        };
        base += units * 10n ** BigInt(q);
        records++;
      }
    } else if (kind === 1) {
      while (at < end) {
        if (at + 23 > end) throw new OloStateError('Take: batch group');
        const maker = '0x' + bytesToHex(fills.subarray(at, at + 20));
        const slot = readUint(fills, at + 20, 2);
        const n = fills[at + 22];
        at += 23;
        if (at + 6 * n > end) throw new OloStateError('Take: batch group');
        const key = slotKey(maker, slot);
        let word = ver.slots[key] ?? 0n;
        for (let r = 0; r < n; r++, at += 6) {
          const i = fills[at];
          const q = fills[at + 1];
          const units = BigInt(readUint(fills, at + 2, 4));
          const sub = i < 4 ? subOrder(word, i) : undefined;
          if (!sub || sub.isBid === buy || sub.q !== q || units > sub.open) {
            throw new OloStateError(`Take: batch fill at ${key}.${i}`);
          }
          word -= units << BigInt(2 + 61 * i + 31);
          base += units * 10n ** BigInt(q);
          records++;
        }
        setSlotWord(ver, key, word);
      }
    } else {
      throw new OloStateError(`Take: fills kind ${kind}`);
    }
  }
  if (records !== count || base !== ev.args.baseAmount.toBigInt()) {
    throw new OloStateError('Take: fills do not match the totals');
  }
  return true;
}

// Ops: a maker's multicall stream (section 3.2), applied op by op; its TAKE
// ops' own Take events came first and were applied as they came.
function onOps(
  state: PoolState,
  maker: string,
  opsHex: string,
  ctx: ReduceContext,
): boolean {
  const b = hexToBytes(opsHex);
  if (b.length < 1) throw new OloStateError('Ops: empty');
  const nM = b[0];
  let at = 1;
  if (at + 32 * nM > b.length) throw new OloStateError('Ops: header');
  const words: bigint[] = [];
  for (let i = 0; i < nM; i++, at += 32) {
    words.push(BigInt('0x' + bytesToHex(b.subarray(at, at + 32))));
  }
  const version = (c: number) => {
    const ver = c < nM ? versionOfWord(state, words[c]) : undefined;
    if (!ver) throw new OloStateError(`Ops: market index ${c}`);
    return ver;
  };
  const need = (n: number) => {
    if (at + n > b.length) throw new OloStateError('Ops: op cut short');
  };
  while (at < b.length) {
    const code = b[at];
    switch (code) {
      case 0x01: {
        // PLACE: c u8 | tick u32 | side u8 | amount u112 | pos u32
        need(25);
        const c = b[at + 1];
        const ver = version(c);
        const tick = readUint(b, at + 2, 4);
        const side = b[at + 6];
        const amount = readBig(b, at + 7, 14);
        const pos = readUint(b, at + 21, 4);
        const { units, q } = toUnits(amount);
        ver.positions[pos] = {
          tick,
          q,
          open: units,
          filled: 0n,
          isBid: (side & 1) === 1,
          owner: maker,
        };
        ctx.rest(Number(BigInt(ver.c) >> 224n), ver.version, pos, maker);
        at += 25;
        break;
      }
      case 0x02: {
        // CANCEL: c u8 | pos u32
        need(6);
        delete version(b[at + 1]).positions[readUint(b, at + 2, 4)];
        at += 6;
        break;
      }
      case 0x03:
        // CLAIM: the fills paid; an order with nothing open ends
        need(6);
        claimPosition(version(b[at + 1]), readUint(b, at + 2, 4));
        at += 6;
        break;
      case 0x04: {
        // MODIFY: c u8 | pos u32 | newTick u32 | newAmount u112
        need(24);
        const ver = version(b[at + 1]);
        const pos = readUint(b, at + 2, 4);
        const order = ver.positions[pos];
        const tick = readUint(b, at + 6, 4);
        const { units, q } = toUnits(readBig(b, at + 10, 14));
        // the side and owner are not in the stream: they are the live order's
        if (!order) throw new OloStateError(`Ops: MODIFY of position ${pos}`);
        ver.positions[pos] = { ...order, tick, q, open: units, filled: 0n };
        at += 24;
        break;
      }
      case 0x05:
      case 0x06:
        need(21); // DEPOSIT, WITHDRAW: balances only
        at += 21;
        break;
      case 0x07: {
        // TAKE: 29 bytes and its list (its length at bytes 27-28)
        need(29);
        at += 29 + readUint(b, at + 27, 2);
        break;
      }
      default:
        throw new OloStateError(`Ops: op code ${code}`);
    }
  }
  return true;
}

// ------------------------------------------------------- Flip to Make

// BrokerCreated: a genuine clone, followed from its creation.
function applyBrokerFactoryLog(
  state: PoolState,
  log: Readonly<Log>,
  ctx: ReduceContext,
): boolean {
  const ev = parse(brokerFactoryIface, log);
  if (ev?.name !== 'BrokerCreated') return false;
  const broker = lower(ev.args.broker as string);
  if (!state.clones[broker]) {
    state.clones[broker] = { paused: false, seats: {} };
    ctx.discovered.push(broker);
  }
  // a strategy `createWith` made for this clone before the clone was logged
  for (const strategy of ctx.orphans.get(broker) ?? []) {
    addStrategy(state, ctx, broker, strategy);
  }
  ctx.orphans.delete(broker);
  return true;
}

function addStrategy(
  state: PoolState,
  ctx: ReduceContext,
  broker: string,
  strategy: string,
) {
  if (state.strategies[strategy]) return;
  state.strategies[strategy] = {
    broker,
    enabled: false,
    minEligibleFilled: 0n,
    pairs: {},
  };
  ctx.discovered.push(strategy);
}

// StrategyCreated: a strategy counts only for a genuine clone (the factory
// accepts any contract claiming to be one). Its policy starts off; PolicySet
// sets it.
function applyStrategyFactoryLog(
  state: PoolState,
  log: Readonly<Log>,
  ctx: ReduceContext,
): boolean {
  const ev = parse(strategyFactoryIface, log);
  if (ev?.name !== 'StrategyCreated') return false;
  const broker = lower(ev.args.broker as string);
  const strategy = lower(ev.args.strategy as string);
  if (!state.clones[broker]) {
    // the clone's BrokerCreated may follow in this transaction (`createWith`)
    ctx.orphans.set(broker, [...(ctx.orphans.get(broker) ?? []), strategy]);
    return false;
  }
  if (state.strategies[strategy]) return false;
  addStrategy(state, ctx, broker, strategy);
  return true;
}

function applyStrategyLog(
  state: PoolState,
  strategy: string,
  log: Readonly<Log>,
  ctx: ReduceContext,
): boolean {
  const ev = parse(strategyIface, log);
  if (!ev) return false;
  const s = state.strategies[strategy];
  switch (ev.name) {
    case 'PolicySet': {
      const p = ev.args.policy;
      s.enabled = Boolean(p.enabled ?? p[0]);
      s.minEligibleFilled = BigInt((p.minEligibleFilled ?? p[1]).toString());
      return true;
    }
    case 'PairSet': {
      const pairId = Number(ev.args.pairId);
      const pair = decodePairWord(ev.args.pair.toBigInt());
      s.pairs[pairId] = pair;
      // a leg the strategy rested in this transaction is the pair's from now on
      bindIfRested(
        state,
        ctx,
        strategy,
        pairId,
        pair.marketId,
        pair.version,
        pair.bidPos,
        true,
        pair.bidTick,
      );
      bindIfRested(
        state,
        ctx,
        strategy,
        pairId,
        pair.marketId,
        pair.version,
        pair.askPos,
        false,
        pair.askTick,
      );
      return true;
    }
    case 'PairCancelled':
      delete s.pairs[Number(ev.args.pairId)];
      return true;
    case 'Flipped': {
      // leg: tick 0-25 | bid 26 | stored 27-138 | pos 144-175 | marketId 176-207 | version 208-223
      const leg: bigint = ev.args.leg.toBigInt();
      bindIfRested(
        state,
        ctx,
        strategy,
        Number(ev.args.pairId),
        Number((leg >> 176n) & M32),
        Number((leg >> 208n) & 0xffffn),
        Number((leg >> 144n) & M32),
        ((leg >> 26n) & 1n) === 1n,
        Number(leg & M26),
      );
      return true;
    }
    default:
      return false;
  }
}

/**
 * The strategy's record (`legPairOf`): a position where the clone's order rested
 * in this transaction, on the leg's side at its tick, binds to the pair (the
 * strategy writes it wherever it rests a leg: hosting, amending, a flip, a move).
 */
function bindIfRested(
  state: PoolState,
  ctx: ReduceContext,
  strategy: string,
  pairId: number,
  marketId: number,
  version: number,
  pos: number,
  isBid: boolean,
  tick: number,
) {
  const broker = state.strategies[strategy].broker;
  const owner = ctx.takeRested(marketId, version, pos);
  if (owner === undefined) return;
  const order = state.markets[marketId]?.versions[version]?.positions[pos];
  if (
    owner === broker &&
    order &&
    order.owner === broker &&
    order.isBid === isBid &&
    order.tick === tick
  ) {
    state.bindings[bindingKey(strategy, marketId, version, pos)] = pairId;
  } else {
    // not this leg: the position stays available to a later log of the transaction
    ctx.rest(marketId, version, pos, owner);
  }
}

function applyCloneLog(
  state: PoolState,
  clone: string,
  log: Readonly<Log>,
): boolean {
  const ev = parse(brokerIface, log);
  if (!ev) return false;
  const c = state.clones[clone];
  const who = ev.args.who ? lower(ev.args.who as string) : '';
  switch (ev.name) {
    case 'PausedSet':
      c.paused = Boolean(ev.args.paused);
      return true;
    case 'DelegateAdded':
      c.seats[who] = decodeSeatWord(ev.args.seat.toBigInt());
      return true;
    case 'DelegateUpdated': {
      const seat = c.seats[who];
      if (!seat) return false;
      c.seats[who] = {
        ...seat,
        allMarkets: Boolean(ev.args.allMarkets),
        actions: Number(ev.args.actions),
        expiry: Number(ev.args.expiry),
      };
      return true;
    }
    case 'DelegateRetired': {
      const seat = c.seats[who];
      if (!seat || seat.generation !== BigInt(ev.args.generation.toString()))
        return false;
      c.seats[who] = { ...seat, retired: true };
      return true;
    }
    case 'MarketPermission': {
      const seat = c.seats[who];
      if (!seat || seat.generation !== BigInt(ev.args.generation.toString()))
        return false;
      c.seats[who] = {
        ...seat,
        markets: {
          ...seat.markets,
          [Number(ev.args.marketId)]: Boolean(ev.args.allowed),
        },
      };
      return true;
    }
    default:
      return false;
  }
}

// ------------------------------------------------------------------ bytes

export function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  return Uint8Array.from(Buffer.from(h, 'hex'));
}

const bytesToHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

function readUint(b: Uint8Array, at: number, n: number): number {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[at + i];
  return v;
}

function readBig(b: Uint8Array, at: number, n: number): bigint {
  let v = 0n;
  for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(b[at + i]);
  return v;
}
