import { DexParams } from './types';
import { DexConfigMap } from '../../types';
import { Network } from '../../constants';

export const LiquistateConfig: DexConfigMap<DexParams> = {
  Liquistate: {
    [Network.MAINNET]: {
      factory: '0xaf1246c94e9ccd2677037fad5c890968c1473aa0',
      minCurveAgeSec: 60,
    },
  },
};

export const BPS_DENOM = 10_000n;

// Measured on a mainnet fork (see PR notes). A buy that crosses the
// graduation market cap also opens the Uniswap v4 pool in the same call.
export const LIQUISTATE_GAS_COST_BUY = 135_000;
export const LIQUISTATE_GAS_COST_SELL = 120_000;
