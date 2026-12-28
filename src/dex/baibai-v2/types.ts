import { Address } from '../../types';

export type DexParams = {
  router: Address;
  bases: Address[];
  executionLagBlocks?: number;
  assumedTipWei?: bigint;
};

export type BaibaiV2Data = { vault: Address; base: Address };

export type Pool = BaibaiV2Data & { id: string; quote: Address };

export type PairConfig = {
  quoteStore: Address;
  refSqrtX96: bigint;
  refEpoch: bigint;
  bandPpm: bigint;
  offsetStepPpb: bigint;
  lot: bigint;
  ageStepPips: bigint;
  ageSlopePipsPerBlock: bigint;
  protocolFeePips: bigint;
  baseDecimals: number;
  quoteDecimals: number;
  listed: boolean;
  paused: boolean;
  minCliffBlocks: bigint;
  maxAgeBlocks: bigint;
  priorityTipFloorMwei: bigint;
  priorityPipsPerMwei: bigint;
  priorityCapPips: bigint;
  pricer?: Address;
  pricerVersion?: bigint;
};

export type TokenState = {
  cumAtoms: bigint;
  protocolFeesOwed: bigint;
  bucketAvail: bigint;
  bucketCap: bigint;
  refillRatePerSec: bigint;
  lastRefillTs: bigint;
};

export type PairState = {
  config: PairConfig;
  baseState: TokenState;
  quoteState: TokenState;
  word: bigint;
  freeBaseBalance: bigint;
  freeQuoteBalance: bigint;
  b20Paused: boolean;
};
