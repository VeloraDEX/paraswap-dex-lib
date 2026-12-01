import { SubgraphConnectorPool } from '../../types';
import { toId } from '../../utils';

export const AERO_SLIPSTREAM_XSTOCKS_HOOK =
  '0x3d6389e9f02afe379763b83ab619585c83582888';
export const BASE_STATE_VIEW = '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71';

const USDC = {
  address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  decimals: '6',
};
const AMDc = {
  address: '0xb2000000000000000000000d8ce462e99ee7a47b',
  decimals: '8',
};
const ORCLc = {
  address: '0xb200000000000000000000347afba223d7b6b63c',
  decimals: '8',
};
const NFLXc = {
  address: '0xb20000000000000000000058b8c947e44011dfe6',
  decimals: '8',
};
const CRCLc = {
  address: '0xb20000000000000000000019f6e7c675b73c2e4d',
  decimals: '8',
};

// AeroSlipstreamAggregator fixes these canonical PoolKeys at deployment.
export const AERO_SLIPSTREAM_XSTOCKS_POOLS: readonly SubgraphConnectorPool[] = [
  [USDC, AMDc],
  [USDC, ORCLc],
  [USDC, NFLXc],
  [USDC, CRCLc],
].map(([token0, token1]) => {
  const key = {
    currency0: token0.address,
    currency1: token1.address,
    fee: '8388608', // dynamic fee flag
    tickSpacing: 10,
    hooks: AERO_SLIPSTREAM_XSTOCKS_HOOK,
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
