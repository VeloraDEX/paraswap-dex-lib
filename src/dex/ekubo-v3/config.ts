import { Network } from '../../constants';
import { DexConfigMap } from '../../types';
import { DexParams } from './types';

export const DEX_KEY = 'EkuboV3';

export const CORE_ADDRESS = '0x00000000000014aA86C5d3c41765bb24e11bd701';
export const ORACLE_ADDRESS = '0x517E506700271AEa091b02f42756F5E174Af5230';
export const MEV_CAPTURE_ADDRESS = '0x5555fF9Ff2757500BF4EE020DcfD0210CFfa41Be';
export const BOOSTED_FEES_CONCENTRATED_ADDRESS =
  '0xd4B54d0ca6979Da05F25895E6e269E678ba00f9e';
export const TWAMM_ADDRESS = '0xd4F1060cB9c1A13e1d2d20379b8aa2cF7541eD9b';
export const QUOTE_DATA_FETCHER_ADDRESS =
  '0x5a3f0f1da4ac0c4b937d5685f330704c8e8303f1';
export const TWAMM_DATA_FETCHER_ADDRESS =
  '0xc07e5b80750247c8b5d7234a9c79dfc58785392b';
export const BOOSTED_FEES_DATA_FETCHER_ADDRESS =
  '0x7A2fF5819Dc71Bb99133a97c38dA512E60c30475';
export const ROUTER_ADDRESS = '0xd26f20001a72a18C002b00e6710000d68700ce00';
// Swaps of the zero-seed launch extension are only accepted through
// `Core.forward`, which the Router above does not do for this extension. They
// go through Ekubo's Yul router, which forwards to any extension. Both are
// deployed at these addresses on every chain with the canonical Core.
export const ZERO_SEED_LAUNCH_ADDRESS =
  '0x517621Ea1bf51F31826819b118fa4dfEb4D198D2';
export const YUL_ROUTER_ADDRESS = '0x03c8B90854b90AA22448b11e885F692972DA441C';

export type EkuboSupportedNetwork = Network.MAINNET | Network.ARBITRUM;

export const EKUBO_V3_CONFIG: DexConfigMap<DexParams> = {
  [DEX_KEY]: {
    [Network.MAINNET]: {
      subgraphId: '6MLKVikss1iYdhhggAR1w6Vqw2Z386AqNLMZYr8qaeG9',
    },
    [Network.ARBITRUM]: {
      subgraphId: 'FdPuN6GM73kviG7XfLG72yHKqFczeSd4yzEXeBxESvtG',
    },
  },
} satisfies Record<typeof DEX_KEY, Record<EkuboSupportedNetwork, unknown>>;
