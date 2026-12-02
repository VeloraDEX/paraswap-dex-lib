import { Network } from '../../constants';
import { DexConfigMap } from '../../types';
import { DexParams } from './types';

export const DEFAULT_EXECUTION_LAG_BLOCKS = 0;

export const BaibaiV2Config: DexConfigMap<DexParams> = {
  BaibaiV2: {
    [Network.BASE]: {
      // The V2 router curates approved PropVaults for each routed Base market
      // (and exposes routedBases() for dynamic discovery).
      router: '0x98c1d9e102eb2806d902b13186bdc7892ac4ffba',
      bases: [
        '0x4200000000000000000000000000000000000006', // WETH
        '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf', // cbBTC
        '0xb20000000000000000000078ee7ce2fe4908108c', // NVDAc
      ],
    },
  },
};
