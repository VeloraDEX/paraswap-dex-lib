import { Address } from '../../types';

// A pool order (one position of one market version), as pricing needs it.
export type PoolOrder = {
  tick: number;
  q: number;
  /** Open units of 10^q base wei. */
  open: bigint;
  /** Filled units not yet claimed (a Flip to Make leg's fills wait here to be flipped). */
  filled: bigint;
  isBid: boolean;
  /** The order's owner, lowercase. */
  owner: Address;
};

export type MarketVersion = {
  version: number;
  /** The version's config word C, as a 0x-prefixed 32-byte hex string. */
  c: string;
  feePpm: number;
  /** pos -> order: live orders (open units, or fills not yet claimed). */
  positions: Record<string, PoolOrder>;
  /** `${maker}_${slot}` (maker lowercase) -> the slot's main word, slots with a live sub-order only. */
  slots: Record<string, bigint>;
};

export type Market = {
  marketId: number;
  /** Lowercase token addresses. */
  base: Address;
  quote: Address;
  /** The least a resting order is worth at its tick, quote wei. */
  minQuote: bigint;
  /** Listed by `listMarketQuoteProprietary`: takers may be refused by the market's policy. */
  proprietary: boolean;
  currentVersion: number;
  versions: Record<string, MarketVersion>;
};

// A delegate's seat on a Broker clone (the strategy's seat is what a flip runs under).
export type Seat = {
  generation: bigint;
  /** Unix seconds; the seat acts while the block's time is below it. */
  expiry: number;
  /** place 1, amend 2, cancel 4, claim 8, take 16, take-and-rest 32. */
  actions: number;
  allMarkets: boolean;
  retired: boolean;
  /** marketId -> allowed, for this generation (read when not allMarkets). */
  markets: Record<string, boolean>;
};

// A Broker clone made by the BrokerFactory (only those hold genuine strategies).
export type Clone = {
  paused: boolean;
  /** delegate (lowercase) -> its seat. */
  seats: Record<Address, Seat>;
};

// A Flip to Make pair, as its strategy's PairSet logged it.
export type FlipPair = {
  marketId: number;
  version: number;
  bidPos: number;
  askPos: number;
  bidTick: number;
  askTick: number;
};

export type Strategy = {
  /** The clone the strategy trades for (lowercase). */
  broker: Address;
  enabled: boolean;
  minEligibleFilled: bigint;
  /** pairId -> live pair. */
  pairs: Record<string, FlipPair>;
};

// The event subscriber's state: every market of the book and the orders of
// each of its versions; the Flip to Make clones, strategies, pairs and the
// strategies' records of which pair each leg position belongs to.
export type PoolState = {
  markets: Record<string, Market>;
  /** genuine clone (lowercase) -> its pause and seats. */
  clones: Record<Address, Clone>;
  /** strategy of a genuine clone (lowercase) -> its policy and pairs. */
  strategies: Record<Address, Strategy>;
  /** `${strategy}_${marketId}_${version}_${pos}` -> the pair whose leg last rested there (`legPairOf`). */
  bindings: Record<string, number>;
};

/** A flip a take's hop runs before its take (OloRouter FLIPS hop). */
export type FlipCall = {
  strategy: Address;
  pairId: number;
  /** The pair's version's tag (its C's bits 174-223), 0 for the hop's own version; hex. */
  tag: string;
  probes: number;
  /** The index in the take's listed orders of the pool entry naming the leg the flip grows. */
  entry: number;
};

// What the pricing returns for one (market, version) and the transaction
// builder reads back.
export type OloBookData = {
  marketId: number;
  version: number;
  /** The version's config word C (hex). */
  c: string;
  /** true: the take buys base (pays quote, quote mode); false: it sells base (base mode). */
  buy: boolean;
  /** The take list built at pricing time for the largest amount, with backups (hex). */
  list: string;
  /**
   * Pending flips the take needs, run before it by a router FLIPS hop (swapRoute);
   * none: a plain swap. `entry` is then the byte offset of the leg's pool entry in `list`.
   */
  flips?: FlipCall[];
};

export type DexParams = {
  book: Address;
  router: Address;
  /** The block of the book's deployment: the log replay starts there. */
  startBlock: number;
  /** The widest eth_getLogs range the replay asks for. */
  logsBlockRange: number;
  /**
   * The cold-start package's URL (`{chainId}` is replaced by the chain's id);
   * none: every cold start replays from the deployment block.
   */
  coldStartUrl?: string;
  /** Flip to Make: the factories whose clones' strategies hold pairs. */
  brokerFactory: Address;
  flipStrategyFactory: Address;
};
