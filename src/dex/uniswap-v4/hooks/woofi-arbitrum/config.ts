import { SubgraphConnectorPool } from '../../types';

export const WOOFI_ARBITRUM_HOOK = '0x3336b2bfc1fc2edd5d0c34abeaafab379c742888';
export const ARBITRUM_STATE_VIEW = '0x76fd297e2d437cd7f76d50f01afe6160f86e9990';

const DYNAMIC_FEE_FLAG = '8388608';
const TICK_SPACING = '1';

const ARB = {
  address: '0x912ce59144191c1204e64559fe8253a0e49e6548',
  decimals: '18',
};
const USDC = {
  address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
  decimals: '6',
};

export const WOOFI_ARBITRUM_POOLS: readonly SubgraphConnectorPool[] = [
  {
    id: '0xe9cda7b55359a706fd3f531125fd9c4e7d99a50a2929bc55908d8d1815564c15',
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: TICK_SPACING,
    hooks: WOOFI_ARBITRUM_HOOK,
    volumeUSD: '0',
    token0: ARB,
    token1: USDC,
  },
];

export const WOOFI_ARBITRUM_TOKENS: readonly string[] = [
  USDC.address,
  ARB.address,
];
