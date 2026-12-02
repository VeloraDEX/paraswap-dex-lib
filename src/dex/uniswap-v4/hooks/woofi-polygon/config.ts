import { SubgraphConnectorPool } from '../../types';

export const WOOFI_POLYGON_HOOK = '0xf6e170d6ea82c005e90c101e65a57784be072888';
export const POLYGON_STATE_VIEW = '0x5ea1bd7974c8a611cbab0bdcafcb1d9cc9b3ba5a';

const DYNAMIC_FEE_FLAG = '8388608';
const TICK_SPACING = '1';

const USDC = {
  address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
  decimals: '6',
};
const WETH = {
  address: '0x7ceb23fd6bc0add59e62ac25578270cff1b9f619',
  decimals: '18',
};
const USDT0 = {
  address: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f',
  decimals: '6',
};
const USDCE = {
  address: '0x2791bca1f2de4661ed88a30c99a7a9449aa84174',
  decimals: '6',
};
const WBTC = {
  address: '0x1bfd67037b42cf73acf2047067bd4f2c47d9bfd6',
  decimals: '8',
};

export const WOOFI_POLYGON_POOLS: readonly SubgraphConnectorPool[] = [
  {
    id: '0xba987bbae7a2cd6cdf295d77484723caf01607c85e8c8fe180dca5df71a75e13',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_POLYGON_HOOK,
    volumeUSD: '0',
    token0: WETH,
    token1: USDT0,
  },
  {
    id: '0x1c86c45002c11cbcfccfa1b024aef75c04d1a5ea58b9625efdeb4e3fabedab05',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_POLYGON_HOOK,
    volumeUSD: '0',
    token0: USDC,
    token1: WETH,
  },
  {
    id: '0x6eb1a4147ab44476d75f4fbd86264b246ad7445132315f3109d00a5b24429867',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_POLYGON_HOOK,
    volumeUSD: '0',
    token0: USDCE,
    token1: WETH,
  },
  {
    id: '0x2aaa17b545adf03eaf606fbbad534aefd5a3ec2612e958c9f4316acbd265cfc8',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_POLYGON_HOOK,
    volumeUSD: '0',
    token0: WBTC,
    token1: USDC,
  },
];

export const WOOFI_POLYGON_TOKENS: readonly string[] = [
  USDC.address,
  WETH.address,
  USDT0.address,
  USDCE.address,
  WBTC.address,
];
