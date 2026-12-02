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
  OPTIMISM_STATE_VIEW,
  WOOFI_OPTIMISM_HOOK,
  WOOFI_OPTIMISM_POOLS,
} from './config';
import {
  INT128_MAX,
  WooFiOptimismState,
  getPoolReserves,
  quoteExactInput,
} from './math';
import { WooFiOptimismHook } from './woofi-optimism-hook';
import fixture from './testdata/optimism-pools.json';

const WETH_OPTIMISM = '0x4200000000000000000000000000000000000006';
const OPTIMISM_MULTICALL = '0x2dc0e2aa608532da689e89e237df582b783e552c';
const TEST_TOKEN_JAR = '0x2222222222222222222222222222222222222222';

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
        network: Network.OPTIMISM,
        wrappedNativeTokenAddress: WETH_OPTIMISM,
        multicallV2Address: OPTIMISM_MULTICALL,
        isHTTPS: false,
      },
    },
    multiContract: {
      options: {
        address: OPTIMISM_MULTICALL,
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
      querySubgraph: jest.fn(async () => ({
        data: { pools0: [], pools1: [] },
      })),
    },
    provider: {
      _isProvider: true,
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
  overrides: Partial<WooFiOptimismState> = {},
): WooFiOptimismState {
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
  failPausedCall?: boolean;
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

      if (target === WOOFI_OPTIMISM_HOOK) {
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
          if (overrides.failPausedCall) {
            return c.decodeFunction!({ success: false, returnData: '0x' });
          }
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
      } else if (target === OPTIMISM_MULTICALL) {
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
      } else if (target === OPTIMISM_STATE_VIEW) {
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

describe('WooFiOptimismHook (Optimism WooPPV2Aggregator)', () => {
  it('matches all 40 live Optimism V4Quoter outputs across all 5 pairs to 0 wei', () => {
    const state = buildFixtureState();
    let count = 0;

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
        count++;
      }
    }
    expect(count).toBe(40);
  });

  it('does not mutate cached tokenStates across live base-to-base (WETH/USDT) and base-to-quote swaps', () => {
    const state = buildFixtureState();
    const wethUsdt = fixture.pools.find(p => p.pair === 'WETH/USDT')!;
    const usdcWeth = fixture.pools.find(p => p.pair === 'USDC/WETH')!;
    const usdcUsdt = fixture.pools.find(p => p.pair === 'USDC/USDT')!;

    const originalWethSpread =
      state.wooState.tokenStates[wethUsdt.token0].spread;
    const originalUsdtSpread =
      state.wooState.tokenStates[wethUsdt.token1].spread;

    const firstBaseToBase = quoteExactInput(
      state,
      wethUsdt.id,
      wethUsdt.token0,
      wethUsdt.token1,
      true,
      BigInt(wethUsdt.quotes[2].amountIn),
      noopLogger,
    );
    const wethToUsdc = quoteExactInput(
      state,
      usdcWeth.id,
      usdcWeth.token0,
      usdcWeth.token1,
      false,
      BigInt(usdcWeth.quotes[6].amountIn),
      noopLogger,
    );
    const usdtToUsdc = quoteExactInput(
      state,
      usdcUsdt.id,
      usdcUsdt.token0,
      usdcUsdt.token1,
      false,
      BigInt(usdcUsdt.quotes[6].amountIn),
      noopLogger,
    );
    const secondBaseToBase = quoteExactInput(
      state,
      wethUsdt.id,
      wethUsdt.token0,
      wethUsdt.token1,
      true,
      BigInt(wethUsdt.quotes[2].amountIn),
      noopLogger,
    );

    expect(state.wooState.tokenStates[wethUsdt.token0].spread).toBe(
      originalWethSpread,
    );
    expect(state.wooState.tokenStates[wethUsdt.token1].spread).toBe(
      originalUsdtSpread,
    );
    expect(firstBaseToBase).toBe(BigInt(wethUsdt.quotes[2].amountOut));
    expect(wethToUsdc).toBe(BigInt(usdcWeth.quotes[6].amountOut));
    expect(usdtToUsdc).toBe(BigInt(usdcUsdt.quotes[6].amountOut));
    expect(secondBaseToBase).toBe(firstBaseToBase);
  });

  it('rejects paused state, stale oracle, infeasible oracle, capBal, insufficient reserves, and invalid amounts', () => {
    const baseState = buildFixtureState();
    const usdcWeth = fixture.pools.find(p => p.pair === 'USDC/WETH')!;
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

    // Zero, negative, and > INT128_MAX inputs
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
        -1n,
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

  it('fails closed when paused() multicall subcall fails', async () => {
    const dexHelper = createMockDexHelper(
      createMockAggregate({ failPausedCall: true }),
    );
    const hook = new WooFiOptimismHook(dexHelper, Network.OPTIMISM, noopLogger);
    const usdcWeth = fixture.pools.find(p => p.pair === 'USDC/WETH')!;
    const amountIn = BigInt(usdcWeth.quotes[2].amountIn);

    const res = await hook.quoteExactInput(
      usdcWeth.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(res).toBeNull();
  });

  it('applies Uniswap protocol fee rounding up via tokenJar and pollTokenJar fallback', async () => {
    const usdcWeth = fixture.pools.find(p => p.pair === 'USDC/WETH')!;
    const amountIn = BigInt(usdcWeth.quotes[2].amountIn);
    const baseOut = BigInt(usdcWeth.quotes[2].amountOut);
    // raw zeroForOne fee = 10 -> effective = 10 * 25 = 250 pips (2.5 bp)
    const expectedFee = (baseOut * 250n + 999_999n) / 1_000_000n;

    // Direct non-zero tokenJar (live Optimism configuration)
    const directHelper = createMockDexHelper(
      createMockAggregate({
        protocolFeeByPool: { [usdcWeth.id]: 10 },
      }),
    );
    const directHook = new WooFiOptimismHook(
      directHelper,
      Network.OPTIMISM,
      noopLogger,
    );
    const directRes = await directHook.quoteExactInput(
      usdcWeth.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(directRes).not.toBeNull();
    expect(directRes!.prices[0]).toBe(baseOut - expectedFee);

    // Zero tokenJar falling back to pollTokenJar()
    const fallbackHelper = createMockDexHelper(
      createMockAggregate({
        protocolFeeByPool: { [usdcWeth.id]: 10 },
        tokenJar: NULL_ADDRESS,
        polledTokenJar: TEST_TOKEN_JAR,
      }),
    );
    const fallbackHook = new WooFiOptimismHook(
      fallbackHelper,
      Network.OPTIMISM,
      noopLogger,
    );
    const fallbackRes = await fallbackHook.quoteExactInput(
      usdcWeth.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(fallbackRes).not.toBeNull();
    expect(fallbackRes!.prices[0]).toBe(baseOut - expectedFee);
  });

  it('evicts failed RPC snapshots so retries at the same block succeed', async () => {
    const dexHelper = createMockDexHelper(
      createMockAggregate({ failOnce: true }),
    );

    const hook = new WooFiOptimismHook(dexHelper, Network.OPTIMISM, noopLogger);
    const usdcWeth = fixture.pools.find(p => p.pair === 'USDC/WETH')!;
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
    const usdcWeth = fixture.pools.find(p => p.pair === 'USDC/WETH')!;
    const baseToken =
      usdcWeth.token0 === fixture.quoteToken
        ? usdcWeth.token1
        : usdcWeth.token0;
    const amountIn = BigInt(usdcWeth.quotes[2].amountIn);
    const maxFreshTimestamp =
      BigInt(fixture.oracleTimestamp) + BigInt(fixture.staleDuration);

    // At the exact boundary (blockTimestamp === oracleTimestamp + staleDuration), snapshot is fresh.
    const freshAggregate = createMockAggregate({
      blockTimestamp: maxFreshTimestamp,
      woFeasibleOverride: { [baseToken]: true },
    });
    const freshHook = new WooFiOptimismHook(
      createMockDexHelper(freshAggregate),
      Network.OPTIMISM,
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
            c.target.toLowerCase() === OPTIMISM_MULTICALL &&
            c.callData ===
              multicallIface.encodeFunctionData('getCurrentBlockTimestamp', []),
        ),
      ),
    ).toBe(true);

    // One second past staleDuration, live snapshot must be rejected even with woFeasible === true.
    const staleHook = new WooFiOptimismHook(
      createMockDexHelper(
        createMockAggregate({
          blockTimestamp: maxFreshTimestamp + 1n,
          woFeasibleOverride: { [baseToken]: true },
        }),
      ),
      Network.OPTIMISM,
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

  it('integrates with UniswapV4 on Optimism for SELL quotes, native ETH/WETH matching, BUY rejection, prefunded calldata, multi-hop PathKey.hooks, and getTopPoolsForToken', async () => {
    const dexHelper = createMockDexHelper(createMockAggregate());

    const dex = new UniswapV4(Network.OPTIMISM, 'UniswapV4', dexHelper);
    const wethUsdt = WOOFI_OPTIMISM_POOLS.find(
      p => p.token0.address === WETH_OPTIMISM,
    )!;
    const usdcWeth = WOOFI_OPTIMISM_POOLS.find(
      p => p.token1.address === WETH_OPTIMISM,
    )!;
    const usdcOp = WOOFI_OPTIMISM_POOLS.find(
      p => p.id === fixture.pools.find(fp => fp.pair === 'USDC/OP')!.id,
    )!;
    const usdcWethFixture = fixture.pools.find(p => p.pair === 'USDC/WETH')!;
    const wethUsdtFixture = fixture.pools.find(p => p.pair === 'WETH/USDT')!;

    const usdcToken: Token = {
      address: usdcWeth.token0.address,
      decimals: Number(usdcWeth.token0.decimals),
    };
    const wethToken: Token = {
      address: usdcWeth.token1.address,
      decimals: Number(usdcWeth.token1.decimals),
    };
    const nativeEthToken: Token = {
      address: ETHER_ADDRESS,
      decimals: 18,
    };

    const sellPools = await dex.getPoolIdentifiers(
      usdcToken,
      wethToken,
      SwapSide.SELL,
      fixture.block,
    );
    expect(sellPools).toContain(usdcWeth.id);

    const buyPools = await dex.getPoolIdentifiers(
      usdcToken,
      wethToken,
      SwapSide.BUY,
      fixture.block,
    );
    expect(buyPools).not.toContain(usdcWeth.id);

    const amountIn = BigInt(usdcWethFixture.quotes[2].amountIn);
    const sellPrices = await dex.getPricesVolume(
      usdcToken,
      wethToken,
      [0n, amountIn],
      SwapSide.SELL,
      fixture.block,
      [usdcWeth.id],
    );
    expect(sellPrices).not.toBeNull();
    expect(sellPrices![0].prices[1]).toBe(
      BigInt(usdcWethFixture.quotes[2].amountOut),
    );

    // Native ETH quotes route through WETH-backed WOOFi pools
    const ethIn = BigInt(usdcWethFixture.quotes[6].amountIn);
    const ethSellPools = await dex.getPoolIdentifiers(
      nativeEthToken,
      usdcToken,
      SwapSide.SELL,
      fixture.block,
    );
    expect(ethSellPools).toContain(usdcWeth.id);

    const ethToUsdcPrices = await dex.getPricesVolume(
      nativeEthToken,
      usdcToken,
      [0n, ethIn],
      SwapSide.SELL,
      fixture.block,
      [usdcWeth.id],
    );
    expect(ethToUsdcPrices).not.toBeNull();
    expect(ethToUsdcPrices![0].prices[1]).toBe(
      BigInt(usdcWethFixture.quotes[6].amountOut),
    );

    const buyPrices = await dex.getPricesVolume(
      usdcToken,
      wethToken,
      [0n, amountIn],
      SwapSide.BUY,
      fixture.block,
      [usdcWeth.id],
    );
    expect(buyPrices).toEqual([]);

    // Prefunded SETTLE -> SWAP -> TAKE calldata with exact insertFromAmountPos
    const dexParam = dex.getDexParam(
      usdcToken.address,
      wethToken.address,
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
      usdcToken.address,
      wethUsdtFixture.token1,
      {
        path: [
          {
            tokenIn: usdcToken.address,
            tokenOut: wethToken.address,
            zeroForOne: true,
            pool: {
              id: usdcWeth.id,
              key: {
                currency0: usdcWeth.token0.address,
                currency1: usdcWeth.token1.address,
                fee: usdcWeth.fee,
                tickSpacing: Number(usdcWeth.tickSpacing),
                hooks: WOOFI_OPTIMISM_HOOK,
              },
            },
          },
          {
            tokenIn: wethToken.address,
            tokenOut: wethUsdtFixture.token1,
            zeroForOne: true,
            pool: {
              id: wethUsdt.id,
              key: {
                currency0: wethUsdt.token0.address,
                currency1: wethUsdt.token1.address,
                fee: wethUsdt.fee,
                tickSpacing: Number(wethUsdt.tickSpacing),
                hooks: WOOFI_OPTIMISM_HOOK,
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
      WOOFI_OPTIMISM_HOOK.slice(2),
    );

    // getTopPoolsForToken discovers WOOFi Optimism pools for USDC, WETH, and native ETH
    const usdcTopPools = await dex.getTopPoolsForToken(usdcToken.address, 10);
    expect(usdcTopPools.map(p => p.address)).toContain(usdcWeth.id);
    expect(usdcTopPools.map(p => p.address)).toContain(usdcOp.id);

    const wethTopPools = await dex.getTopPoolsForToken(wethToken.address, 10);
    expect(wethTopPools.map(p => p.address)).toContain(usdcWeth.id);
    expect(wethTopPools.map(p => p.address)).toContain(wethUsdt.id);

    // Native ETH (ETHER_ADDRESS and NULL_ADDRESS) must match WETH pools and exclude non-WETH pools
    const ethTopPools = await dex.getTopPoolsForToken(ETHER_ADDRESS, 10);
    expect(ethTopPools.map(p => p.address)).toContain(usdcWeth.id);
    expect(ethTopPools.map(p => p.address)).toContain(wethUsdt.id);
    expect(ethTopPools.map(p => p.address)).not.toContain(usdcOp.id);

    const nullTopPools = await dex.getTopPoolsForToken(NULL_ADDRESS, 10);
    expect(nullTopPools.map(p => p.address)).toContain(usdcWeth.id);
    expect(nullTopPools.map(p => p.address)).toContain(wethUsdt.id);
    expect(nullTopPools.map(p => p.address)).not.toContain(usdcOp.id);
  });
});
