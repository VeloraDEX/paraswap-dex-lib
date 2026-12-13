import type { DexConfigMap, AdapterMappings } from '../../types';
import { Network, SwapSide } from '../../constants';
import type { DexParams } from './types';

// The FloorAmm proxy has ONE CREATE2 address on every chain; `deployBlock` is its deploy block on each network, where
// `initializePricing` starts reading `LaunchCreated` logs.
const FLOOR_AMM = '0xF10000bd05c2C01793C6d55F027346469683d225';

export const FloorAmmConfig: DexConfigMap<DexParams> = {
  FloorAmm: {
    [Network.MAINNET]: {
      floorAmm: FLOOR_AMM,
      maxLaunches: 2_000,
      deployBlock: 26_327_910,
    },
    [Network.BASE]: {
      floorAmm: FLOOR_AMM,
      maxLaunches: 2_000,
      deployBlock: 53_421_827,
    },
    [Network.BSC]: {
      floorAmm: FLOOR_AMM,
      maxLaunches: 2_000,
      deployBlock: 131_270_813,
    },
    [Network.ARBITRUM]: {
      floorAmm: FLOOR_AMM,
      maxLaunches: 2_000,
      deployBlock: 520_655_168,
    },
  },
};

/** v6 routes through `getDexParam` (no adapter contract). */
export const Adapters: Record<number, AdapterMappings> = {
  [Network.MAINNET]: { [SwapSide.SELL]: [] },
};
