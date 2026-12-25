// The cold-start package: the book's state at a finalized block, published by
// Open Limit Order so that an integrator starts from it and replays only the
// logs after it instead of every log since the book's deployment.
//
// The package holds raw on-chain words only (`orderWord`, `batchOf`, the
// config words), which the integrator decodes itself and checks against the
// chain once the logs after the package are applied (OloBookEventPool's chain
// check): a word that differs from the chain is the chain's; a market the
// package lacks fails the market count check and the integrator falls back to
// the full replay. What the chain cannot show is an order the package leaves
// out (positions cannot be listed on chain): such an order is missing
// liquidity until the state is rebuilt, never a wrong fill.
import { Market, PoolState } from './types';
import {
  decodeConfig,
  decodePositionWord,
  keyOf,
  setSlotWord,
  slotKey,
  toWordHex,
  emptyState,
  decodePairWord,
  bindingKey,
} from './book-state';

export const COLD_START_SCHEMA_VERSION = 1;

export type ColdStartPackage = {
  schemaVersion: number;
  chainId: number;
  /** The book's address. */
  book: string;
  /** The state after every log of this block; a finalized block. */
  block: number;
  blockHash: string;
  markets: {
    marketId: number;
    base: string;
    quote: string;
    currentVersion: number;
    /** Every version the market has had, the current one included. */
    versions: { version: number; config: string }[];
  }[];
  /** Every live position (open or filled units): its raw `orderWord(C, pos)`. */
  positions: { marketId: number; version: number; pos: number; word: string }[];
  /** Every slot with a live sub-order: its raw `batchOf(C, maker, slot)` words. */
  slots: {
    marketId: number;
    version: number;
    maker: string;
    slot: number;
    word: string;
    set: string;
  }[];
  /** Every clone the BrokerFactory made (BrokerCreated), with its pause. */
  brokers: { broker: string; paused: boolean }[];
  /** Every FlipStrategy of such a clone (StrategyCreated): its policy, its seat on the clone, its live pairs. */
  strategies: {
    strategy: string;
    broker: string;
    policy: { enabled: boolean; minEligibleFilled: string };
    /** `delegateOf(strategy)` on the clone, and the markets it allows (`marketAllowed`) when not allMarkets. */
    seat: {
      /** Unix seconds, a decimal string (a seat that never expires holds 2^64 - 1). */
      expiry: string;
      generation: string;
      actions: number;
      active: boolean;
      allMarkets: boolean;
      markets: number[];
    };
    pairs: {
      pairId: number;
      /** The pair as PairSet logs it: positions, ticks, market and version. */
      pair: string;
      /** `legPairOf(C, pos)` at the pair's bid and ask positions. */
      legs: {
        bid: { bound: boolean; pairId: number };
        ask: { bound: boolean; pairId: number };
      };
    }[];
  }[];
};

export class ColdStartError extends Error {}

const isAddress = (a: unknown): a is string =>
  typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
const isWord = (w: unknown): w is string =>
  typeof w === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(w);
/** A uint64 given as a decimal string (or a safe integer). */
const isUint64 = (v: unknown) =>
  (typeof v === 'string' && /^[0-9]{1,20}$/.test(v) && BigInt(v) < 1n << 64n) ||
  (Number.isSafeInteger(v) && (v as number) >= 0);
const isUint = (n: unknown, bits: number): n is number =>
  Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) < 2 ** bits;

/**
 * The package as the reducer's state, after its own consistency checks (the
 * chain's are the pool's). Throws ColdStartError for a package that is not
 * this book's, or whose words do not hang together.
 */
export function stateFromColdStart(
  pkg: ColdStartPackage,
  expect: { chainId: number; book: string; startBlock: number },
): PoolState {
  const fail = (why: string): never => {
    throw new ColdStartError(`cold-start package: ${why}`);
  };
  if (!pkg || typeof pkg !== 'object') fail('not an object');
  if (pkg.schemaVersion !== COLD_START_SCHEMA_VERSION) {
    fail(`schema version ${pkg.schemaVersion}`);
  }
  if (pkg.chainId !== expect.chainId) fail(`chain ${pkg.chainId}`);
  if (
    !isAddress(pkg.book) ||
    pkg.book.toLowerCase() !== expect.book.toLowerCase()
  ) {
    fail(`book ${pkg.book}`);
  }
  if (!isUint(pkg.block, 53) || pkg.block < expect.startBlock) {
    fail(`block ${pkg.block}`);
  }
  if (
    typeof pkg.blockHash !== 'string' ||
    !/^0x[0-9a-fA-F]{64}$/.test(pkg.blockHash)
  ) {
    fail('block hash');
  }
  if (
    !Array.isArray(pkg.markets) ||
    !Array.isArray(pkg.positions) ||
    !Array.isArray(pkg.slots)
  ) {
    fail('markets, positions or slots missing');
  }
  if (!Array.isArray(pkg.brokers) || !Array.isArray(pkg.strategies)) {
    fail('brokers or strategies missing');
  }

  const state = emptyState();
  for (const m of pkg.markets) {
    if (!isUint(m.marketId, 32) || m.marketId === 0)
      fail(`market id ${m.marketId}`);
    if (state.markets[m.marketId]) fail(`market ${m.marketId} twice`);
    if (!isAddress(m.base) || !isAddress(m.quote))
      fail(`market ${m.marketId} tokens`);
    if (!Array.isArray(m.versions) || m.versions.length === 0) {
      fail(`market ${m.marketId} versions`);
    }
    const market: Market = {
      marketId: m.marketId,
      base: m.base.toLowerCase(),
      quote: m.quote.toLowerCase(),
      minQuote: 0n,
      proprietary: false,
      currentVersion: m.currentVersion,
      versions: {},
    };
    let key: bigint | undefined;
    for (const v of m.versions) {
      if (!isWord(v.config)) fail(`market ${m.marketId} config`);
      const c = BigInt(v.config);
      const cfg = decodeConfig(c);
      // a version's C names its market and version; every version shares K
      if (
        cfg.marketId !== m.marketId ||
        cfg.version !== v.version ||
        cfg.version === 0
      ) {
        fail(`market ${m.marketId} version ${v.version} config`);
      }
      if (key !== undefined && keyOf(c) !== key)
        fail(`market ${m.marketId} keys differ`);
      key = keyOf(c);
      if (market.versions[v.version])
        fail(`market ${m.marketId} version ${v.version} twice`);
      market.proprietary = cfg.proprietary;
      market.minQuote = cfg.minQuote;
      market.versions[v.version] = {
        version: v.version,
        c: toWordHex(c),
        feePpm: cfg.feePpm,
        positions: {},
        slots: {},
      };
    }
    // versions run 1 .. current with none missing
    for (let v = 1; v <= m.currentVersion; v++) {
      if (!market.versions[v]) fail(`market ${m.marketId} lacks version ${v}`);
    }
    if (Object.keys(market.versions).length !== m.currentVersion) {
      fail(`market ${m.marketId} versions past the current one`);
    }
    state.markets[m.marketId] = market;
  }

  const versionOf = (marketId: number, version: number) =>
    state.markets[marketId]?.versions[version] ??
    fail(`unknown version ${marketId}.${version}`);

  for (const p of pkg.positions) {
    const ver = versionOf(p.marketId, p.version);
    if (!isUint(p.pos, 32) || !isWord(p.word))
      fail(`position ${p.marketId}.${p.version}.${p.pos}`);
    if (ver.positions[p.pos])
      fail(`position ${p.marketId}.${p.version}.${p.pos} twice`);
    const order = decodePositionWord(BigInt(p.word));
    if (order) ver.positions[p.pos] = order;
  }
  for (const s of pkg.slots) {
    const ver = versionOf(s.marketId, s.version);
    if (!isAddress(s.maker) || !isUint(s.slot, 16) || !isWord(s.word)) {
      fail(`slot ${s.marketId}.${s.version}.${s.maker}.${s.slot}`);
    }
    const key = slotKey(s.maker, s.slot);
    if (ver.slots[key] !== undefined) fail(`slot ${key} twice`);
    setSlotWord(ver, key, BigInt(s.word));
  }

  for (const b of pkg.brokers) {
    if (!isAddress(b.broker)) fail(`broker ${b.broker}`);
    const broker = b.broker.toLowerCase();
    if (state.clones[broker]) fail(`broker ${broker} twice`);
    state.clones[broker] = { paused: Boolean(b.paused), seats: {} };
  }
  for (const s of pkg.strategies) {
    if (!isAddress(s.strategy) || !isAddress(s.broker)) {
      fail(`strategy ${s.strategy}`);
    }
    const strategy = s.strategy.toLowerCase();
    const broker = s.broker.toLowerCase();
    const clone =
      state.clones[broker] ?? fail(`strategy ${strategy}: broker not genuine`);
    if (state.strategies[strategy]) fail(`strategy ${strategy} twice`);
    const seat = s.seat;
    if (
      !seat ||
      !isUint64(seat.expiry) ||
      !isUint(seat.actions, 16) ||
      !Array.isArray(seat.markets)
    ) {
      fail(`strategy ${strategy} seat`);
    }
    clone.seats[strategy] = {
      expiry: Number(seat.expiry),
      generation: BigInt(seat.generation),
      actions: seat.actions,
      allMarkets: Boolean(seat.allMarkets),
      retired: !seat.active,
      markets: Object.fromEntries(seat.markets.map(m => [m, true])),
    };
    const pairs: PoolState['strategies'][string]['pairs'] = {};
    for (const p of s.pairs ?? fail(`strategy ${strategy} pairs`)) {
      if (!isUint(p.pairId, 32) || !isWord(p.pair))
        fail(`strategy ${strategy} pair`);
      if (pairs[p.pairId]) fail(`strategy ${strategy} pair ${p.pairId} twice`);
      const pair = decodePairWord(BigInt(p.pair));
      versionOf(pair.marketId, pair.version);
      pairs[p.pairId] = pair;
      for (const [pos, leg] of [
        [pair.bidPos, p.legs?.bid],
        [pair.askPos, p.legs?.ask],
      ] as const) {
        if (!leg) fail(`strategy ${strategy} pair ${p.pairId} legs`);
        if (leg!.bound) {
          state.bindings[
            bindingKey(strategy, pair.marketId, pair.version, pos)
          ] = leg!.pairId;
        }
      }
    }
    state.strategies[strategy] = {
      broker,
      enabled: Boolean(s.policy?.enabled),
      minEligibleFilled: BigInt(s.policy?.minEligibleFilled ?? 0),
      pairs,
    };
  }
  return state;
}

/** The package's URL for a chain: `{chainId}` in the template is the chain's id. */
export const coldStartUrl = (template: string, chainId: number) =>
  template.replace('{chainId}', String(chainId));
