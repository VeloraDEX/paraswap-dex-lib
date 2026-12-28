import { Network } from '../../constants';
import { DexConfigMap } from '../../types';

export const AEGIS_INK_MARKETS_URL =
  'https://nlkvpvkx9h.execute-api.us-east-1.amazonaws.com/prod/v1/markets/v2?chainId=57073';

export type AegisInkDeployment = {
  hook: string;
  poolManager: string;
  quoter: string;
  router: string;
  requiresMinHopPrice: boolean;
};

export const AegisInkConfig: DexConfigMap<AegisInkDeployment> = {
  AegisUniswapV4: {
    [Network.INK]: {
      hook: '0xe449e013004db4a5681e9622ca10c5ba0ea610cc',
      poolManager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
      quoter: '0x8928074ca1b241d8ec02815881c1af11e8bc5219',
      router: '0x112908dac86e20e7241b0927479ea3bf935d1fa0',
      requiresMinHopPrice: false,
    },
  },
  AegisCalamari: {
    [Network.INK]: {
      hook: '0x2f449fa3f078960313749bc45ffcde0987f790cc',
      poolManager: '0x6e4723a612831afb9f5b2a5ae22723c37aab9560',
      quoter: '0x0739cbf29d499e8c6c3c0b2e3bc2151e986aaa3c',
      router: '0x88b60d8d91457c297d50f3739481db10c9097e5c',
      requiresMinHopPrice: true,
    },
  },
};
