import { SubgraphConnectorPool } from '../../types';

export const WOOFI_OPTIMISM_HOOK = '0x41ef917128875f75da696a31654440d05d322888';
export const OPTIMISM_STATE_VIEW = '0xc18a3169788f4f75a170290584eca6395c75ecdb';

const DYNAMIC_FEE_FLAG = '8388608';
const TICK_SPACING = '1';

const USDC = {
  address: '0x0b2c639c533813f4aa9d7837caf62653d097ff85',
  decimals: '6',
};
const WETH = {
  address: '0x4200000000000000000000000000000000000006',
  decimals: '18',
};
const OP = {
  address: '0x4200000000000000000000000000000000000042',
  decimals: '18',
};
const WBTC = {
  address: '0x68f180fcce6836688e9084f035309e29bf0a2095',
  decimals: '8',
};
const USDT = {
  address: '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58',
  decimals: '6',
};

export const WOOFI_OPTIMISM_POOLS: readonly SubgraphConnectorPool[] = [
  {
    id: '0xd7724b87045fa11f9ce9883c7ae13bd4e7d55e4217dee664a7087d3bb2a3afaa',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_OPTIMISM_HOOK,
    volumeUSD: '0',
    token0: WETH,
    token1: USDT,
  },
  {
    id: '0x2b6f25f7cb4aa15ffb73b806c4682152a77ef13a66f4075cda546aae251cd210',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_OPTIMISM_HOOK,
    volumeUSD: '0',
    token0: USDC,
    token1: WBTC,
  },
  {
    id: '0x8511d11f468f83f9b5aae3eacc4e1a44003109a1258fd86f942f75b0c8f2b2df',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_OPTIMISM_HOOK,
    volumeUSD: '0',
    token0: USDC,
    token1: OP,
  },
  {
    id: '0x2857c1f7e53f4fbd70e5868022611edf6a61b5c783b40f5c6a256495eae81ca4',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_OPTIMISM_HOOK,
    volumeUSD: '0',
    token0: USDC,
    token1: USDT,
  },
  {
    id: '0x8b5bea9f57b437ed1a630655babdee048b2bce97f831e4981e2106ce9156fb5d',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_OPTIMISM_HOOK,
    volumeUSD: '0',
    token0: USDC,
    token1: WETH,
  },
];

export const WOOFI_OPTIMISM_TOKENS: readonly string[] = [
  USDC.address,
  WETH.address,
  OP.address,
  WBTC.address,
  USDT.address,
];
