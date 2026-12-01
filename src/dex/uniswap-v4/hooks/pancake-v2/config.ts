import { SubgraphConnectorPool } from '../../types';
import { toId } from '../../utils';

export const PANCAKE_V2_HOOK = '0x3f9d7e91f1883058b44287c9c2d3ec0009982888';
export const BSC_STATE_VIEW = '0xd13dd3d6e93f276fafc9db9e6bb47c1180aee0c4';

const USDT = {
  address: '0x55d398326f99059ff775485246999027b3197955',
  decimals: '18',
};
const SKYAI = {
  address: '0x92aa03137385f18539301349dcfc9ebc923ffb10',
  decimals: '18',
};
const EVAA = {
  address: '0xaa036928c9c0df07d525b55ea8ee690bb5a628c1',
  decimals: '18',
};
const WBNB = {
  address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  decimals: '18',
};

// UniswapV2FeeAggregator.poolIdToExternalPair fixes these keys at deployment.
export const PANCAKE_V2_POOLS: readonly SubgraphConnectorPool[] = [
  [USDT, EVAA],
  [USDT, WBNB],
  [SKYAI, WBNB],
].map(([token0, token1]) => {
  const key = {
    currency0: token0.address,
    currency1: token1.address,
    fee: '8388608', // dynamic fee flag
    tickSpacing: 1,
    hooks: PANCAKE_V2_HOOK,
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
