import type { FeeConfig } from '@bolt-liquidity-hq/bolt-sdk';
import { Address } from '../../types';

export type PriceData = {
  bid: bigint;
  ask: bigint;
  expiryTimeMs: bigint;
};

export type ExposureEntry = {
  swapExposure: bigint;
  hedgedExposure: bigint;
};

export type PoolState = {
  baseToken: Address;
  oracle: Address;
  swapFees: Address;
  quoteTokens: Address[];
  baseReserve: bigint;
  baseDeposited: bigint;
  routerBlacklisted: boolean;
};

export type BoltLiquidityState = {
  // Keyed by `pairKey(base, quote)` in the orientation the oracle stores
  prices: Record<string, PriceData>;
  // Keyed by `pairKey(base, quote)` in the orientation the inventory feeder posted
  exposures: Record<string, ExposureEntry>;
  // Keyed by `pairKey(pool, quote)`: every fee config SwapFees has for the
  // pools of the config, also for quote tokens a pool does not list
  feeConfigs: Record<string, FeeConfig>;
  pools: Record<Address, PoolState>;
};

export type BoltLiquidityData = {
  pool: Address;
};

export type DexParams = {
  oracle: Address;
  swapFees: Address;
  router: Address;
  pools: Address[];
};
