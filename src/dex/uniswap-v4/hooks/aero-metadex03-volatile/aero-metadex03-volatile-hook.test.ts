import { defaultAbiCoder, Interface } from '@ethersproject/abi';
import { hexDataSlice } from '@ethersproject/bytes';
import { id } from 'ethers/lib/utils';
import { getLogger } from 'log4js';
import Web3 from 'web3';
import RouterAbi from '../../../../abi/uniswap-v4/router.abi.json';
import {
  ETHER_ADDRESS,
  Network,
  NULL_ADDRESS,
  SwapSide,
} from '../../../../constants';
import { IDexHelper } from '../../../../dex-helper';
import { MultiWrapper } from '../../../../lib/multi-wrapper';
import { UniswapV4Config } from '../../config';
import { UNISWAPV4_EFFICIENCY_FACTOR } from '../../constants';
import { UniswapV4 } from '../../uniswap-v4';
import { AeroMetaDEX03VolatileHook } from './aero-metadex03-volatile-hook';
import {
  AERO_METADEX03_VOLATILE_HOOK,
  AERO_METADEX03_VOLATILE_POOLS,
  BASE_STATE_VIEW,
} from './config';
import {
  INT128_MAX,
  MAX_BPS,
  PIPS,
  quoteExactInput,
  quoteExactOutput,
} from './math';
import basePools from './testdata/base-pools.json';

const { blockNumber } = basePools;
const JAR = '0x0000000000000000000000000000000000000001';
const router = new Interface(RouterAbi);
const baseConfig = UniswapV4Config.UniswapV4[Network.BASE];

type RpcCall = { target: string; callData: string };
type PoolFixture = (typeof basePools.pools)[number];

const signatures = [
  'poolIdToExternalPool(bytes32)',
  'feePips()',
  'protocolFeeMultiplier()',
  'tokenJar()',
  'pollTokenJar()',
  'getSlot0(bytes32)',
  'token0()',
  'token1()',
  'factory()',
  'getReserves()',
  'isPaused()',
  'getFee(address,address,uint256,uint256,uint256,uint256)',
];
const methodBySelector = new Map(
  signatures.map(signature => [id(signature).slice(0, 10), signature]),
);

function setup(
  fixtures: PoolFixture[] = basePools.pools,
  options: {
    protocolFee?: number;
    jar?: string;
    polledJar?: string;
    uninitialized?: boolean;
    unmapped?: boolean;
    swapTokens?: boolean;
    zeroReserves?: boolean;
    isPaused?: boolean;
    invalidPoolFee?: boolean;
  } = {},
) {
  const logger = getLogger('AeroMetaDEX03VolatileHook test');
  logger.level = 'off';
  const encode = (types: string[], ...values: unknown[]) =>
    defaultAbiCoder.encode(types, values);

  const rpc = jest.fn(({ target, callData }: RpcCall) => {
    const addr = target.toLowerCase();
    const method = methodBySelector.get(callData.slice(0, 10));
    const args = '0x' + callData.slice(10);

    if (addr === AERO_METADEX03_VOLATILE_HOOK) {
      if (method === 'poolIdToExternalPool(bytes32)') {
        if (options.unmapped) return encode(['address'], NULL_ADDRESS);
        const [poolId] = defaultAbiCoder.decode(['bytes32'], args);
        const match = fixtures.find(f => f.id === poolId.toLowerCase());
        return encode(['address'], match?.externalPool ?? NULL_ADDRESS);
      }
      if (method === 'feePips()') return encode(['uint24'], basePools.feePips);
      if (method === 'protocolFeeMultiplier()')
        return encode(['uint24'], basePools.protocolFeeMultiplier);
      if (method === 'tokenJar()')
        return encode(['address'], options.jar ?? basePools.tokenJar);
      if (method === 'pollTokenJar()')
        return encode(['address'], options.polledJar ?? NULL_ADDRESS);
    }

    if (addr === BASE_STATE_VIEW && method === 'getSlot0(bytes32)') {
      const [poolId] = defaultAbiCoder.decode(['bytes32'], args);
      const match = fixtures.find(f => f.id === poolId.toLowerCase());
      return encode(
        ['uint160', 'int24', 'uint24', 'uint24'],
        options.uninitialized ? 0 : match?.sqrtPriceX96 ?? 0,
        0,
        options.protocolFee ?? match?.protocolFee ?? 0,
        0,
      );
    }

    if (addr === basePools.factory) {
      if (method === 'isPaused()') {
        return encode(['bool'], options.isPaused ?? basePools.isPaused);
      }
      if (
        method === 'getFee(address,address,uint256,uint256,uint256,uint256)'
      ) {
        const [poolAddr] = defaultAbiCoder.decode(
          ['address', 'address', 'uint256', 'uint256', 'uint256', 'uint256'],
          args,
        );
        const match = fixtures.find(
          f => f.externalPool === poolAddr.toLowerCase(),
        );
        const fee = options.invalidPoolFee
          ? MAX_BPS.toString()
          : match?.poolFeeBps ?? '30';
        return encode(['uint256', 'uint256', 'bool'], fee, 0, false);
      }
    }

    const fixture = fixtures.find(f => f.externalPool === addr);
    if (fixture) {
      if (method === 'token0()')
        return encode(
          ['address'],
          options.swapTokens ? fixture.token1 : fixture.token0,
        );
      if (method === 'token1()')
        return encode(
          ['address'],
          options.swapTokens ? fixture.token0 : fixture.token1,
        );
      if (method === 'factory()') return encode(['address'], fixture.factory);
      if (method === 'getReserves()') {
        const [r0, r1] = options.zeroReserves ? ['0', '0'] : fixture.reserves;
        return encode(['uint256', 'uint256', 'uint256'], r0, r1, 1);
      }
    }

    throw new Error(`Unexpected RPC call ${addr} ${method ?? callData}`);
  });

  const multicall = {
    methods: {
      aggregate: (calls: RpcCall[]) => ({
        call: async () => ({
          returnData: calls.map(c => rpc(c)),
        }),
      }),
      tryAggregate: (_requireSuccess: boolean, calls: RpcCall[]) => ({
        call: async () =>
          calls.map(c => {
            try {
              return { success: true, returnData: rpc(c) };
            } catch {
              return { success: false, returnData: '0x' };
            }
          }),
      }),
    },
  };
  const multiWrapper = new MultiWrapper(multicall as never, logger);

  const dexHelper = {
    config: {
      data: {
        wrappedNativeTokenAddress: '0x4200000000000000000000000000000000000006',
        subgraphProxyUrl: '',
        theGraphKey: '',
      },
    },
    provider: { getBlockNumber: jest.fn(async () => blockNumber) },
    web3Provider: new Web3(),
    multiWrapper,
    cache: {
      get: jest.fn(async () => null),
      setex: jest.fn(async () => undefined),
      ttl: jest.fn(async () => 0),
    },
    httpRequest: {
      post: jest.fn(async () => {
        throw new Error('subgraph unavailable');
      }),
    },
    getLogger: () => logger,
    getUsdTokenAmounts: jest.fn(async (tokens: [string, bigint][]) =>
      tokens.map(([, amount]) => Number(amount) / 1e18),
    ),
  } as unknown as IDexHelper;

  return {
    dexHelper,
    logger,
    rpc,
    hook: new AeroMetaDEX03VolatileHook(dexHelper, Network.BASE, logger),
  };
}

describe('AeroMetaDEX03VolatileHook (Base AeroMetaDEX03VolatileAggregator)', () => {
  it('matches live Base hook.quote() to 0 wei across both pools for exactIn and exactOut', async () => {
    const { hook } = setup();

    for (const fixture of basePools.pools) {
      const reserves = await hook.getReserves(fixture.id, blockNumber);
      expect(reserves).toEqual([
        BigInt(fixture.reserves[0]),
        BigInt(fixture.reserves[1]),
      ]);

      for (const zeroForOne of [true, false]) {
        const inCases = fixture.exactIn.filter(
          c => c.zeroForOne === zeroForOne,
        );
        const inQuote = await hook.quoteExactInput(
          fixture.id,
          zeroForOne,
          inCases.map(c => BigInt(c.amountIn)),
          blockNumber,
        );
        expect(inQuote).not.toBeNull();
        expect(inQuote!.prices).toEqual(
          inCases.map(c => BigInt(c.expectedOut)),
        );
        expect(inQuote!.gasCost).toBeGreaterThan(0);

        const outCases = fixture.exactOut.filter(
          c => c.zeroForOne === zeroForOne,
        );
        const outQuote = await hook.quoteExactOutput(
          fixture.id,
          zeroForOne,
          outCases.map(c => BigInt(c.amountOut)),
          blockNumber,
        );
        expect(outQuote).not.toBeNull();
        expect(outQuote!.prices).toEqual(
          outCases.map(c => BigInt(c.expectedIn)),
        );
      }
    }
  });

  it('applies directional protocol fees with rounding up when tokenJar is set or polled', async () => {
    const [fixture] = basePools.pools;
    // zeroForOne raw fee = 10 -> 10 * 25 = 250 pips; oneForZero raw fee = 20 -> 20 * 25 = 500 pips.
    const packedFee = 10 + (20 << 12);

    const { hook: withJar } = setup(basePools.pools, {
      protocolFee: packedFee,
      jar: JAR,
    });
    const { hook: withPolledJar } = setup(basePools.pools, {
      protocolFee: packedFee,
      jar: NULL_ADDRESS,
      polledJar: JAR,
    });
    const { hook: noJar } = setup(basePools.pools, {
      protocolFee: packedFee,
      jar: NULL_ADDRESS,
      polledJar: NULL_ADDRESS,
    });

    const inAmount = BigInt(fixture.exactIn[1].amountIn);
    const rawOut = BigInt(fixture.exactIn[1].expectedOut);
    const expectedFeeIn = (rawOut * 250n - 1n) / PIPS + 1n;

    const qJar = await withJar.quoteExactInput(
      fixture.id,
      true,
      [inAmount],
      blockNumber,
    );
    const qPolled = await withPolledJar.quoteExactInput(
      fixture.id,
      true,
      [inAmount],
      blockNumber,
    );
    const qNoJar = await noJar.quoteExactInput(
      fixture.id,
      true,
      [inAmount],
      blockNumber,
    );

    expect(qJar!.prices[0]).toBe(rawOut - expectedFeeIn);
    expect(qPolled!.prices[0]).toBe(rawOut - expectedFeeIn);
    expect(qNoJar!.prices[0]).toBe(rawOut);

    // Verify exactOut protocol fee in oneForZero direction (500 pips).
    const outCase = fixture.exactOut.find(c => !c.zeroForOne)!;
    const rawIn = BigInt(outCase.expectedIn);
    const expectedFeeOut = (rawIn * 500n - 1n) / (PIPS - 500n) + 1n;

    const qOut = await withJar.quoteExactOutput(
      fixture.id,
      false,
      [BigInt(outCase.amountOut)],
      blockNumber,
    );
    expect(qOut!.prices[0]).toBe(rawIn + expectedFeeOut);
  });

  it('handles math boundary and revert conditions cleanly', () => {
    const state = {
      reserves: [1_000_000n, 2_000_000n] as const,
      poolFeeBps: 30n,
      feePips: 100n,
      protocolFees: [0n, 0n] as const,
    };

    expect(quoteExactInput(state, true, 0n)).toBeNull();
    expect(quoteExactInput(state, true, -1n)).toBeNull();
    expect(quoteExactInput(state, true, INT128_MAX + 1n)).toBeNull();
    expect(
      quoteExactInput({ ...state, reserves: [0n, 2_000_000n] }, true, 1000n),
    ).toBeNull();
    expect(
      quoteExactInput({ ...state, poolFeeBps: MAX_BPS }, true, 1000n),
    ).toBeNull();
    // Tiny input that produces gross === 0
    expect(
      quoteExactInput({ ...state, reserves: [10n ** 18n, 1n] }, true, 1n),
    ).toBeNull();

    expect(quoteExactOutput(state, true, 0n)).toBeNull();
    expect(quoteExactOutput(state, true, 2_000_000n)).toBeNull();
    expect(quoteExactOutput(state, true, 2_000_001n)).toBeNull();
    expect(quoteExactOutput(state, true, INT128_MAX + 1n)).toBeNull();
    // Exact-out where gross rounds up to >= rout
    expect(
      quoteExactOutput(
        { ...state, reserves: [1_000_000n, 1_000_000n] },
        true,
        999_999n,
      ),
    ).toBeNull();

    // Verify constant-product invariant with 0 fee
    const zeroFeeState = {
      ...state,
      poolFeeBps: 0n,
      feePips: 0n,
    };
    const out = quoteExactInput(zeroFeeState, true, 1_000_000n);
    expect(out).toBe(1_000_000n);
  });

  it('returns null for paused, uninitialized, unmapped, mismatched, or invalid pools and rejects wrong networks', async () => {
    const { dexHelper, logger } = setup();
    expect(
      () => new AeroMetaDEX03VolatileHook(dexHelper, Network.MAINNET, logger),
    ).toThrow('AeroMetaDEX03VolatileHook requires Base');

    const [fixture] = basePools.pools;
    const { hook: paused } = setup(basePools.pools, { isPaused: true });
    expect(await paused.getReserves(fixture.id, blockNumber)).toBeNull();

    const { hook: badFee } = setup(basePools.pools, { invalidPoolFee: true });
    expect(await badFee.getReserves(fixture.id, blockNumber)).toBeNull();

    const { hook: uninit } = setup(basePools.pools, { uninitialized: true });
    expect(await uninit.getReserves(fixture.id, blockNumber)).toBeNull();

    const { hook: unmapped } = setup(basePools.pools, { unmapped: true });
    expect(await unmapped.getReserves(fixture.id, blockNumber)).toBeNull();

    const { hook: swapped } = setup(basePools.pools, { swapTokens: true });
    expect(await swapped.getReserves(fixture.id, blockNumber)).toBeNull();

    const { hook: zeroRes } = setup(basePools.pools, { zeroReserves: true });
    expect(await zeroRes.getReserves(fixture.id, blockNumber)).toBeNull();

    const { hook } = setup();
    expect(
      await hook.getReserves(
        '0x0000000000000000000000000000000000000000000000000000000000000000',
        blockNumber,
      ),
    ).toBeNull();
    expect(await hook.getReserves(fixture.id, 0)).toBeNull();
    expect(
      await hook.quoteExactInput(fixture.id, true, [0n], blockNumber),
    ).toBeNull();
    expect(
      await hook.quoteExactOutput(fixture.id, true, [0n], blockNumber),
    ).toBeNull();
  });

  it('caches snapshots within a block and reports exact hook permissions', async () => {
    const { hook, rpc } = setup();
    expect(hook.getHookPermissions()).toEqual({
      beforeInitialize: true,
      afterInitialize: false,
      beforeAddLiquidity: true,
      afterAddLiquidity: false,
      beforeRemoveLiquidity: false,
      afterRemoveLiquidity: false,
      beforeSwap: true,
      afterSwap: false,
      beforeDonate: false,
      afterDonate: false,
      beforeSwapReturnDelta: true,
      afterSwapReturnDelta: false,
      afterAddLiquidityReturnDelta: false,
      afterRemoveLiquidityReturnDelta: false,
    });

    const [fixture] = basePools.pools;
    await hook.getReserves(fixture.id, blockNumber);
    const callsAfterFirst = rpc.mock.calls.length;
    await hook.quoteExactInput(
      fixture.id,
      true,
      [BigInt(fixture.exactIn[0].amountIn)],
      blockNumber,
    );
    expect(rpc.mock.calls.length).toBe(callsAfterFirst);
  });

  it('integrates with UniswapV4 on Base for quoting, liquidity discovery, and pre-settled calldata', async () => {
    const { dexHelper } = setup();
    const dex = new UniswapV4(Network.BASE, 'UniswapV4', dexHelper);
    const wethVvv = AERO_METADEX03_VOLATILE_POOLS[1];
    const wethVvvFixture = basePools.pools[1];
    const token0 = { address: wethVvv.token0.address, decimals: 18 };
    const token1 = { address: wethVvv.token1.address, decimals: 18 };

    const sellIds = await dex.getPoolIdentifiers(
      token0,
      token1,
      SwapSide.SELL,
      blockNumber,
    );
    expect(sellIds).toContain(wethVvv.id);

    const buyIds = await dex.getPoolIdentifiers(
      token0,
      token1,
      SwapSide.BUY,
      blockNumber,
    );
    expect(buyIds).not.toContain(wethVvv.id);

    const inCases = wethVvvFixture.exactIn.filter(c => c.zeroForOne);
    const amounts = inCases.map(c => BigInt(c.amountIn));
    const prices = await dex.getPricesVolume(
      token0,
      token1,
      amounts,
      SwapSide.SELL,
      blockNumber,
      [wethVvv.id],
    );
    expect(prices).not.toBeNull();
    expect(prices![0].prices).toEqual(inCases.map(c => BigInt(c.expectedOut)));
    expect(prices![0].poolIdentifiers).toEqual([wethVvv.id]);

    // Verify pre-settled calldata: SETTLE -> SWAP_EXACT_IN_SINGLE -> TAKE
    const amountIn = amounts[1];
    const swapData = prices![0].data;
    const paramData = dex.getDexParam(
      token0.address,
      token1.address,
      amountIn.toString(),
      '0',
      JAR,
      swapData,
      SwapSide.SELL,
    );
    expect(paramData.targetExchange).toBe(baseConfig.router);
    expect(paramData.insertFromAmountPos).toBeDefined();
    const encodedAmount = BigInt(
      hexDataSlice(
        paramData.exchangeData,
        paramData.insertFromAmountPos!,
        paramData.insertFromAmountPos! + 32,
      ),
    );
    expect(encodedAmount).toBe(amountIn);

    const decoded = router.decodeFunctionData(
      'execute(bytes,bytes[])',
      paramData.exchangeData,
    );
    expect(decoded.commands).toBe('0x10'); // V4_SWAP

    // Native ETH as src token should resolve to WETH/VVV pool and settle WETH
    const nativeIds = await dex.getPoolIdentifiers(
      { address: ETHER_ADDRESS, decimals: 18 },
      token1,
      SwapSide.SELL,
      blockNumber,
    );
    expect(nativeIds).toContain(wethVvv.id);

    // Top pools for WETH should include WETH/VVV even when subgraph fails
    const topPools = await dex.getTopPoolsForToken(token0.address, 10);
    expect(topPools.map(p => p.address)).toContain(wethVvv.id);
    const vvvTop = topPools.find(p => p.address === wethVvv.id)!;
    expect(vvvTop.liquidityUSD).toBeGreaterThan(0);
    expect(vvvTop.connectorTokens[0].address).toBe(token1.address);
    expect(vvvTop.connectorTokens[0].liquidityUSD).toBeGreaterThan(
      0 * UNISWAPV4_EFFICIENCY_FACTOR,
    );

    // Top pools for native ETH should also discover WETH/VVV with VVV as connector
    const ethTopPools = await dex.getTopPoolsForToken(ETHER_ADDRESS, 10);
    expect(ethTopPools.map(p => p.address)).toContain(wethVvv.id);
    const ethVvvTop = ethTopPools.find(p => p.address === wethVvv.id)!;
    expect(ethVvvTop.connectorTokens[0].address).toBe(token1.address);
    expect(ethVvvTop.liquidityUSD).toBe(vvvTop.liquidityUSD);
    expect(ethVvvTop.connectorTokens[0].liquidityUSD).toBe(
      vvvTop.connectorTokens[0].liquidityUSD,
    );
  });
});
