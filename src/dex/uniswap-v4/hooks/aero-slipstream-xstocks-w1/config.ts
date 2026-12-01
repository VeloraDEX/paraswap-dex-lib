import { SubgraphConnectorPool } from '../../types';
import { toId } from '../../utils';

export const AERO_SLIPSTREAM_XSTOCKS_W1_HOOK =
  '0x146745d9bb065a93a5428def98da247e942d2888';
export const BASE_STATE_VIEW = '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71';

const USDC = {
  address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  decimals: '6',
};
const NVDAc = {
  address: '0xb20000000000000000000078ee7ce2fe4908108c',
  decimals: '8',
};
const AMZNc = {
  address: '0xb200000000000000000000d9192b6b456483c2e8',
  decimals: '8',
};
const AAPLc = {
  address: '0xb200000000000000000000c2e324d24d7eecd1fb',
  decimals: '8',
};
const GOOGLc = {
  address: '0xb2000000000000000000002d0ba3164cc74f58b7',
  decimals: '8',
};
const MSFTc = {
  address: '0xb200000000000000000000ab99cfa739e253872b',
  decimals: '8',
};
const TSLAc = {
  address: '0xb2000000000000000000001e800a7f5189430cd0',
  decimals: '8',
};
const MSTRc = {
  address: '0xb2000000000000000000004884b426556b92883d',
  decimals: '8',
};
const SPCXc = {
  address: '0xb2000000000000000000007b9fcbd005511acbd5',
  decimals: '8',
};
const SNDKc = {
  address: '0xb200000000000000000000397293cb8cda9a10c5',
  decimals: '8',
};
const METAc = {
  address: '0xb2000000000000000000008bc8786b856e61707c',
  decimals: '8',
};
const MUc = {
  address: '0xb200000000000000000000fd2f87532b90095211',
  decimals: '8',
};
const PLTRc = {
  address: '0xb2000000000000000000007d16372840df4dabbe',
  decimals: '8',
};

// AeroSlipstreamAggregator fixes these 12 canonical PoolKeys at deployment.
export const AERO_SLIPSTREAM_XSTOCKS_W1_POOLS: readonly SubgraphConnectorPool[] =
  [
    [USDC, NVDAc],
    [USDC, AMZNc],
    [USDC, AAPLc],
    [USDC, GOOGLc],
    [USDC, MSFTc],
    [USDC, TSLAc],
    [USDC, MSTRc],
    [USDC, SPCXc],
    [USDC, SNDKc],
    [USDC, METAc],
    [USDC, MUc],
    [USDC, PLTRc],
  ].map(([token0, token1]) => {
    const key = {
      currency0: token0.address,
      currency1: token1.address,
      fee: '8388608', // dynamic fee flag
      tickSpacing: 10,
      hooks: AERO_SLIPSTREAM_XSTOCKS_W1_HOOK,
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
