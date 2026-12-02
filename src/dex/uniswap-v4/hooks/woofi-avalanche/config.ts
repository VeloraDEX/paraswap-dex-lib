import { SubgraphConnectorPool } from '../../types';

export const WOOFI_AVALANCHE_HOOK =
  '0x2725ffb0695a5aebaf7330e8bc9442f8eed52888';
export const AVALANCHE_STATE_VIEW =
  '0xc3c9e198c735a4b97e3e683f391ccbdd60b69286';

const DYNAMIC_FEE_FLAG = '8388608';
const TICK_SPACING = '1';

const BTCB = {
  address: '0x152b9d0fdc40c096757f570a51e494bd4b943e50',
  decimals: '8',
};
const WETHE = {
  address: '0x49d5c2bdffac6ce2bfdb6640f4f80f226bc10bab',
  decimals: '18',
};
const WAVAX = {
  address: '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7',
  decimals: '18',
};
const USDC = {
  address: '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e',
  decimals: '6',
};

export const WOOFI_AVALANCHE_POOLS: readonly SubgraphConnectorPool[] = [
  {
    id: '0x86ce35b6a99a4749911830419b576ce8730fff755ec8c3658f67a02cb4dedd99',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_AVALANCHE_HOOK,
    volumeUSD: '0',
    token0: WETHE,
    token1: USDC,
  },
  {
    id: '0x04f0d5f0fe85b1fd64de798996afce9d14fd575f8254dc6c268ff279125e1ae6',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_AVALANCHE_HOOK,
    volumeUSD: '0',
    token0: BTCB,
    token1: USDC,
  },
  {
    id: '0x90738c933d69ca4c1503a169dfac854aec3d08e22700fe692d88300115dfce16',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_AVALANCHE_HOOK,
    volumeUSD: '0',
    token0: WETHE,
    token1: WAVAX,
  },
  {
    id: '0x93eb82885b6a44bbabfddc39006cababe6e45df54a7720bbeccddefb19967c27',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_AVALANCHE_HOOK,
    volumeUSD: '0',
    token0: WAVAX,
    token1: USDC,
  },
];

export const WOOFI_AVALANCHE_TOKENS: readonly string[] = [
  USDC.address,
  WETHE.address,
  BTCB.address,
  WAVAX.address,
];
