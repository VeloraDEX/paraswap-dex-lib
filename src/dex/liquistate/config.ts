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
// opens the Uniswap v4 pool in the same call and used 778,714. Each buy
// amount is quoted with the plain figure unless it can reach graduation.
export const LIQUISTATE_GAS_COST_BUY = 160_000;
export const LIQUISTATE_GAS_COST_BUY_GRADUATING = 800_000;
// Oracle prices are refreshed in the background; if the last good read is
// older than this, buys fall back to the graduating-buy gas.
export const LIQUISTATE_ORACLE_REFRESH_MS = 60_000;
export const LIQUISTATE_ORACLE_MAX_AGE_MS = 10 * 60_000;
// Quote USD price is inflated by this margin when checking graduation, to
// cover oracle moves between refreshes.
export const LIQUISTATE_ORACLE_MARGIN_BPS = 500;
export const LIQUISTATE_GAS_COST_SELL = 120_000;
