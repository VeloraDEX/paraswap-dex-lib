import { Address } from '../../types';

// A pool order (one position of one market version), as pricing needs it.
export type PoolOrder = {
  tick: number;
  q: number;
  /** Open units of 10^q base wei. */
  open: bigint;
  isBid: boolean;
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
  /** Listed by `listMarketQuoteProprietary`: takers may be refused by the market's policy. */
  proprietary: boolean;
  currentVersion: number;
  versions: Record<string, MarketVersion>;
};

// The event subscriber's state: every market of the book and the orders of
// each of its versions.
export type PoolState = {
  markets: Record<string, Market>;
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
};
