import { Interface } from '@ethersproject/abi';
import { hexDataSlice } from '@ethersproject/bytes';
import {
  ETHER_ADDRESS,
  NULL_ADDRESS,
  Network,
  SwapSide,
} from '../../../../constants';
import { IDexHelper } from '../../../../dex-helper';
import { MultiCallParams } from '../../../../lib/multi-wrapper';
import { Logger, Token } from '../../../../types';
import { ifaces } from '../../../woo-fi-v2/utils';
import { UniswapV4 } from '../../uniswap-v4';
import {
  getPrefundedAmountPosition,
  swapExactInputCalldata,
} from '../../encoder';
import {
  POLYGON_STATE_VIEW,
  WOOFI_POLYGON_HOOK,
  WOOFI_POLYGON_POOLS,
} from './config';
import {
  INT128_MAX,
  WooFiPolygonState,
  getPoolReserves,
  quoteExactInput,
} from './math';
import { WooFiPolygonHook } from './woofi-polygon-hook';
import fixture from './testdata/polygon-pools.json';

const WPOL_POLYGON = '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270';
const POLYGON_MULTICALL = '0x275617327c958bd06b5d6b871e7f491d76113dd8';

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger;

function createMockDexHelper(
  aggregate: jest.Mock,
  blockNumber = fixture.block,
): IDexHelper {
  return {
    config: {
      data: {
        network: Network.POLYGON,
        wrappedNativeTokenAddress: WPOL_POLYGON,
        multicallV2Address: POLYGON_MULTICALL,
        isHTTPS: false,
      },
    },
    multiContract: {
      options: {
        address: POLYGON_MULTICALL,
      },
    },
    cache: {
      get: jest.fn(async () => null),
      setex: jest.fn(async () => 'OK'),
      ttl: jest.fn(async () => -1),
      hget: jest.fn(async () => null),
      hset: jest.fn(async () => 0),
      rawget: jest.fn(async () => null),
      rawset: jest.fn(async () => 'OK'),
    },
    httpRequest: {
      post: jest.fn(async () => ({ data: { pools: [] } })),
      get: jest.fn(async () => ({})),
    },
    provider: {
      getBlockNumber: jest.fn(async () => blockNumber),
    },
    multiWrapper: {
      aggregate,
    },
    getLogger: () => noopLogger,
    getUsdTokenAmounts: jest.fn(async (pairs: [string, bigint | null][]) =>
      pairs.map(([, amt]) => Number((amt ?? 0n) > 0n ? 1000 : 0)),
    ),
    blockManager: {
      subscribeToLogs: jest.fn(),
    },
    web3Provider: {
      eth: {
        Contract: jest.fn(),
      },
    },
  } as unknown as IDexHelper;
}

const hookIface = new Interface([
  'function wooPP() view returns (address)',
  'function feePips() view returns (uint24)',
  'function protocolFeeMultiplier() view returns (uint24)',
  'function tokenJar() view returns (address)',
  'function pollTokenJar() returns (address)',
]);
const wooExtraIface = new Interface([
  'function quoteToken() view returns (address)',
  'function wooracle() view returns (address)',
  'function balance(address) view returns (uint256)',
]);
const oracleExtraIface = new Interface([
  'function staleDuration() view returns (uint256)',
]);
const multicallIface = new Interface([
  'function getCurrentBlockTimestamp() view returns (uint256)',
]);
const stateViewIface = new Interface([
  'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
]);

function buildFixtureState(
  overrides: Partial<WooFiPolygonState> = {},
): WooFiPolygonState {
  const tokenInfos = Object.fromEntries(
    Object.entries(fixture.tokenInfos).map(([token, info]) => [
      token,
      {
        reserve: BigInt(info.reserve),
        feeRate: BigInt(info.feeRate),
        maxGamma: BigInt(info.maxGamma),
        maxNotionalSwap: BigInt(info.maxNotionalSwap),
        capBal: BigInt(info.capBal),
      },
    ]),
  );
  const decimals = Object.fromEntries(
    Object.entries(fixture.decimals).map(([token, dec]) => [
      token,
      {
        priceDec: BigInt(dec.priceDec),
        quoteDec: BigInt(dec.quoteDec),
        baseDec: BigInt(dec.baseDec),
      },
    ]),
  );
  const balances = Object.fromEntries(
    Object.entries(fixture.balances).map(([token, bal]) => [
      token,
      BigInt(bal),
    ]),
  );
  const tokenStates = Object.fromEntries(
    Object.entries(fixture.tokenStates).map(([token, st]) => [
      token,
      {
        price: BigInt(st.price),
        spread: BigInt(st.spread),
        coeff: BigInt(st.coeff),
        woFeasible: st.woFeasible,
      },
    ]),
  );
  const initializedPools = new Set(fixture.pools.map(p => p.id));

  return {
    quoteToken: fixture.quoteToken,
    wooState: {
      tokenInfos,
      tokenStates,
      decimals,
      oracleTimestamp: BigInt(fixture.oracleTimestamp),
      isPaused: fixture.isPaused,
    },
    balances,
    feePips: BigInt(fixture.feePips),
    protocolFees: {},
    initializedPools,
    staleDuration: BigInt(fixture.staleDuration),
    blockTimestamp: BigInt(fixture.blockTimestamp),
    ...overrides,
  };
}

type MockRpcOverrides = {
  isPaused?: boolean;
  protocolFeeByPool?: Record<string, number>;
  tokenJar?: string;
  polledTokenJar?: string;
  woFeasibleOverride?: Record<string, boolean>;
  blockTimestamp?: number | string | bigint;
  failOnce?: boolean;
};

function createMockAggregate(overrides: MockRpcOverrides = {}) {
  let failedOnce = false;
  return jest.fn(async (calls: MultiCallParams<unknown>[]) => {
    if (overrides.failOnce && !failedOnce) {
      failedOnce = true;
      throw new Error('simulated RPC timeout');
    }

    return calls.map(c => {
      const target = c.target.toLowerCase();
      const selector = c.callData.slice(0, 10);
      let raw: string;

      if (target === WOOFI_POLYGON_HOOK) {
        if (selector === hookIface.getSighash('wooPP')) {
          raw = hookIface.encodeFunctionResult('wooPP', [fixture.wooPP]);
        } else if (selector === hookIface.getSighash('feePips')) {
          raw = hookIface.encodeFunctionResult('feePips', [fixture.feePips]);
        } else if (selector === hookIface.getSighash('protocolFeeMultiplier')) {
          raw = hookIface.encodeFunctionResult('protocolFeeMultiplier', [
            fixture.protocolFeeMultiplier,
          ]);
        } else if (selector === hookIface.getSighash('tokenJar')) {
          raw = hookIface.encodeFunctionResult('tokenJar', [
            overrides.tokenJar ?? fixture.tokenJar,
          ]);
        } else if (selector === hookIface.getSighash('pollTokenJar')) {
          raw = hookIface.encodeFunctionResult('pollTokenJar', [
            overrides.polledTokenJar ?? fixture.tokenJar,
          ]);
        } else {
          throw new Error(`Unexpected hook call ${selector}`);
        }
      } else if (target === fixture.wooPP) {
        if (selector === wooExtraIface.getSighash('quoteToken')) {
          raw = wooExtraIface.encodeFunctionResult('quoteToken', [
            fixture.quoteToken,
          ]);
        } else if (selector === ifaces.PPV2.getSighash('paused')) {
          raw = ifaces.PPV2.encodeFunctionResult('paused', [
            overrides.isPaused ?? fixture.isPaused,
          ]);
        } else if (selector === wooExtraIface.getSighash('wooracle')) {
          raw = wooExtraIface.encodeFunctionResult('wooracle', [
            fixture.wooracle,
          ]);
        } else if (selector === ifaces.PPV2.getSighash('tokenInfos')) {
          const [token] = ifaces.PPV2.decodeFunctionData(
            'tokenInfos',
            c.callData,
          );
          const info =
            fixture.tokenInfos[
              (token as string).toLowerCase() as keyof typeof fixture.tokenInfos
            ];
          raw = ifaces.PPV2.encodeFunctionResult('tokenInfos', [
            info.reserve,
            info.feeRate,
            info.maxGamma,
            info.maxNotionalSwap,
            info.capBal,
          ]);
        } else if (selector === ifaces.PPV2.getSighash('decimalInfo')) {
          const [token] = ifaces.PPV2.decodeFunctionData(
            'decimalInfo',
            c.callData,
          );
          const dec =
            fixture.decimals[
              (token as string).toLowerCase() as keyof typeof fixture.decimals
            ];
          raw = ifaces.PPV2.encodeFunctionResult('decimalInfo', [
            {
              priceDec: dec.priceDec,
              quoteDec: dec.quoteDec,
              baseDec: dec.baseDec,
            },
          ]);
        } else if (selector === wooExtraIface.getSighash('balance')) {
          const [token] = wooExtraIface.decodeFunctionData(
            'balance',
            c.callData,
          );
          const bal =
            fixture.balances[
              (token as string).toLowerCase() as keyof typeof fixture.balances
            ];
          raw = wooExtraIface.encodeFunctionResult('balance', [bal]);
        } else {
          throw new Error(`Unexpected wooPP call ${selector}`);
        }
      } else if (target === fixture.wooracle) {
        if (selector === ifaces.oracleV2.getSighash('timestamp')) {
          raw = ifaces.oracleV2.encodeFunctionResult('timestamp', [
            fixture.oracleTimestamp,
          ]);
        } else if (selector === oracleExtraIface.getSighash('staleDuration')) {
          raw = oracleExtraIface.encodeFunctionResult('staleDuration', [
            fixture.staleDuration,
          ]);
        } else if (selector === ifaces.oracleV2.getSighash('state')) {
          const [token] = ifaces.oracleV2.decodeFunctionData(
            'state',
            c.callData,
          );
          const key = (token as string).toLowerCase();
          const st =
            fixture.tokenStates[key as keyof typeof fixture.tokenStates];
          const woFeasible =
            overrides.woFeasibleOverride?.[key] ?? st.woFeasible;
          raw = ifaces.oracleV2.encodeFunctionResult('state', [
            {
              price: st.price,
              spread: st.spread,
              coeff: st.coeff,
              woFeasible,
            },
          ]);
        } else {
          throw new Error(`Unexpected wooracle call ${selector}`);
        }
      } else if (target === POLYGON_MULTICALL) {
        if (
          selector === multicallIface.getSighash('getCurrentBlockTimestamp')
        ) {
          raw = multicallIface.encodeFunctionResult(
            'getCurrentBlockTimestamp',
            [overrides.blockTimestamp ?? fixture.blockTimestamp],
          );
        } else {
          throw new Error(`Unexpected multicall call ${selector}`);
        }
      } else if (target === POLYGON_STATE_VIEW) {
        const [poolId] = stateViewIface.decodeFunctionData(
          'getSlot0',
          c.callData,
        );
        const pool = fixture.pools.find(
          p => p.id === (poolId as string).toLowerCase(),
        )!;
        raw = stateViewIface.encodeFunctionResult('getSlot0', [
          pool.slot0.sqrtPriceX96,
          pool.slot0.tick,
          overrides.protocolFeeByPool?.[pool.id] ?? pool.slot0.protocolFee,
          pool.slot0.lpFee,
        ]);
      } else {
        throw new Error(`Unexpected target ${target}`);
      }

      return c.decodeFunction!({ success: true, returnData: raw });
    });
  });
}

describe('WooFiPolygonHook (Polygon WooPPV2Aggregator)', () => {
  it('matches all 40 live Polygon V4Quoter/hook.quote outputs to 0 wei', () => {
    const state = buildFixtureState();

    for (const pool of fixture.pools) {
      for (const q of pool.quotes) {
        const out = quoteExactInput(
          state,
          pool.id,
          pool.token0,
          pool.token1,
          q.zeroForOne,
          BigInt(q.amountIn),
          noopLogger,
        );
        expect(out).toBe(BigInt(q.amountOut));
      }
    }
  });

  it('does not mutate cached tokenStates across base-to-base and quote swaps', () => {
    const state = buildFixtureState();
    const wethUsdt0 = fixture.pools[0];
    const usdcWeth = fixture.pools[1];

    const originalWethSpread =
      state.wooState.tokenStates[wethUsdt0.token0].spread;
    const originalUsdt0Spread =
      state.wooState.tokenStates[wethUsdt0.token1].spread;

    const firstBaseToBase = quoteExactInput(
      state,
      wethUsdt0.id,
      wethUsdt0.token0,
      wethUsdt0.token1,
      true,
      BigInt(wethUsdt0.quotes[2].amountIn),
      noopLogger,
    );
    const quoteToBase = quoteExactInput(
      state,
      usdcWeth.id,
      usdcWeth.token0,
      usdcWeth.token1,
      true,
      BigInt(usdcWeth.quotes[2].amountIn),
      noopLogger,
    );
    const secondBaseToBase = quoteExactInput(
      state,
      wethUsdt0.id,
      wethUsdt0.token0,
      wethUsdt0.token1,
      true,
      BigInt(wethUsdt0.quotes[2].amountIn),
      noopLogger,
    );

    expect(state.wooState.tokenStates[wethUsdt0.token0].spread).toBe(
      originalWethSpread,
    );
    expect(state.wooState.tokenStates[wethUsdt0.token1].spread).toBe(
      originalUsdt0Spread,
    );
    expect(firstBaseToBase).toBe(BigInt(wethUsdt0.quotes[2].amountOut));
    expect(quoteToBase).toBe(BigInt(usdcWeth.quotes[2].amountOut));
    expect(secondBaseToBase).toBe(firstBaseToBase);
  });

  it('rejects paused state, stale oracle, infeasible oracle, capBal, and insufficient reserves', () => {
    const baseState = buildFixtureState();
    const usdcWeth = fixture.pools[1];
    const validIn = BigInt(usdcWeth.quotes[2].amountIn);

    // Paused
    const paused = buildFixtureState({
      wooState: { ...baseState.wooState, isPaused: true },
    });
    expect(
      getPoolReserves(paused, usdcWeth.id, usdcWeth.token0, usdcWeth.token1),
    ).toBeNull();
    expect(
      quoteExactInput(
        paused,
        usdcWeth.id,
        usdcWeth.token0,
        usdcWeth.token1,
        true,
        validIn,
        noopLogger,
      ),
    ).toBeNull();

    // Stale oracle
    const stale = buildFixtureState({
      blockTimestamp:
        BigInt(fixture.oracleTimestamp) + BigInt(fixture.staleDuration) + 1n,
    });
    expect(
      getPoolReserves(stale, usdcWeth.id, usdcWeth.token0, usdcWeth.token1),
    ).toBeNull();
    expect(
      quoteExactInput(
        stale,
        usdcWeth.id,
        usdcWeth.token0,
        usdcWeth.token1,
        true,
        validIn,
        noopLogger,
      ),
    ).toBeNull();

    // Infeasible oracle
    const infeasible = buildFixtureState();
    infeasible.wooState.tokenStates[usdcWeth.token1].woFeasible = false;
    expect(
      getPoolReserves(
        infeasible,
        usdcWeth.id,
        usdcWeth.token0,
        usdcWeth.token1,
      ),
    ).toBeNull();
    expect(
      quoteExactInput(
        infeasible,
        usdcWeth.id,
        usdcWeth.token0,
        usdcWeth.token1,
        true,
        validIn,
        noopLogger,
      ),
    ).toBeNull();

    // Input capBal exceeded against live balance
    const capBalExceeded = buildFixtureState();
    capBalExceeded.balances[usdcWeth.token0] =
      capBalExceeded.wooState.tokenInfos[usdcWeth.token0].capBal - validIn + 1n;
    expect(
      quoteExactInput(
        capBalExceeded,
        usdcWeth.id,
        usdcWeth.token0,
        usdcWeth.token1,
        true,
        validIn,
        noopLogger,
      ),
    ).toBeNull();

    // Output balance insufficient
    const lowOutBal = buildFixtureState();
    lowOutBal.balances[usdcWeth.token1] = 1n;
    expect(
      quoteExactInput(
        lowOutBal,
        usdcWeth.id,
        usdcWeth.token0,
        usdcWeth.token1,
        true,
        validIn,
        noopLogger,
      ),
    ).toBeNull();

    // Zero and > INT128_MAX inputs
    expect(
      quoteExactInput(
        baseState,
        usdcWeth.id,
        usdcWeth.token0,
        usdcWeth.token1,
        true,
        0n,
        noopLogger,
      ),
    ).toBeNull();
    expect(
      quoteExactInput(
        baseState,
        usdcWeth.id,
        usdcWeth.token0,
        usdcWeth.token1,
        true,
        INT128_MAX + 1n,
        noopLogger,
      ),
    ).toBeNull();
  });

  it('applies Uniswap protocol fee rounding up via tokenJar / pollTokenJar', async () => {
    const usdcWeth = fixture.pools[1];
    // raw zeroForOne fee = 10 -> effective = 10 * 25 = 250 pips (2.5 bp)
    const dexHelper = createMockDexHelper(
      createMockAggregate({
        protocolFeeByPool: { [usdcWeth.id]: 10 },
        tokenJar: NULL_ADDRESS,
        polledTokenJar: fixture.tokenJar,
      }),
    );

    const hook = new WooFiPolygonHook(dexHelper, Network.POLYGON, noopLogger);
    const amountIn = BigInt(usdcWeth.quotes[2].amountIn);
    const baseOut = BigInt(usdcWeth.quotes[2].amountOut);
    const expectedFee = (baseOut * 250n + 999_999n) / 1_000_000n;

    const res = await hook.quoteExactInput(
      usdcWeth.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(res).not.toBeNull();
    expect(res!.prices[0]).toBe(baseOut - expectedFee);
  });

  it('evicts failed RPC snapshots so retries at the same block succeed', async () => {
    const dexHelper = createMockDexHelper(
      createMockAggregate({ failOnce: true }),
    );

    const hook = new WooFiPolygonHook(dexHelper, Network.POLYGON, noopLogger);
    const usdcWeth = fixture.pools[1];
    const amountIn = BigInt(usdcWeth.quotes[2].amountIn);

    const first = await hook.quoteExactInput(
      usdcWeth.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(first).toBeNull();

    const retry = await hook.quoteExactInput(
      usdcWeth.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(retry).not.toBeNull();
    expect(retry!.prices[0]).toBe(BigInt(usdcWeth.quotes[2].amountOut));
  });

  it('populates blockTimestamp from multicall and rejects stale live snapshots even when woFeasible is true', async () => {
    const usdcWeth = fixture.pools[1];
    const amountIn = BigInt(usdcWeth.quotes[2].amountIn);
    const maxFreshTimestamp =
      BigInt(fixture.oracleTimestamp) + BigInt(fixture.staleDuration);

    // At the exact boundary (blockTimestamp === oracleTimestamp + staleDuration), snapshot is fresh.
    const freshAggregate = createMockAggregate({
      blockTimestamp: maxFreshTimestamp,
      woFeasibleOverride: { [usdcWeth.token1]: true },
    });
    const freshHook = new WooFiPolygonHook(
      createMockDexHelper(freshAggregate),
      Network.POLYGON,
      noopLogger,
    );
    const freshQuote = await freshHook.quoteExactInput(
      usdcWeth.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(freshQuote).not.toBeNull();
    expect(freshQuote!.prices[0]).toBe(BigInt(usdcWeth.quotes[2].amountOut));
    expect(
      freshAggregate.mock.calls.some(([calls]: [MultiCallParams<unknown>[]]) =>
        calls.some(
          c =>
            c.target.toLowerCase() === POLYGON_MULTICALL &&
            c.callData ===
              multicallIface.encodeFunctionData('getCurrentBlockTimestamp', []),
        ),
      ),
    ).toBe(true);

    // One second past staleDuration, live snapshot must be rejected even with woFeasible === true.
    const staleHook = new WooFiPolygonHook(
      createMockDexHelper(
        createMockAggregate({
          blockTimestamp: maxFreshTimestamp + 1n,
          woFeasibleOverride: { [usdcWeth.token1]: true },
        }),
      ),
      Network.POLYGON,
      noopLogger,
    );
    expect(await staleHook.getReserves(usdcWeth.id, fixture.block)).toBeNull();
    expect(
      await staleHook.quoteExactInput(
        usdcWeth.id,
        true,
        [amountIn],
        fixture.block,
      ),
    ).toBeNull();
  });

  it('integrates with UniswapV4 on Polygon for SELL quotes, BUY rejection, prefunded calldata, and native POL/WPOL top pools', async () => {
    const dexHelper = createMockDexHelper(createMockAggregate());

    const dex = new UniswapV4(Network.POLYGON, 'UniswapV4', dexHelper);
    const usdcWeth = WOOFI_POLYGON_POOLS[1];
    const srcToken: Token = {
      address: usdcWeth.token0.address,
      decimals: Number(usdcWeth.token0.decimals),
    };
    const destToken: Token = {
      address: usdcWeth.token1.address,
      decimals: Number(usdcWeth.token1.decimals),
    };

    const sellPools = await dex.getPoolIdentifiers(
      srcToken,
      destToken,
      SwapSide.SELL,
      fixture.block,
    );
    expect(sellPools).toContain(usdcWeth.id);

    const buyPools = await dex.getPoolIdentifiers(
      srcToken,
      destToken,
      SwapSide.BUY,
      fixture.block,
    );
    expect(buyPools).not.toContain(usdcWeth.id);

    const amountIn = BigInt(fixture.pools[1].quotes[2].amountIn);
    const sellPrices = await dex.getPricesVolume(
      srcToken,
      destToken,
      [0n, amountIn],
      SwapSide.SELL,
      fixture.block,
      [usdcWeth.id],
    );
    expect(sellPrices).not.toBeNull();
    expect(sellPrices![0].prices[1]).toBe(
      BigInt(fixture.pools[1].quotes[2].amountOut),
    );

    const buyPrices = await dex.getPricesVolume(
      srcToken,
      destToken,
      [0n, amountIn],
      SwapSide.BUY,
      fixture.block,
      [usdcWeth.id],
    );
    expect(buyPrices).toEqual([]);

    // Prefunded SETTLE -> SWAP -> TAKE calldata with exact insertFromAmountPos
    const dexParam = dex.getDexParam(
      srcToken.address,
      destToken.address,
      amountIn.toString(),
      '1',
      '0x1111111111111111111111111111111111111111',
      sellPrices![0].data,
      SwapSide.SELL,
    );
    expect(dexParam.insertFromAmountPos).toBeDefined();
    expect(dexParam.insertFromAmountPos).toBe(
      getPrefundedAmountPosition(dexParam.exchangeData),
    );
    const encodedAmount = BigInt(
      hexDataSlice(
        dexParam.exchangeData,
        dexParam.insertFromAmountPos!,
        dexParam.insertFromAmountPos! + 32,
      ),
    );
    expect(encodedAmount).toBe(amountIn);

    // Multi-hop PathKey must preserve PathKey.hooks
    const multihopCalldata = swapExactInputCalldata(
      srcToken.address,
      destToken.address,
      {
        path: [
          {
            tokenIn: srcToken.address,
            tokenOut: destToken.address,
            zeroForOne: true,
            pool: sellPrices![0].data.path[0].pool,
          },
          {
            tokenIn: destToken.address,
            tokenOut: WOOFI_POLYGON_POOLS[0].token1.address,
            zeroForOne: true,
            pool: {
              id: WOOFI_POLYGON_POOLS[0].id,
              key: {
                currency0: WOOFI_POLYGON_POOLS[0].token0.address,
                currency1: WOOFI_POLYGON_POOLS[0].token1.address,
                fee: WOOFI_POLYGON_POOLS[0].fee,
                tickSpacing: Number(WOOFI_POLYGON_POOLS[0].tickSpacing),
                hooks: WOOFI_POLYGON_HOOK,
              },
            },
          },
        ],
      },
      amountIn,
      0n,
      '0x1111111111111111111111111111111111111111',
      dexHelper.config.data.wrappedNativeTokenAddress.toLowerCase(),
      true,
    );
    expect(multihopCalldata.toLowerCase()).toContain(
      WOOFI_POLYGON_HOOK.slice(2),
    );

    // getTopPoolsForToken discovers WOOFi Polygon pools for USDC
    const topPools = await dex.getTopPoolsForToken(srcToken.address, 10);
    expect(topPools.map(p => p.address)).toContain(usdcWeth.id);

    // Native POL (ETHER_ADDRESS) must also match wrapped-native (WPOL) external hook pools
    const wpol = dexHelper.config.data.wrappedNativeTokenAddress.toLowerCase();
    const syntheticWpolPoolId =
      '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const syntheticPool = {
      id: syntheticWpolPoolId,
      fee: '8388608',
      tickSpacing: '1',
      hooks: WOOFI_POLYGON_HOOK,
      token0: { address: wpol, decimals: 18 },
      token1: { address: srcToken.address, decimals: 6 },
    };
    (
      dex as unknown as {
        poolManager: {
          externalLiquidityPools: unknown[];
          getExternalLiquidityHook: (addr: string) => {
            getReserves: (
              id: string,
              block: number,
            ) => Promise<[bigint, bigint]>;
          };
        };
      }
    ).poolManager.externalLiquidityPools = [syntheticPool];
    const origGetHook = (
      dex as unknown as {
        poolManager: { getExternalLiquidityHook: (addr: string) => unknown };
      }
    ).poolManager.getExternalLiquidityHook.bind(
      (dex as unknown as { poolManager: unknown }).poolManager,
    );
    (
      dex as unknown as {
        poolManager: { getExternalLiquidityHook: (addr: string) => unknown };
      }
    ).poolManager.getExternalLiquidityHook = (addr: string) => {
      if (addr.toLowerCase() === WOOFI_POLYGON_HOOK) {
        return {
          getReserves: async (id: string) =>
            id === syntheticWpolPoolId ? [10n ** 18n, 10n ** 6n] : null,
        };
      }
      return origGetHook(addr);
    };

    const polTopPools = await dex.getTopPoolsForToken(ETHER_ADDRESS, 10);
    expect(polTopPools.map(p => p.address)).toContain(syntheticWpolPoolId);
    expect(polTopPools[0].connectorTokens[0].address).toBe(srcToken.address);
    expect(polTopPools[0].liquidityUSD).toBeGreaterThan(0);
  });
});
