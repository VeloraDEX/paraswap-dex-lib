import { DeepReadonly } from 'ts-essentials';
import {
  BoltError,
  BoltErrorCode,
  BoltSimulator,
  Snapshot,
} from '@bolt-liquidity-hq/bolt-sdk';
import { Address } from '../../types';
import { BoltLiquidityState } from './types';

type Quote = (pool: Address, quoteToken: Address, quoteIn: bigint) => bigint;

export const pairKey = (base: Address, quote: Address): string =>
  `${base}_${quote}`;

// The errors of a swap the contracts would revert; any other is a bug here
const SWAP_REVERTS = new Set<BoltErrorCode>([
  'QuoteNotSupported',
  'ZeroAmount',
  'PriceNotFound',
  'PriceStale',
  'InsufficientBase',
  'InsufficientOutput',
  'PoolFeeConfigNotFound',
  'ExposureNotFound',
  'FeesExceedBaseValue',
  'Overflow',
]);

const fromPairKey = (key: string) => {
  const [base, quote] = key.split('_');
  return { base, quote };
};

const toSnapshot = (state: DeepReadonly<BoltLiquidityState>): Snapshot => ({
  pools: Object.entries(state.pools).map(([pool, poolState]) => ({
    pool,
    baseToken: poolState.baseToken,
    baseReserve: poolState.baseReserve,
    baseDeposited: poolState.baseDeposited,
    quoteTokens: [...poolState.quoteTokens],
  })),
  prices: Object.entries(state.prices).map(([key, price]) => ({
    ...fromPairKey(key),
    ...price,
  })),
  feeConfigs: Object.entries(state.feeConfigs).map(([key, config]) => {
    const { base: pool, quote } = fromPairKey(key);
    return { pool, quote, config };
  }),
  exposures: Object.entries(state.exposures).map(([key, entry]) => ({
    ...fromPairKey(key),
    ...entry,
  })),
});

// Runs `use` with a quote of LiquidityPool.simulateSwap without a fee
// discount: the base tokens out, or 0 where the swap would revert
export function withQuote<T>(
  state: DeepReadonly<BoltLiquidityState>,
  nowMs: number,
  use: (quote: Quote) => T,
): T {
  const simulator = new BoltSimulator(toSnapshot(state));
  // Rounded up, so a price that has already expired is never quoted
  const timestampS = BigInt(Math.ceil(nowMs / 1000));
  try {
    return use((pool, quoteToken, quoteIn) => {
      try {
        return simulator.simulateSwap({ pool, quoteToken, quoteIn, timestampS })
          .baseOut;
      } catch (e) {
        if (SWAP_REVERTS.has((e as BoltError).code)) return 0n;
        throw e;
      }
    });
  } finally {
    simulator.free();
  }
}
