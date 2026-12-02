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
  AVALANCHE_STATE_VIEW,
  WOOFI_AVALANCHE_HOOK,
  WOOFI_AVALANCHE_POOLS,
} from './config';
import {
  INT128_MAX,
  WooFiAvalancheState,
  getPoolReserves,
  quoteExactInput,
} from './math';
import { WooFiAvalancheHook } from './woofi-avalanche-hook';
import fixture from './testdata/avalanche-pools.json';

const WAVAX_AVALANCHE = '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7';
const AVALANCHE_MULTICALL = '0xd7fc8ad069f95b6e2835f4deff03ef84241cf0e1';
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
        network: Network.AVALANCHE,
        wrappedNativeTokenAddress: WAVAX_AVALANCHE,
        multicallV2Address: AVALANCHE_MULTICALL,
        isHTTPS: false,
      },
    },
    multiContract: {
      options: {
        address: AVALANCHE_MULTICALL,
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
  overrides: Partial<WooFiAvalancheState> = {},
): WooFiAvalancheState {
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

      if (target === WOOFI_AVALANCHE_HOOK) {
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
      } else if (target === AVALANCHE_MULTICALL) {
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
      } else if (target === AVALANCHE_STATE_VIEW) {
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

describe('WooFiAvalancheHook (Avalanche WooPPV2Aggregator)', () => {
  it('matches all 40 live Avalanche V4Quoter outputs to 0 wei', () => {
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

  it('does not mutate cached tokenStates across base-to-base and quote swaps', () => {
    const state = buildFixtureState();
    const wethWavax = fixture.pools[2]; // base-to-base: WETH.e / WAVAX
    const wethUsdc = fixture.pools[0]; // base-to-quote: WETH.e / USDC

    const originalWethSpread =
      state.wooState.tokenStates[wethWavax.token0].spread;
    const originalWavaxSpread =
      state.wooState.tokenStates[wethWavax.token1].spread;

    const firstBaseToBase = quoteExactInput(
      state,
      wethWavax.id,
      wethWavax.token0,
      wethWavax.token1,
      true,
      BigInt(wethWavax.quotes[2].amountIn),
      noopLogger,
    );
    const baseToQuote = quoteExactInput(
      state,
      wethUsdc.id,
      wethUsdc.token0,
      wethUsdc.token1,
      true,
      BigInt(wethUsdc.quotes[2].amountIn),
      noopLogger,
    );
    const secondBaseToBase = quoteExactInput(
      state,
      wethWavax.id,
      wethWavax.token0,
      wethWavax.token1,
      true,
      BigInt(wethWavax.quotes[2].amountIn),
      noopLogger,
    );

    expect(state.wooState.tokenStates[wethWavax.token0].spread).toBe(
      originalWethSpread,
    );
    expect(state.wooState.tokenStates[wethWavax.token1].spread).toBe(
      originalWavaxSpread,
    );
    expect(firstBaseToBase).toBe(BigInt(wethWavax.quotes[2].amountOut));
    expect(baseToQuote).toBe(BigInt(wethUsdc.quotes[2].amountOut));
    expect(secondBaseToBase).toBe(firstBaseToBase);
  });

  it('rejects paused state, stale oracle, infeasible oracle, capBal, insufficient reserves, and invalid amounts', () => {
    const baseState = buildFixtureState();
    const wethUsdc = fixture.pools[0];
    const validIn = BigInt(wethUsdc.quotes[2].amountIn);

    // Paused
    const paused = buildFixtureState({
      wooState: { ...baseState.wooState, isPaused: true },
    });
    expect(
      getPoolReserves(paused, wethUsdc.id, wethUsdc.token0, wethUsdc.token1),
    ).toBeNull();
    expect(
      quoteExactInput(
        paused,
        wethUsdc.id,
        wethUsdc.token0,
        wethUsdc.token1,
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
      getPoolReserves(stale, wethUsdc.id, wethUsdc.token0, wethUsdc.token1),
    ).toBeNull();
    expect(
      quoteExactInput(
        stale,
        wethUsdc.id,
        wethUsdc.token0,
        wethUsdc.token1,
        true,
        validIn,
        noopLogger,
      ),
    ).toBeNull();

    // Infeasible oracle
    const infeasible = buildFixtureState();
    infeasible.wooState.tokenStates[wethUsdc.token0].woFeasible = false;
    expect(
      getPoolReserves(
        infeasible,
        wethUsdc.id,
        wethUsdc.token0,
        wethUsdc.token1,
      ),
    ).toBeNull();
    expect(
      quoteExactInput(
        infeasible,
        wethUsdc.id,
        wethUsdc.token0,
        wethUsdc.token1,
        true,
        validIn,
        noopLogger,
      ),
    ).toBeNull();

    // Input capBal exceeded against live balance
    const capBalExceeded = buildFixtureState();
    capBalExceeded.balances[wethUsdc.token0] =
      capBalExceeded.wooState.tokenInfos[wethUsdc.token0].capBal - validIn + 1n;
    expect(
      quoteExactInput(
        capBalExceeded,
        wethUsdc.id,
        wethUsdc.token0,
        wethUsdc.token1,
        true,
        validIn,
        noopLogger,
      ),
    ).toBeNull();

    // Output balance insufficient
    const lowOutBal = buildFixtureState();
    lowOutBal.balances[wethUsdc.token1] = 1n;
    expect(
      quoteExactInput(
        lowOutBal,
        wethUsdc.id,
        wethUsdc.token0,
        wethUsdc.token1,
        true,
        validIn,
        noopLogger,
      ),
    ).toBeNull();

    // Zero, negative, and > INT128_MAX inputs
    expect(
      quoteExactInput(
        baseState,
        wethUsdc.id,
        wethUsdc.token0,
        wethUsdc.token1,
        true,
        0n,
        noopLogger,
      ),
    ).toBeNull();
    expect(
      quoteExactInput(
        baseState,
        wethUsdc.id,
        wethUsdc.token0,
        wethUsdc.token1,
        true,
        -1n,
        noopLogger,
      ),
    ).toBeNull();
    expect(
      quoteExactInput(
        baseState,
        wethUsdc.id,
        wethUsdc.token0,
        wethUsdc.token1,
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
    const hook = new WooFiAvalancheHook(
      dexHelper,
      Network.AVALANCHE,
      noopLogger,
    );
    const wethUsdc = fixture.pools[0];
    const amountIn = BigInt(wethUsdc.quotes[2].amountIn);

    const res = await hook.quoteExactInput(
      wethUsdc.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(res).toBeNull();
  });

  it('applies Uniswap protocol fee rounding up via tokenJar / pollTokenJar', async () => {
    const wethUsdc = fixture.pools[0];
    // raw zeroForOne fee = 10 -> effective = 10 * 25 = 250 pips (2.5 bp)
    const dexHelper = createMockDexHelper(
      createMockAggregate({
        protocolFeeByPool: { [wethUsdc.id]: 10 },
        tokenJar: NULL_ADDRESS,
        polledTokenJar: TEST_TOKEN_JAR,
      }),
    );

    const hook = new WooFiAvalancheHook(
      dexHelper,
      Network.AVALANCHE,
      noopLogger,
    );
    const amountIn = BigInt(wethUsdc.quotes[2].amountIn);
    const baseOut = BigInt(wethUsdc.quotes[2].amountOut);
    const expectedFee = (baseOut * 250n + 999_999n) / 1_000_000n;

    const res = await hook.quoteExactInput(
      wethUsdc.id,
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

    const hook = new WooFiAvalancheHook(
      dexHelper,
      Network.AVALANCHE,
      noopLogger,
    );
    const wethUsdc = fixture.pools[0];
    const amountIn = BigInt(wethUsdc.quotes[2].amountIn);

    const first = await hook.quoteExactInput(
      wethUsdc.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(first).toBeNull();

    const retry = await hook.quoteExactInput(
      wethUsdc.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(retry).not.toBeNull();
    expect(retry!.prices[0]).toBe(BigInt(wethUsdc.quotes[2].amountOut));
  });

  it('populates blockTimestamp from multicall and rejects stale live snapshots even when woFeasible is true', async () => {
    const wethUsdc = fixture.pools[0];
    const baseToken =
      wethUsdc.token0 === fixture.quoteToken
        ? wethUsdc.token1
        : wethUsdc.token0;
    const amountIn = BigInt(wethUsdc.quotes[2].amountIn);
    const maxFreshTimestamp =
      BigInt(fixture.oracleTimestamp) + BigInt(fixture.staleDuration);

    // At the exact boundary (blockTimestamp === oracleTimestamp + staleDuration), snapshot is fresh.
    const freshAggregate = createMockAggregate({
      blockTimestamp: maxFreshTimestamp,
      woFeasibleOverride: { [baseToken]: true },
    });
    const freshHook = new WooFiAvalancheHook(
      createMockDexHelper(freshAggregate),
      Network.AVALANCHE,
      noopLogger,
    );
    const freshQuote = await freshHook.quoteExactInput(
      wethUsdc.id,
      true,
      [amountIn],
      fixture.block,
    );
    expect(freshQuote).not.toBeNull();
    expect(freshQuote!.prices[0]).toBe(BigInt(wethUsdc.quotes[2].amountOut));
    expect(
      freshAggregate.mock.calls.some(([calls]: [MultiCallParams<unknown>[]]) =>
        calls.some(
          c =>
            c.target.toLowerCase() === AVALANCHE_MULTICALL &&
            c.callData ===
              multicallIface.encodeFunctionData('getCurrentBlockTimestamp', []),
        ),
      ),
    ).toBe(true);

    // One second past staleDuration, live snapshot must be rejected even with woFeasible === true.
    const staleHook = new WooFiAvalancheHook(
      createMockDexHelper(
        createMockAggregate({
          blockTimestamp: maxFreshTimestamp + 1n,
          woFeasibleOverride: { [baseToken]: true },
        }),
      ),
      Network.AVALANCHE,
      noopLogger,
    );
    expect(await staleHook.getReserves(wethUsdc.id, fixture.block)).toBeNull();
    expect(
      await staleHook.quoteExactInput(
        wethUsdc.id,
        true,
        [amountIn],
        fixture.block,
      ),
    ).toBeNull();
  });

  it('integrates with UniswapV4 on Avalanche for SELL quotes, BUY rejection, prefunded calldata, and native AVAX/WAVAX pools', async () => {
    const dexHelper = createMockDexHelper(createMockAggregate());

    const dex = new UniswapV4(Network.AVALANCHE, 'UniswapV4', dexHelper);
    const wethUsdc = WOOFI_AVALANCHE_POOLS[0];
    const wethWavax = WOOFI_AVALANCHE_POOLS[2];
    const wavaxUsdc = WOOFI_AVALANCHE_POOLS[3];

    const srcToken: Token = {
      address: wethUsdc.token0.address,
      decimals: Number(wethUsdc.token0.decimals),
    };
    const destToken: Token = {
      address: wethUsdc.token1.address,
      decimals: Number(wethUsdc.token1.decimals),
    };

    const sellPools = await dex.getPoolIdentifiers(
      srcToken,
      destToken,
      SwapSide.SELL,
      fixture.block,
    );
    expect(sellPools).toContain(wethUsdc.id);

    const buyPools = await dex.getPoolIdentifiers(
      srcToken,
      destToken,
      SwapSide.BUY,
      fixture.block,
    );
    expect(buyPools).not.toContain(wethUsdc.id);

    const amountIn = BigInt(fixture.pools[0].quotes[2].amountIn);
    const sellPrices = await dex.getPricesVolume(
      srcToken,
      destToken,
      [0n, amountIn],
      SwapSide.SELL,
      fixture.block,
      [wethUsdc.id],
    );
    expect(sellPrices).not.toBeNull();
    expect(sellPrices![0].prices[1]).toBe(
      BigInt(fixture.pools[0].quotes[2].amountOut),
    );

    const buyPrices = await dex.getPricesVolume(
      srcToken,
      destToken,
      [0n, amountIn],
      SwapSide.BUY,
      fixture.block,
      [wethUsdc.id],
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
            tokenOut: wethWavax.token1.address,
            zeroForOne: true,
            pool: {
              id: wethWavax.id,
              key: {
                currency0: wethWavax.token0.address,
                currency1: wethWavax.token1.address,
                fee: wethWavax.fee,
                tickSpacing: Number(wethWavax.tickSpacing),
                hooks: WOOFI_AVALANCHE_HOOK,
              },
            },
          },
          {
            tokenIn: wavaxUsdc.token0.address,
            tokenOut: wavaxUsdc.token1.address,
            zeroForOne: true,
            pool: {
              id: wavaxUsdc.id,
              key: {
                currency0: wavaxUsdc.token0.address,
                currency1: wavaxUsdc.token1.address,
                fee: wavaxUsdc.fee,
                tickSpacing: Number(wavaxUsdc.tickSpacing),
                hooks: WOOFI_AVALANCHE_HOOK,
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
      WOOFI_AVALANCHE_HOOK.slice(2),
    );

    // getTopPoolsForToken discovers WOOFi Avalanche pools for USDC
    const usdcTopPools = await dex.getTopPoolsForToken(destToken.address, 10);
    expect(usdcTopPools.map(p => p.address)).toContain(wethUsdc.id);
    expect(usdcTopPools.map(p => p.address)).toContain(wavaxUsdc.id);

    // Native AVAX (ETHER_ADDRESS) must match wrapped-native (WAVAX) external hook pools
    const avaxTopPools = await dex.getTopPoolsForToken(ETHER_ADDRESS, 10);
    expect(avaxTopPools.map(p => p.address)).toContain(wethWavax.id);
    expect(avaxTopPools.map(p => p.address)).toContain(wavaxUsdc.id);
    for (const pool of avaxTopPools) {
      expect(pool.liquidityUSD).toBeGreaterThan(0);
      expect(pool.connectorTokens[0].address).not.toBe(WAVAX_AVALANCHE);
    }

    // Native AVAX SELL pricing against real WAVAX/USDC pool matches to 0 wei
    const avaxToken: Token = { address: ETHER_ADDRESS, decimals: 18 };
    const avaxSellPools = await dex.getPoolIdentifiers(
      avaxToken,
      destToken,
      SwapSide.SELL,
      fixture.block,
    );
    expect(avaxSellPools).toContain(wavaxUsdc.id);

    const avaxAmountIn = BigInt(fixture.pools[3].quotes[2].amountIn);
    const avaxSellPrices = await dex.getPricesVolume(
      avaxToken,
      destToken,
      [0n, avaxAmountIn],
      SwapSide.SELL,
      fixture.block,
      [wavaxUsdc.id],
    );
    expect(avaxSellPrices).not.toBeNull();
    expect(avaxSellPrices![0].prices[1]).toBe(
      BigInt(fixture.pools[3].quotes[2].amountOut),
    );
  });
});
