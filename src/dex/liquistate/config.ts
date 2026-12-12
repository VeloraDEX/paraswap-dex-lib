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

// Measured on a mainnet fork, including the 21k base cost. A plain buy
// used 159,579 gas; a buy that crosses the graduation market cap also
// opens the Uniswap v4 pool in the same call and used 778,714. Any buy
// can be the graduating one, so buys are quoted with the higher figure.
export const LIQUISTATE_GAS_COST_BUY = 800_000;
export const LIQUISTATE_GAS_COST_SELL = 120_000;
