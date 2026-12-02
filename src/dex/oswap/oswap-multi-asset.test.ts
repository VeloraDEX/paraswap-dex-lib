import { Interface } from '@ethersproject/abi';
import { defaultAbiCoder } from 'ethers/lib/utils';
import Web3 from 'web3';
import { Network, SwapSide } from '../../constants';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { Logger } from '../../types';
import ABI from '../../abi/oswap/multi-asset.abi.json';
import { OSwapConfig } from './config';
import { OSwap } from './oswap';
import { OSwapMultiAssetPool } from './oswap-multi-asset-pool';
import { OSwapPool, OSwapPoolState } from './types';

const iface = new Interface(ABI);
const adapter = '0x0000000000000000000000000000000000001234';
const logger = {
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  trace: jest.fn(),
  debug: jest.fn(),
} as unknown as Logger;
const aggregate = jest.fn();
const helper = {
  config: { data: { network: Network.MAINNET }, isSlave: false },
  web3Provider: new Web3(),
  getLogger: () => logger,
  multiWrapper: { aggregate },
  getUsdTokenAmounts: jest.fn(async (amounts: unknown[]) =>
    amounts.map(() => 1),
  ),
} as unknown as IDexHelper;
const pool = OSwapConfig.OSwap[Network.MAINNET].pools.find(
  p => p.token0Decimals === 6,
)!;
const state: OSwapPoolState = {
  traderate0: '0',
  traderate1: '0',
  balance0: '10000000',
  balance1: '10000000',
  withdrawsQueued: '0',
  withdrawsClaimed: '0',
  buyPrice: (99n * 10n ** 34n).toString(),
  sellPrice: (101n * 10n ** 34n).toString(),
  buyLiquidityRemaining: '2000000',
  sellLiquidityRemaining: '2000000',
  adapter,
  peggedToLiquidityAsset: true,
  paused: false,
};
function subscriber(config: OSwapPool = pool) {
  return new OSwapMultiAssetPool(
    'OSwap',
    config,
    Network.MAINNET,
    helper,
    logger,
  );
}

beforeEach(() => jest.clearAllMocks());

describe('multi-asset ARM quotes', () => {
  it.each([
    [true, SwapSide.SELL, 990099n],
    [false, SwapSide.SELL, 990000n],
    [true, SwapSide.BUY, 1010003n],
    [false, SwapSide.BUY, 1010104n],
  ])(
    'prices six-decimal tokens: fromLiquidity=%s %s',
    async (fromLiquidity, side, expected) => {
      expect(
        await subscriber().prices(
          state,
          fromLiquidity,
          [1000000n, 0n, 1000000n],
          side,
          123,
        ),
      ).toEqual([expected, 0n, expected]);
      expect(aggregate).not.toHaveBeenCalled();
    },
  );

  it.each([SwapSide.SELL, SwapSide.BUY])(
    'enforces both output reserves and per-asset limits for %s',
    async side => {
      const s = subscriber();
      for (const fromLiquidity of [true, false]) {
        const constrained = { ...state, balance0: '10', balance1: '10' };
        const limited = {
          ...state,
          buyLiquidityRemaining: '10',
          sellLiquidityRemaining: '10',
        };
        for (const value of [constrained, limited]) {
          const result = await s.prices(
            value,
            fromLiquidity,
            [1000000n, 1000000n],
            side,
            123,
          );
          expect(result[0]).toBeGreaterThan(0n); // unit ignores liquidity
          expect(result[1]).toBe(0n);
        }
      }
    },
  );

  it('allows an exact reserve/limit boundary', async () => {
    const boundary = {
      ...state,
      balance0: '990000',
      buyLiquidityRemaining: '990000',
    };
    expect(
      await subscriber().prices(
        boundary,
        false,
        [1000000n, 1000000n, 1000002n],
        SwapSide.SELL,
        123,
      ),
    ).toEqual([990000n, 990000n, 0n]);
  });

  it.each([true, false])(
    'scales mixed six/eighteen-decimal pairs in both directions (%s)',
    async baseHas18 => {
      const config = {
        ...pool,
        token0Decimals: baseHas18 ? 6 : 18,
        token1Decimals: baseHas18 ? 18 : 6,
      };
      const s = subscriber(config);
      const liquid = 10n ** BigInt(config.token0Decimals);
      const base = 10n ** BigInt(config.token1Decimals);
      const huge = {
        ...state,
        balance0: (10n ** 24n).toString(),
        balance1: (10n ** 24n).toString(),
        buyLiquidityRemaining: (10n ** 24n).toString(),
        sellLiquidityRemaining: (10n ** 24n).toString(),
      };
      expect((await s.prices(huge, false, [base], SwapSide.SELL, 123))[0]).toBe(
        (liquid * 99n) / 100n,
      );
      expect(
        (await s.prices(huge, true, [liquid], SwapSide.SELL, 123))[0],
      ).toBe((base * 100n) / 101n);
      expect((await s.prices(huge, true, [base], SwapSide.BUY, 123))[0]).toBe(
        (liquid * 101n) / 100n + 3n,
      );
      expect(
        (await s.prices(huge, false, [liquid], SwapSide.BUY, 123))[0],
      ).toBe((base * 100n) / 99n + 3n);
    },
  );

  it.each([
    [true, SwapSide.SELL, 'convertToShares'],
    [false, SwapSide.SELL, 'convertToAssets'],
    [true, SwapSide.BUY, 'convertToAssets'],
    [false, SwapSide.BUY, 'convertToShares'],
  ])(
    'uses the exact adapter conversion at the quote block (%s %s)',
    async (fromLiquidity, side, method) => {
      aggregate.mockResolvedValue([1234567n, 7n]);
      const result = await subscriber().prices(
        { ...state, peggedToLiquidityAsset: false },
        fromLiquidity,
        [1000000n, 11n],
        side,
        456,
      );
      const [calls, block] = aggregate.mock.calls[0];
      expect(block).toBe(456);
      expect(
        calls.map((call: { callData: string; target: string }) => {
          expect(call.target).toBe(adapter);
          const decoded = iface.parseTransaction({ data: call.callData });
          expect(decoded.name).toBe(method);
          return decoded.args[0].toBigInt();
        }),
      ).toEqual([1000000n, 11n]);
      expect(result[1]).toBe(side === SwapSide.SELL ? 6n : 10n);
    },
  );

  it.each([
    { paused: true },
    { adapter: '0x0000000000000000000000000000000000000000' },
  ])('suppresses unavailable pool quotes (%o)', async changes => {
    expect(
      await subscriber().prices(
        { ...state, ...changes },
        false,
        [1000000n, 1000000n],
        SwapSide.SELL,
        123,
      ),
    ).toEqual([0n, 0n]);
  });
});

describe('multi-asset ARM state', () => {
  it.each([8, 9])(
    'decodes the deployed %s-word configuration without legacy calls',
    async words => {
      aggregate.mockImplementation(async calls =>
        calls.map(
          (call: {
            callData: string;
            decodeFunction: (raw: string) => unknown;
          }) => {
            const tx = iface.parseTransaction({ data: call.callData });
            if (tx.name === 'baseAssetConfigs') {
              expect(tx.args[0].toLowerCase()).toBe(pool.token1);
              return call.decodeFunction(
                defaultAbiCoder.encode(
                  [
                    'uint128',
                    'uint128',
                    'uint128',
                    'uint128',
                    'uint128',
                    'uint128',
                    'bool',
                    ...(words === 9 ? ['uint8'] : []),
                    'address',
                  ],
                  [
                    state.buyPrice,
                    state.sellPrice,
                    state.buyLiquidityRemaining,
                    state.sellLiquidityRemaining,
                    10n ** 36n,
                    0,
                    true,
                    ...(words === 9 ? [6] : []),
                    adapter,
                  ],
                ),
              );
            }
            return call.decodeFunction(
              iface.encodeFunctionResult(
                tx.name,
                tx.name === 'getReserves' ? [999, 888] : [true],
              ),
            );
          },
        ),
      );
      const s = subscriber();
      const result = await s.generateState(123);
      expect(result).toMatchObject({
        buyPrice: state.buyPrice,
        sellPrice: state.sellPrice,
        balance0: '999',
        balance1: '888',
        paused: true,
        adapter,
        peggedToLiquidityAsset: true,
      });
      expect(aggregate.mock.calls[0][1]).toBe(123);
    },
  );

  it('reuses only snapshots at the exact quote block', async () => {
    const s = subscriber();
    s.setState(state, 123);
    const generate = jest.spyOn(s, 'generateState');
    expect(await s.getStateOrGenerate(123)).toEqual(state);
    expect(generate).not.toHaveBeenCalled();
  });

  it('replays price changes for a sibling asset but ignores unrelated token transfers', async () => {
    const s = subscriber();
    const generate = jest.spyOn(s, 'generateState').mockResolvedValue(state);
    const log = {
      address: pool.address,
      topics: [iface.getEventTopic('TraderateChanged')],
      blockNumber: 124,
    };
    await (s as any).processBlockLogs(state, [log], { number: 124 });
    expect(generate).toHaveBeenCalledWith(124);
    generate.mockClear();
    await (s as any).processBlockLogs(
      state,
      [{ address: pool.token0, topics: [] }],
      { number: 125 },
    );
    expect(generate).not.toHaveBeenCalled();
  });

  it('refreshes event-independent reserves at every requested block, including older blocks', async () => {
    const s = subscriber();
    const generate = jest.spyOn(s, 'generateState').mockResolvedValue(state);
    s.setState(state, 200);
    await s.getStateOrGenerate(201);
    await s.getStateOrGenerate(199);
    expect(generate.mock.calls).toEqual([[201], [199]]);
  });
});

describe('OSwap routing and metadata', () => {
  it('discovers both Lido and multi-LST pools for stETH', async () => {
    const dex = new OSwap(Network.MAINNET, 'OSwap', helper);
    const liquid = { address: dex.pools[0].token0, decimals: 18 };
    const base = { address: dex.pools[0].token1, decimals: 18 };
    const ids = await dex.getPoolIdentifiers(liquid, base, SwapSide.SELL, 123);
    expect(ids).toHaveLength(2);
    expect(new Set(dex.pools.map(p => p.id)).size).toBe(dex.pools.length);
    expect(
      await dex.getPoolIdentifiers(liquid, liquid, SwapSide.SELL, 123),
    ).toEqual([]);
  });

  it.each([SwapSide.SELL, SwapSide.BUY])(
    'uses a six-decimal unit and respects pool filters for %s',
    async side => {
      const dex = new OSwap(Network.MAINNET, 'OSwap', helper);
      const ep = dex.eventPools[pool.id] as OSwapMultiAssetPool;
      jest.spyOn(ep, 'getStateOrGenerate').mockResolvedValue(state);
      const spy = jest.spyOn(ep, 'prices');
      const liquid = { address: pool.token0, decimals: 6 };
      const base = { address: pool.token1, decimals: 6 };
      const quote = await dex.getPricesVolume(
        liquid,
        base,
        [0n, 1000000n],
        side,
        123,
        [pool.id],
      );
      expect(quote).toHaveLength(1);
      expect(spy.mock.calls[0][2][0]).toBe(1000000n);
      expect(quote![0].unit).toBeGreaterThan(900000n);
      expect(
        await dex.getPricesVolume(liquid, base, [1000000n], side, 123, []),
      ).toBeNull();
    },
  );

  it('reports six-decimal connectors', async () => {
    const dex = new OSwap(Network.MAINNET, 'OSwap', helper);
    dex.eventPools[pool.id].setState(state, 123);
    const pools = await dex.getTopPoolsForToken(pool.token1, 10);
    expect(pools[0].connectorTokens).toEqual([
      { address: pool.token0, decimals: 6 },
    ]);
  });

  it('publishes separate pair reserves capped by trade limits and pause state', async () => {
    const dex = new OSwap(Network.MAINNET, 'OSwap', helper);
    // Populate every pool so this check needs no RPC.
    for (const config of dex.pools)
      dex.eventPools[config.id].setState(state, 123);
    const reserves = await dex.getPoolReserves();
    expect(new Set(reserves.map(r => r.id)).size).toBe(reserves.length);
    const pair = reserves.find(r => r.id === pool.id)!;
    expect(pair.reserves).toEqual({
      [pool.token0]: '2000000',
      [pool.token1]: '2000000',
    });
    dex.eventPools[pool.id].setState({ ...state, paused: true }, 124);
    expect(
      (await dex.getPoolReserves()).find(r => r.id === pool.id)!.reserves,
    ).toEqual({ [pool.token0]: '0', [pool.token1]: '0' });
  });

  it('reserves liquidity only when paying out the liquidity asset on legacy pools', () => {
    const dex = new OSwap(Network.MAINNET, 'OSwap', helper);
    const legacy = dex.pools[0];
    const value = {
      ...state,
      balance0: '100',
      balance1: '200',
      withdrawsQueued: '80',
      withdrawsClaimed: '10',
    };
    expect(
      dex.hasEnoughLiquidity(
        legacy,
        value,
        { address: legacy.token0, decimals: 18 },
        100n,
        150n,
        SwapSide.SELL,
      ),
    ).toBe(true);
    expect(
      dex.hasEnoughLiquidity(
        legacy,
        value,
        { address: legacy.token1, decimals: 18 },
        100n,
        31n,
        SwapSide.SELL,
      ),
    ).toBe(false);
    expect(
      dex.hasEnoughLiquidity(
        legacy,
        value,
        { address: legacy.token1, decimals: 18 },
        31n,
        100n,
        SwapSide.BUY,
      ),
    ).toBe(false);
  });
});
