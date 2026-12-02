import { SubgraphConnectorPool } from '../../types';
import { toId } from '../../utils';

export const PHARAOH_V3_HOOK = '0xdb0172e3745ea7c8448534533dcb4ac0ab822888';
export const AVALANCHE_STATE_VIEW =
  '0xc3c9e198c735a4b97e3e683f391ccbdd60b69286';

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

type TokenConfig = { address: string; decimals: string };

// PharaohV3Aggregator fixes these canonical PoolKeys at deployment.
const POOL_SPECS: readonly (readonly [TokenConfig, TokenConfig, number])[] = [
  [BTCB, WAVAX, 5],
  [WAVAX, USDC, 10],
  [WETHE, WAVAX, 5],
];

export const PHARAOH_V3_POOLS: readonly SubgraphConnectorPool[] =
  POOL_SPECS.map(([token0, token1, tickSpacing]) => {
    const key = {
      currency0: token0.address,
      currency1: token1.address,
      fee: '8388608', // dynamic fee flag
      tickSpacing,
      hooks: PHARAOH_V3_HOOK,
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
