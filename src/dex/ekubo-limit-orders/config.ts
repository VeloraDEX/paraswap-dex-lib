import { Network } from '../../constants';
import { DexConfigMap } from '../../types';
import { DexParams } from './types';

export const DEX_KEY = 'EkuboLimitOrders';

// Same addresses and bytecode on every supported network
export const LIMIT_ORDERS_ADDRESS =
  '0x4595274Bb18Aaa81FEFCF9e4dbCB018dd0D4b05A';
export const YUL_ROUTER_ADDRESS = '0xaFD6eBC00c04c5162E86AB0A7EF3CA3e7cB08aa6';

export const EKUBO_LIMIT_ORDERS_CONFIG: DexConfigMap<DexParams> = {
  [DEX_KEY]: {
    [Network.MAINNET]: {
      deploymentBlock: 26666613,
      logsBlockRange: 10_000,
      reorgBlocks: 64,
    },
    [Network.OPTIMISM]: {
      deploymentBlock: 161055522,
      logsBlockRange: 10_000,
      reorgBlocks: 600,
    },
    [Network.BSC]: {
      deploymentBlock: 140316542,
      logsBlockRange: 10_000,
      reorgBlocks: 1_000,
    },
    [Network.GNOSIS]: {
      deploymentBlock: 49874641,
      logsBlockRange: 10_000,
      reorgBlocks: 200,
    },
    [Network.UNICHAIN]: {
      deploymentBlock: 66961514,
      logsBlockRange: 10_000,
      reorgBlocks: 1_200,
    },
    [Network.POLYGON]: {
      deploymentBlock: 99336250,
      logsBlockRange: 10_000,
      reorgBlocks: 600,
    },
    [Network.BASE]: {
      deploymentBlock: 69290251,
      logsBlockRange: 10_000,
      reorgBlocks: 600,
    },
    [Network.ARBITRUM]: {
      deploymentBlock: 532562724,
      logsBlockRange: 10_000,
      reorgBlocks: 4_800,
    },
  },
};
