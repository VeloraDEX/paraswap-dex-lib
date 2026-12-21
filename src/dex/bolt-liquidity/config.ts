import { DexParams } from './types';
import { DexConfigMap } from '../../types';
import { Network } from '../../constants';

export const BoltLiquidityConfig: DexConfigMap<DexParams> = {
  BoltLiquidity: {
    [Network.ARBITRUM]: {
      oracle: '0xe5af4835c8723A38E5f08833d2A72a5C28F92781',
      swapFees: '0x4605A10E574e70F90116C03BE468F4ceB1838576',
      router: '0xFcda1BE80e3d9CA50a2190BEbc4c09B99396DA8a',
      pools: [
        '0x32933380e367Ad1f7Ec841E33e974bA562c84E8A', // WETH
        '0x206954229CE14893D02be919Bcd340Fb8C2076B2', // USDC
        '0xc0c25FFf3d5777439F2F3dA2F578325b92C8C544', // USDT
        '0x888d091a965bC79A334fD8d7A7d3d31fFE805958', // USDG
        '0x08b7a8361b339A0CdfdA8cDD17aD80Caf3F60391', // WBTC
      ],
    },
  },
};
