import { SubgraphConnectorPool } from '../../types';
import { toId } from '../../utils';

export const AQUASPACE_HOOK = '0x39de8ff9e31e3df654870c14526e7d250ee82888';
export const AVALANCHE_STATE_VIEW =
  '0xc3c9e198c735a4b97e3e683f391ccbdd60b69286';

const bUSDC = {
  address: '0x038dbe3d967bb8389190446dacdfe7b95b44f73d',
  decimals: '6',
};
const USDC = {
  address: '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e',
  decimals: '6',
};
const BTCb = {
  address: '0x152b9d0fdc40c096757f570a51e494bd4b943e50',
  decimals: '8',
};
const WETHe = {
  address: '0x49d5c2bdffac6ce2bfdb6640f4f80f226bc10bab',
  decimals: '18',
};
const bAUSD = {
  address: '0xd211b17dfe8288d4fb0dd8eeff07a6c48fc679d5',
  decimals: '6',
};
const bUSDT = {
  address: '0x3c594084dc7ab1864ac69dfd01ab77e8f65b83b7',
  decimals: '6',
};

// AquaSpaceV3Aggregator.poolConfig fixes these keys at deployment.
export const AQUASPACE_POOLS: readonly SubgraphConnectorPool[] = [
  [bUSDC, USDC],
  [bUSDC, BTCb],
  [bUSDC, WETHe],
  [USDC, bAUSD],
  [bUSDT, USDC],
  [BTCb, bAUSD],
  [BTCb, bUSDT],
  [WETHe, bAUSD],
].map(([token0, token1]) => {
  const key = {
    currency0: token0.address,
    currency1: token1.address,
    fee: '8388608', // dynamic fee flag
    tickSpacing: 1,
    hooks: AQUASPACE_HOOK,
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
