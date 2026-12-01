import { SubgraphConnectorPool } from '../../types';
import { toId } from '../../utils';

export const AERO_METADEX03_VOLATILE_HOOK =
  '0x2ea1e1cdced53281397ed8a7d768b97bbe6b2888';
export const BASE_STATE_VIEW = '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71';

const AERO = {
  address: '0x3f5bf3edac59d650d8fdf9657a71f2f904a3a4ee',
  decimals: '18',
};
const WETH = {
  address: '0x4200000000000000000000000000000000000006',
  decimals: '18',
};
const USDC = {
  address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  decimals: '6',
};
const VVV = {
  address: '0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf',
  decimals: '18',
};

// AeroMetaDEX03VolatileAggregator.poolIdToExternalPool fixes these keys at deployment.
export const AERO_METADEX03_VOLATILE_POOLS: readonly SubgraphConnectorPool[] = [
  [AERO, USDC],
  [WETH, VVV],
].map(([token0, token1]) => {
  const key = {
    currency0: token0.address,
    currency1: token1.address,
    fee: '8388608', // dynamic fee flag
    tickSpacing: 1,
    hooks: AERO_METADEX03_VOLATILE_HOOK,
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
