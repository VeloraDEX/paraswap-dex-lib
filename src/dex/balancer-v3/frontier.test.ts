// Read at import time by src/config.ts; these unit tests make no RPC calls.
process.env.HTTP_PROVIDER_1 ??= 'http://localhost:8545';
process.env.HTTP_PROVIDER_8453 ??= 'http://localhost:8545';

import { Network, SwapSide } from '../../constants';
import { DummyDexHelper } from '../../dex-helper/index';
import { UnoptimizedRate } from '../../types';
import { BalancerV3 } from './balancer-v3';
import { BalancerV3EventPool } from './balancer-v3-pool';
import { BalancerV3Config, FRONTIER_API_URL, SUPPORTED_POOLS } from './config';
import { ApiPool, parseApiPools } from './getPoolsApi';
import { loadHooksConfig } from './hooks/loadHooksConfig';
import { balancerV3Merge } from './optimizer';
import { BalancerV3Data, PoolState, Step } from './types';
import { getUniqueHookNames } from './utils';

const RECIPIENT = '0x082738d007001080a00099a000004f3006152085';
const TOKEN_A = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const TOKEN_B = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';
const TOKEN_C = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const POOL_1 = '0x2114b89bc867a6e143954e154f7114359bdd51a7';
const POOL_2 = '0x5af94feb9a25d465a9b709ffbbeab27a7ae1232f';
const WRAPPER = '0x4d5f47fa6a74757f35c14fd3a6ef8e3c9bc514e8';

function makeDummyStep(
  pool: string,
  tokenIn: string,
  tokenOut: string,
  isBuffer = false,
): Step {
  return {
    pool,
    isBuffer,
    swapInput: { tokenIn, tokenOut },
    poolState: {
      poolAddress: pool,
      poolType: isBuffer ? 'Buffer' : 'WEIGHTED',
    } as PoolState,
  };
}

describe('Frontier (BalancerV3 fork) unit tests', () => {
  describe('registration and configuration', () => {
    it('registers Frontier for Mainnet and Base alongside BalancerV3', () => {
      const frontierEntry = BalancerV3.dexKeysWithNetwork.find(
        entry => entry.key === 'Frontier',
      );
      expect(frontierEntry).toBeDefined();
      expect(frontierEntry!.networks).toEqual(
        expect.arrayContaining([Network.MAINNET, Network.BASE]),
      );

      const balancerEntry = BalancerV3.dexKeysWithNetwork.find(
        entry => entry.key === 'BalancerV3',
      );
      expect(balancerEntry).toBeDefined();
    });

    it('instantiates Frontier alongside BalancerV3 without colliding config', () => {
      for (const network of [Network.MAINNET, Network.BASE]) {
        const dexHelper = new DummyDexHelper(network);
        const frontier = new BalancerV3(network, 'Frontier', dexHelper);
        const balancer = new BalancerV3(network, 'BalancerV3', dexHelper);

        expect(frontier).toBeInstanceOf(BalancerV3);
        expect(frontier.dexKey).toBe('Frontier');
        expect(frontier.config.apiUrl).toBe(FRONTIER_API_URL);
        expect(frontier.config.vaultAddress).not.toBe(
          balancer.config.vaultAddress,
        );
        expect(frontier.config.supportedPools).toEqual([
          SUPPORTED_POOLS.WEIGHTED,
          SUPPORTED_POOLS.STABLE,
          SUPPORTED_POOLS.GYROE,
        ]);
      }
    });

    it('loads empty hooks config and omits RECLAMM hook name when unsupported', () => {
      const hooksMap = loadHooksConfig(Network.MAINNET, 'Frontier');
      expect(hooksMap).toEqual({});
      expect(getUniqueHookNames(hooksMap, false)).toBe('');
      expect(getUniqueHookNames(hooksMap, true)).toBe('RECLAMM');
    });

    it('subscribes BalancerV3EventPool only to Frontier vault address', () => {
      const dexHelper = new DummyDexHelper(Network.MAINNET);
      const eventPool = new BalancerV3EventPool(
        'Frontier',
        Network.MAINNET,
        dexHelper,
        dexHelper.getLogger('Frontier'),
      );
      expect(eventPool.addressesSubscribed).toEqual([
        BalancerV3Config.Frontier[Network.MAINNET].vaultAddress,
      ]);
      expect(eventPool.name).toBe(
        BalancerV3Config.Frontier[Network.MAINNET].vaultAddress.toLowerCase(),
      );
    });
  });

  describe('getDexParam', () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const frontier = new BalancerV3(Network.MAINNET, 'Frontier', dexHelper);
    const config = BalancerV3Config.Frontier[Network.MAINNET];

    it('targets Frontier Router for single-hop non-buffer SELL and BUY swaps', () => {
      const data: BalancerV3Data = {
        steps: [makeDummyStep(POOL_1, TOKEN_A, TOKEN_B, false)],
      };

      const sellParam = frontier.getDexParam(
        TOKEN_A,
        TOKEN_B,
        '1000000000000000000',
        '0',
        RECIPIENT,
        data,
        SwapSide.SELL,
      );
      expect(sellParam.targetExchange).toBe(config.balancerRouterAddress);
      expect(sellParam.permit2Approval).toBe(true);
      expect(sellParam.needWrapNative).toBe(false);
      expect(sellParam.returnAmountPos).toBe(0);

      const buyParam = frontier.getDexParam(
        TOKEN_A,
        TOKEN_B,
        '2000000000000000000',
        '1000000',
        RECIPIENT,
        data,
        SwapSide.BUY,
      );
      expect(buyParam.targetExchange).toBe(config.balancerRouterAddress);
      expect(buyParam.permit2Approval).toBe(true);
      expect(buyParam.needWrapNative).toBe(false);
      expect(buyParam.returnAmountPos).toBeUndefined();
    });

    it('targets Frontier BatchRouter for buffer / multi-hop SELL and BUY swaps', () => {
      const data: BalancerV3Data = {
        steps: [
          makeDummyStep(WRAPPER, TOKEN_A, WRAPPER, true),
          makeDummyStep(POOL_1, WRAPPER, TOKEN_B, false),
        ],
      };

      const sellParam = frontier.getDexParam(
        TOKEN_A,
        TOKEN_B,
        '1000000000000000000',
        '0',
        RECIPIENT,
        data,
        SwapSide.SELL,
      );
      expect(sellParam.targetExchange).toBe(config.balancerBatchRouterAddress);
      expect(sellParam.permit2Approval).toBe(true);

      const buyParam = frontier.getDexParam(
        TOKEN_A,
        TOKEN_B,
        '2000000000000000000',
        '1000000',
        RECIPIENT,
        data,
        SwapSide.BUY,
      );
      expect(buyParam.targetExchange).toBe(config.balancerBatchRouterAddress);
      expect(buyParam.permit2Approval).toBe(true);
    });
  });

  describe('balancerV3Merge optimizer', () => {
    function buildRate(
      firstExchange: string,
      secondExchange: string,
    ): UnoptimizedRate {
      return {
        blockNumber: 1,
        network: Network.MAINNET,
        srcToken: TOKEN_A,
        srcDecimals: 18,
        srcAmount: '1000',
        destToken: TOKEN_C,
        destDecimals: 6,
        destAmount: '500',
        bestRoute: [
          {
            percent: 100,
            swaps: [
              {
                srcToken: TOKEN_A,
                srcDecimals: 18,
                destToken: TOKEN_B,
                destDecimals: 8,
                swapExchanges: [
                  {
                    exchange: firstExchange,
                    srcAmount: '1000',
                    destAmount: '200',
                    percent: 100,
                    poolAddresses: [POOL_1],
                    poolIdentifiers: [POOL_1],
                    data: {
                      gasUSD: '0.500000',
                      steps: [makeDummyStep(POOL_1, TOKEN_A, TOKEN_B)],
                    },
                  },
                ],
              },
              {
                srcToken: TOKEN_B,
                srcDecimals: 8,
                destToken: TOKEN_C,
                destDecimals: 6,
                swapExchanges: [
                  {
                    exchange: secondExchange,
                    srcAmount: '200',
                    destAmount: '500',
                    percent: 100,
                    poolAddresses: [POOL_2],
                    poolIdentifiers: [POOL_2],
                    data: {
                      gasUSD: '0.250000',
                      steps: [makeDummyStep(POOL_2, TOKEN_B, TOKEN_C)],
                    },
                  },
                ],
              },
            ],
          },
        ],
        gasCostUSD: '0.75',
        gasCost: '100000',
        side: SwapSide.SELL,
        tokenTransferProxy: '0x0',
        contractAddress: '0x0',
        version: '6.2' as any,
      };
    }

    it('merges consecutive Frontier hops into one swap', () => {
      const optimized = balancerV3Merge(buildRate('Frontier', 'Frontier'));
      const swaps = optimized.bestRoute[0].swaps;
      expect(swaps).toHaveLength(1);
      expect(swaps[0].destToken).toBe(TOKEN_C);
      expect(swaps[0].swapExchanges[0].exchange).toBe('Frontier');
      expect(swaps[0].swapExchanges[0].data.steps).toHaveLength(2);
      expect(swaps[0].swapExchanges[0].poolAddresses).toEqual([POOL_1, POOL_2]);
      expect(swaps[0].swapExchanges[0].data.gasUSD).toBe('0.750000');
    });

    it('does not merge Frontier hops with BalancerV3 hops', () => {
      const optimized = balancerV3Merge(buildRate('Frontier', 'BalancerV3'));
      expect(optimized.bestRoute[0].swaps).toHaveLength(2);
      expect(optimized.bestRoute[0].swaps[0].swapExchanges[0].exchange).toBe(
        'Frontier',
      );
      expect(optimized.bestRoute[0].swaps[1].swapExchanges[0].exchange).toBe(
        'BalancerV3',
      );
    });
  });

  describe('parseApiPools for Frontier', () => {
    it('parses boosted Frontier pools and filters below min TVL', () => {
      const gyroNulls = {
        alpha: null,
        beta: null,
        c: null,
        s: null,
        lambda: null,
        tauAlphaX: null,
        tauAlphaY: null,
        tauBetaX: null,
        tauBetaY: null,
        u: null,
        v: null,
        w: null,
        z: null,
        dSq: null,
      };
      const pools = [
        {
          id: POOL_1,
          type: 'STABLE',
          version: 1,
          hook: null,
          dynamicData: { totalLiquidity: '5000' },
          poolTokens: [
            {
              address: TOKEN_B,
              index: 1,
              weight: null,
              canUseBufferForSwaps: null,
              underlyingToken: null,
            },
            {
              address: WRAPPER,
              index: 0,
              weight: null,
              canUseBufferForSwaps: true,
              underlyingToken: { address: TOKEN_A },
            },
          ],
          ...gyroNulls,
        },
        {
          id: POOL_2,
          type: 'WEIGHTED',
          version: 2,
          hook: null,
          dynamicData: { totalLiquidity: '50' },
          poolTokens: [],
          ...gyroNulls,
        },
      ] as unknown as ApiPool[];

      const parsed = parseApiPools(Network.MAINNET, pools, {}, 'Frontier');
      expect(Object.keys(parsed)).toEqual([POOL_1]);
      expect(parsed[POOL_1].tokens).toEqual([WRAPPER, TOKEN_B]);
      expect(parsed[POOL_1].tokensUnderlying).toEqual([TOKEN_A, null]);
    });
  });
});
