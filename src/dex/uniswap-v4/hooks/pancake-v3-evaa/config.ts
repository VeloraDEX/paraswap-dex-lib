import { SubgraphConnectorPool } from '../../types';
import { toId } from '../../utils';

export const PANCAKE_V3_EVAA_HOOK =
  '0xda546ccfe17c5f825e26b9797b4a02177d6d2888';
export const BSC_STATE_VIEW = '0xd13dd3d6e93f276fafc9db9e6bb47c1180aee0c4';

const USDT = {
  address: '0x55d398326f99059ff775485246999027b3197955',
  decimals: '18',
};
const EVAA = {
  address: '0xaa036928c9c0df07d525b55ea8ee690bb5a628c1',
  decimals: '18',
};

type TokenConfig = { address: string; decimals: string };

// PancakeV3Aggregator fixes canonical PoolKeys with static external pool fee and tickSpacing.
const POOL_SPECS: readonly (readonly [
  TokenConfig,
  TokenConfig,
  string,
  number,
])[] = [[USDT, EVAA, '100', 1]];

export const PANCAKE_V3_EVAA_POOLS: readonly SubgraphConnectorPool[] =
  POOL_SPECS.map(([token0, token1, fee, tickSpacing]) => {
    const key = {
      currency0: token0.address,
      currency1: token1.address,
      fee,
      tickSpacing,
      hooks: PANCAKE_V3_EVAA_HOOK,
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
