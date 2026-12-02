import { SubgraphConnectorPool } from '../../types';
import { toId } from '../../utils';

export const RAMSES_V2_POLYGON_HOOK =
  '0x2dad63977eb7f223445f2bf52f0b506999e92888';
export const POLYGON_STATE_VIEW = '0x5ea1bd7974c8a611cbab0bdcafcb1d9cc9b3ba5a';

const USDCE = {
  address: '0x2791bca1f2de4661ed88a30c99a7a9449aa84174',
  decimals: '6',
};
const USDC = {
  address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
  decimals: '6',
};

type TokenConfig = { address: string; decimals: string };

// Ramses CL V2 aggregator hook fixes this canonical PoolKey at deployment.
const POOL_SPECS: readonly (readonly [TokenConfig, TokenConfig, number])[] = [
  [USDCE, USDC, 1],
];

export const RAMSES_V2_POLYGON_POOLS: readonly SubgraphConnectorPool[] =
  POOL_SPECS.map(([token0, token1, tickSpacing]) => {
    const key = {
      currency0: token0.address,
      currency1: token1.address,
      fee: '8388608', // dynamic fee flag
      tickSpacing,
      hooks: RAMSES_V2_POLYGON_HOOK,
    };
    return {
      id: toId(key),
      token0,
      token1,
      fee: key.fee,
      tickSpacing: key.tickSpacing.toString(),
      hooks: key.hooks,
      volumeUSD: '0',
    };
  });
