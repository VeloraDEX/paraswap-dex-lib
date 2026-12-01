import { SubgraphConnectorPool } from '../../types';
import { toId } from '../../utils';

export const PANCAKE_V3_HOOK = '0x57c70df2c70dc61e6595b965a10c731fa2c32888';
export const BSC_STATE_VIEW = '0xd13dd3d6e93f276fafc9db9e6bb47c1180aee0c4';

const USDT = {
  address: '0x55d398326f99059ff775485246999027b3197955',
  decimals: '18',
};
const USDC = {
  address: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
  decimals: '18',
};
const WBNB = {
  address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  decimals: '18',
};
const MYX = {
  address: '0xd82544bf0dfe8385ef8fa34d67e6e4940cc63e16',
  decimals: '18',
};
const BLUAI = {
  address: '0xed9ae3def8d6f052971bb8b6d1975ff267cf9aad',
  decimals: '18',
};
const ETH = {
  address: '0x2170ed0880ac9a755fd29b2688956bd959f933f8',
  decimals: '18',
};
const CAKE = {
  address: '0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82',
  decimals: '18',
};
const XRP = {
  address: '0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe',
  decimals: '18',
};
const BTCB = {
  address: '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c',
  decimals: '18',
};
const ZEC = {
  address: '0x1ba42e5193dfa8b03d15dd1b86a3113bbbef8eeb',
  decimals: '18',
};
const DOGE = {
  address: '0xba2ae424d960c26247dd6c32edc70b295c744c43',
  decimals: '8',
};
const USDA = {
  address: '0x17eafd08994305d8ace37efb82f1523177ec70ee',
  decimals: '18',
};
const GBT = {
  address: '0x75aca4cd6cce40238142296391fa0ce68a373f78',
  decimals: '18',
};

type TokenConfig = { address: string; decimals: string };

// PancakeV3FeeAggregator fixes these canonical PoolKeys at deployment.
const POOL_SPECS: readonly (readonly [TokenConfig, TokenConfig, number])[] = [
  [USDT, USDC, 10],
  [WBNB, MYX, 1],
  [USDT, BLUAI, 1],
  [ETH, USDT, 10],
  [CAKE, WBNB, 10],
  [XRP, BTCB, 10],
  [ZEC, USDT, 50],
  [BTCB, DOGE, 10],
  [USDA, GBT, 1],
];

export const PANCAKE_V3_POOLS: readonly SubgraphConnectorPool[] =
  POOL_SPECS.map(([token0, token1, tickSpacing]) => {
    const key = {
      currency0: token0.address,
      currency1: token1.address,
      fee: '8388608', // dynamic fee flag
      tickSpacing,
      hooks: PANCAKE_V3_HOOK,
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
