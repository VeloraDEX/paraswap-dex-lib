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
import { FullMath } from '../../../uniswap-v3/contract-math/FullMath';
import { UniswapV4Config } from '../../config';
import { UNISWAPV4_EFFICIENCY_FACTOR } from '../../constants';
import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';
import { swapExactInputCalldata, swapExactOutputCalldata } from '../../encoder';
import { UniswapV4 } from '../../uniswap-v4';
import {
  POLYGON_STATE_VIEW,
  RAMSES_V2_POLYGON_HOOK,
  RAMSES_V2_POLYGON_POOLS,
} from './config';
import { MAX_INPUT, quoteExactInput } from './math';
import { RamsesV2PolygonHook } from './ramses-v2-polygon-hook';
import polygonPools from './testdata/polygon-pools.json';

const { blockNumber } = polygonPools;
const JAR = '0x0000000000000000000000000000000000000001';
const WPOL_ADDRESS = '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270';
const USDCE_ADDRESS = '0x2791bca1f2de4661ed88a30c99a7a9449aa84174';
const USDC_ADDRESS = '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359';
const router = new Interface(RouterAbi);
const polygonConfig = UniswapV4Config.UniswapV4[Network.POLYGON];
const PIPS = ProtocolFeeLibrary.PIPS_DENOMINATOR;

type RpcCall = { target: string; callData: string };
type PoolFixture = (typeof polygonPools.pools)[number];

const signatures = [
  'poolIdToExternalPool(bytes32)',
  'feePips()',
  'protocolFeeMultiplier()',
  'tokenJar()',
  'pollTokenJar()',
  'getSlot0(bytes32)',
  'token0()',
  'token1()',
  'slot0()',
  'liquidity()',
  'fee()',
  'tickSpacing()',
  'tickBitmap(int16)',
  'ticks(int24)',
  'balanceOf(address)',
];
const methodBySelector = new Map(
  signatures.map(signature => [id(signature).slice(0, 10), signature]),
);

function setup(
  fixtures: PoolFixture[] = polygonPools.pools,
  options: {
    protocolFee?: number;
    jar?: string;
    polledJar?: string;
    uninitialized?: boolean;
    unmapped?: boolean;
    locked?: boolean;
    swapTokens?: boolean;
    zeroBalances?: boolean;
    invalidFee?: boolean;
    wrongTickSpacing?: boolean;
    failNextSlot0?: boolean;
  } = {},
) {
  const logger = getLogger('RamsesV2PolygonHook test');
  logger.level = 'off';
  const encode = (types: string[], ...values: unknown[]) =>
    defaultAbiCoder.encode(types, values);
  let failSlot0Once = Boolean(options.failNextSlot0);

  const rpc = jest.fn(({ target, callData }: RpcCall) => {
    const addr = target.toLowerCase();
    const method = methodBySelector.get(callData.slice(0, 10));
    const args = '0x' + callData.slice(10);

    if (addr === RAMSES_V2_POLYGON_HOOK) {
      if (method === 'poolIdToExternalPool(bytes32)') {
        if (options.unmapped) return encode(['address'], NULL_ADDRESS);
        const [poolId] = defaultAbiCoder.decode(['bytes32'], args);
        const match = fixtures.find(f => f.id === poolId.toLowerCase());
        return encode(['address'], match?.externalPool ?? NULL_ADDRESS);
      }
      if (method === 'feePips()') {
        return encode(['uint24'], polygonPools.feePips);
      }
      if (method === 'protocolFeeMultiplier()') {
        return encode(['uint24'], polygonPools.protocolFeeMultiplier);
      }
      if (method === 'tokenJar()') {
        return encode(['address'], options.jar ?? polygonPools.tokenJar);
      }
      if (method === 'pollTokenJar()') {
        return encode(['address'], options.polledJar ?? NULL_ADDRESS);
      }
    }

    if (addr === POLYGON_STATE_VIEW && method === 'getSlot0(bytes32)') {
      const [poolId] = defaultAbiCoder.decode(['bytes32'], args);
      const match = fixtures.find(f => f.id === poolId.toLowerCase());
      return encode(
        ['uint160', 'int24', 'uint24', 'uint24'],
        options.uninitialized ? 0 : match?.v4SqrtPriceX96 ?? 0,
        0,
        options.protocolFee ?? match?.protocolFee ?? 0,
        0,
      );
    }

    const pool = fixtures.find(f => f.externalPool === addr);
    if (pool) {
      if (method === 'token0()') {
        return encode(
          ['address'],
          options.swapTokens ? pool.token1 : pool.token0,
        );
      }
      if (method === 'token1()') {
        return encode(
          ['address'],
          options.swapTokens ? pool.token0 : pool.token1,
        );
      }
      if (method === 'slot0()') {
        if (failSlot0Once) {
          failSlot0Once = false;
          throw new Error('transient RPC failure');
        }
        return encode(
          ['uint160', 'int24', 'uint16', 'uint16', 'uint16', 'uint24', 'bool'],
          pool.sqrtPriceX96,
          pool.tick,
          0,
          1,
          1,
          50000,
          options.locked ? false : pool.unlocked,
        );
      }
      if (method === 'liquidity()') {
        return encode(['uint128'], pool.liquidity);
      }
      if (method === 'fee()') {
        return encode(['uint24'], options.invalidFee ? 1_000_000 : pool.fee);
      }
      if (method === 'tickSpacing()') {
        return encode(
          ['int24'],
          options.wrongTickSpacing ? pool.tickSpacing + 1 : pool.tickSpacing,
        );
      }
      if (method === 'tickBitmap(int16)') {
        const [wordPos] = defaultAbiCoder.decode(['int16'], args);
        const word =
          (pool.tickBitmap as Record<string, string>)[String(wordPos)] ?? '0';
        return encode(['uint256'], word);
      }
      if (method === 'ticks(int24)') {
        const [tick] = defaultAbiCoder.decode(['int24'], args);
        const liquidityNet =
          (pool.ticks as Record<string, string>)[String(tick)] ?? '0';
        return encode(
          [
            'uint128',
            'int128',
            'uint256',
            'uint256',
            'int56',
            'uint160',
            'uint32',
            'bool',
          ],
          '0',
          liquidityNet,
          '0',
          '0',
          '0',
          '0',
          '0',
          liquidityNet !== '0',
        );
      }
    }

    if (method === 'balanceOf(address)') {
      const [holder] = defaultAbiCoder.decode(['address'], args);
      const match = fixtures.find(f => f.externalPool === holder.toLowerCase());
      if (match) {
        if (options.zeroBalances) return encode(['uint256'], '0');
        const balance =
          addr === match.token0
            ? match.balances[0]
            : addr === match.token1
            ? match.balances[1]
            : '0';
        return encode(['uint256'], balance);
      }
    }

    throw new Error(`Unexpected RPC call ${method ?? callData} on ${target}`);
  });

  const multiWrapper = new MultiWrapper(
    {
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
    } as unknown as ConstructorParameters<typeof MultiWrapper>[0],
    logger,
  );

  const dexHelper = {
    config: {
      data: {
        wrappedNativeTokenAddress: WPOL_ADDRESS,
        network: Network.POLYGON,
        subgraphProxyUrl: '',
        theGraphKey: '',
      },
      isSlave: false,
    },
    provider: {
      _isProvider: true,
      getBlockNumber: jest.fn(async () => blockNumber),
    },
    web3Provider: new Web3(),
    multiWrapper,
    getLogger: () => logger,
    blockManager: { getLatestBlockNumber: () => blockNumber },
    cache: {
      get: jest.fn(async () => null),
      setex: jest.fn(async () => 'OK'),
      hget: jest.fn(async () => null),
      hset: jest.fn(async () => 1),
    },
    httpRequest: {
      post: jest.fn(async () => ({ data: { data: { pools: [] } } })),
      querySubgraph: jest.fn(async () => ({
        data: { pools0: [], pools1: [] },
      })),
    },
    getUsdTokenAmounts: jest.fn(async (pairs: [string, bigint][]) =>
      pairs.map(([, amount]) => Number(amount) / 1e6),
    ),
  } as unknown as IDexHelper;

  const hook = new RamsesV2PolygonHook(dexHelper, Network.POLYGON, logger);
  return { hook, dexHelper, rpc };
}

describe('RamsesV2PolygonHook', () => {
  it('matches live Polygon hook.quote() and V4Quoter to exact 0 wei across all directions and sizes including tick crossings', async () => {
    const { hook } = setup();
    const [fixture] = polygonPools.pools;
    expect(RAMSES_V2_POLYGON_POOLS.map(p => p.id)).toEqual([fixture.id]);

    for (const zeroForOne of [true, false]) {
      const cases = fixture.quotes.filter(q => q.zeroForOne === zeroForOne);
      expect(cases.length).toBeGreaterThan(0);

      const res = await hook.quoteExactInput(
        fixture.id,
        zeroForOne,
        cases.map(c => BigInt(c.amountIn)),
        blockNumber,
      );
      expect(res).not.toBeNull();
      expect(res!.prices).toEqual(cases.map(c => BigInt(c.expectedOut)));
      if (!zeroForOne) {
        // Large oneForZero swap (155,000 USDC) crosses initialized tick 0.
        expect(res!.gasCost).toBeGreaterThan(260_000);
      } else {
        expect(res!.gasCost).toBeGreaterThanOrEqual(260_000);
      }
    }
  });

  it('applies protocol fee with rounding up, polls tokenJar when unset, and guards protocolFee >= PIPS', async () => {
    const [fixture] = polygonPools.pools;
    const zfoCase = fixture.quotes.find(q => q.zeroForOne)!;
    const amount = BigInt(zfoCase.amountIn);
    const baseOut = BigInt(zfoCase.expectedOut);

    // 10 pips raw * 25 multiplier = 250 pips protocol fee on zeroForOne
    const rawProtocolFee = 10;
    const effectiveFee = BigInt(
      rawProtocolFee * polygonPools.protocolFeeMultiplier,
    );
    const expectedAfterProtocol =
      baseOut - FullMath.mulDivRoundingUp(baseOut, effectiveFee, PIPS);

    const { hook: hookWithJar } = setup(polygonPools.pools, {
      protocolFee: rawProtocolFee,
      jar: JAR,
    });
    const withJar = await hookWithJar.quoteExactInput(
      fixture.id,
      true,
      [amount],
      blockNumber,
    );
    expect(withJar).not.toBeNull();
    expect(withJar!.prices).toEqual([expectedAfterProtocol]);

    // When tokenJar() is zero, pollTokenJar() is queried and applied if non-zero
    const { hook: hookPolledJar } = setup(polygonPools.pools, {
      protocolFee: rawProtocolFee,
      jar: NULL_ADDRESS,
      polledJar: JAR,
    });
    const polled = await hookPolledJar.quoteExactInput(
      fixture.id,
      true,
      [amount],
      blockNumber,
    );
    expect(polled).not.toBeNull();
    expect(polled!.prices).toEqual([expectedAfterProtocol]);

    // When both tokenJar() and pollTokenJar() are zero, no protocol fee is deducted
    const { hook: hookNoJar } = setup(polygonPools.pools, {
      protocolFee: rawProtocolFee,
      jar: NULL_ADDRESS,
      polledJar: NULL_ADDRESS,
    });
    const noJar = await hookNoJar.quoteExactInput(
      fixture.id,
      true,
      [amount],
      blockNumber,
    );
    expect(noJar).not.toBeNull();
    expect(noJar!.prices).toEqual([baseOut]);

    // protocolFee >= PIPS must return null in quoteExactInput
    expect(
      await quoteExactInput(
        {
          sqrtPriceX96: BigInt(fixture.sqrtPriceX96),
          tick: BigInt(fixture.tick),
          liquidity: BigInt(fixture.liquidity),
          fee: BigInt(fixture.fee),
          tickSpacing: BigInt(fixture.tickSpacing),
          authorFeePips: BigInt(polygonPools.feePips),
          balances: [BigInt(fixture.balances[0]), BigInt(fixture.balances[1])],
          protocolFees: [PIPS, 0n],
        },
        async () => 0n,
        async () => 0n,
        true,
        amount,
      ),
    ).toBeNull();
  });

  it('rejects invalid networks, bad inputs, partial fills, negative liquidity, and corrupt pool states', async () => {
    const { dexHelper, hook } = setup();
    const logger = dexHelper.getLogger('test');
    expect(
      () => new RamsesV2PolygonHook(dexHelper, Network.MAINNET, logger),
    ).toThrow('RamsesV2PolygonHook requires Polygon');

    const [fixture] = polygonPools.pools;
    const validAmount = BigInt(fixture.quotes[0].amountIn);

    expect(
      await hook.quoteExactInput(fixture.id, true, [0n, -1n], blockNumber),
    ).toBeNull();
    expect(
      await hook.quoteExactInput(
        fixture.id,
        true,
        [MAX_INPUT + 1n],
        blockNumber,
      ),
    ).toBeNull();
    expect(
      await hook.quoteExactInput(
        '0x' + '11'.repeat(32),
        true,
        [validAmount],
        blockNumber,
      ),
    ).toBeNull();
    expect(
      await hook.quoteExactInput(fixture.id, true, [validAmount], 0),
    ).toBeNull();

    // Partial fill / liquidity exhaustion returns null
    expect(
      await hook.quoteExactInput(fixture.id, true, [10n ** 15n], blockNumber),
    ).toBeNull();

    // Invalid pool state flags
    for (const opts of [
      { unmapped: true },
      { uninitialized: true },
      { locked: true },
      { swapTokens: true },
      { invalidFee: true },
      { wrongTickSpacing: true },
    ]) {
      const { hook: badHook } = setup(polygonPools.pools, opts);
      expect(
        await badHook.quoteExactInput(
          fixture.id,
          true,
          [validAmount],
          blockNumber,
        ),
      ).toBeNull();
    }

    const { hook: zeroBalHook } = setup(polygonPools.pools, {
      zeroBalances: true,
    });
    expect(await zeroBalHook.getReserves(fixture.id, blockNumber)).toBeNull();

    // Negative liquidity after tick cross must return null
    const negLiqResult = await quoteExactInput(
      {
        sqrtPriceX96: BigInt(fixture.sqrtPriceX96),
        tick: BigInt(fixture.tick),
        liquidity: 1_000_000n,
        fee: BigInt(fixture.fee),
        tickSpacing: BigInt(fixture.tickSpacing),
        authorFeePips: BigInt(polygonPools.feePips),
        balances: [10n ** 12n, 10n ** 12n],
        protocolFees: [0n, 0n],
      },
      async wordPos => (wordPos === -1 ? 1n << 255n : 0n),
      async () => 2_000_000n, // zeroForOne subtracts liquidityNet => 1e6 - 2e6 < 0
      true,
      10n ** 10n,
    );
    expect(negLiqResult).toBeNull();

    // Lazy tickBitmap traversal across non-adjacent words (no fixed word truncation)
    const visitedWords = new Set<number>();
    const farWordResult = await quoteExactInput(
      {
        sqrtPriceX96: BigInt(fixture.sqrtPriceX96),
        tick: -1n,
        liquidity: 0n,
        fee: 14n,
        tickSpacing: 1n,
        authorFeePips: 50n,
        balances: [10n ** 12n, 10n ** 12n],
        protocolFees: [0n, 0n],
      },
      async wordPos => {
        visitedWords.add(wordPos);
        // Put an initialized tick 5 words away (wordPos = 5, bit 0 => tick 1280)
        return wordPos === 5 ? 1n : 0n;
      },
      async () => 10n ** 15n,
      false,
      1_000_000n,
    );
    expect(visitedWords.has(5)).toBe(true);
    expect(farWordResult).not.toBeNull();
    expect(farWordResult!.crosses).toBe(1);
    expect(farWordResult!.output).toBeGreaterThan(0n);
  });

  it('caches snapshots within a block, evicts failed snapshots, and reports exact hook permissions', async () => {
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

    const [fixture] = polygonPools.pools;
    const zfoCase = fixture.quotes.find(q => q.zeroForOne)!;
    await hook.quoteExactInput(
      fixture.id,
      true,
      [BigInt(zfoCase.amountIn)],
      blockNumber,
    );
    const callsAfterFirst = rpc.mock.calls.length;
    await hook.quoteExactInput(
      fixture.id,
      true,
      [BigInt(zfoCase.amountIn)],
      blockNumber,
    );
    expect(rpc.mock.calls.length).toBe(callsAfterFirst);

    // Failed snapshot must be evicted so a subsequent retry succeeds
    const { hook: retryHook } = setup(polygonPools.pools, {
      failNextSlot0: true,
    });
    expect(
      await retryHook.quoteExactInput(
        fixture.id,
        true,
        [BigInt(zfoCase.amountIn)],
        blockNumber,
      ),
    ).toBeNull();
    const retryRes = await retryHook.quoteExactInput(
      fixture.id,
      true,
      [BigInt(zfoCase.amountIn)],
      blockNumber,
    );
    expect(retryRes).not.toBeNull();
    expect(retryRes!.prices).toEqual([BigInt(zfoCase.expectedOut)]);
  });

  it('integrates with UniswapV4 on Polygon for quoting, discovery, pre-settled calldata, and multi-hop PathKey.hooks', async () => {
    const { dexHelper } = setup();
    const dex = new UniswapV4(Network.POLYGON, 'UniswapV4', dexHelper);
    const [pool] = RAMSES_V2_POLYGON_POOLS;
    const [fixture] = polygonPools.pools;

    const usdceToken = { address: USDCE_ADDRESS, decimals: 6 };
    const usdcToken = { address: USDC_ADDRESS, decimals: 6 };

    const sellIds = await dex.getPoolIdentifiers(
      usdceToken,
      usdcToken,
      SwapSide.SELL,
      blockNumber,
    );
    expect(sellIds).toContain(pool.id);

    const buyIds = await dex.getPoolIdentifiers(
      usdceToken,
      usdcToken,
      SwapSide.BUY,
      blockNumber,
    );
    expect(buyIds).not.toContain(pool.id);

    const inCases = fixture.quotes.filter(c => c.zeroForOne);
    const amounts = inCases.map(c => BigInt(c.amountIn));
    const prices = await dex.getPricesVolume(
      usdceToken,
      usdcToken,
      amounts,
      SwapSide.SELL,
      blockNumber,
      [pool.id],
    );
    expect(prices).not.toBeNull();
    expect(prices![0].prices).toEqual(inCases.map(c => BigInt(c.expectedOut)));
    expect(prices![0].poolIdentifiers).toEqual([pool.id]);

    const revCases = fixture.quotes.filter(c => !c.zeroForOne);
    const revPrices = await dex.getPricesVolume(
      usdcToken,
      usdceToken,
      revCases.map(c => BigInt(c.amountIn)),
      SwapSide.SELL,
      blockNumber,
      [pool.id],
    );
    expect(revPrices).not.toBeNull();
    expect(revPrices![0].prices).toEqual(
      revCases.map(c => BigInt(c.expectedOut)),
    );

    // Verify pre-settled calldata: SETTLE -> SWAP_EXACT_IN_SINGLE -> TAKE
    const amountIn = amounts[3];
    const swapData = prices![0].data;
    const paramData = dex.getDexParam(
      usdceToken.address,
      usdcToken.address,
      amountIn.toString(),
      '0',
      JAR,
      swapData,
      SwapSide.SELL,
    );
    expect(paramData.targetExchange).toBe(polygonConfig.router);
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

    // Verify multi-hop PathKey.hooks preserves the hook address (not NULL_ADDRESS)
    const multiHopIn = swapExactInputCalldata(
      usdceToken.address,
      usdcToken.address,
      swapData,
      amountIn,
      0n,
      JAR,
      WPOL_ADDRESS,
      true,
    );
    expect(multiHopIn.toLowerCase()).toContain(RAMSES_V2_POLYGON_HOOK.slice(2));
    const multiHopOut = swapExactOutputCalldata(
      usdceToken.address,
      usdcToken.address,
      swapData,
      amountIn,
      amountIn * 2n,
      JAR,
      WPOL_ADDRESS,
    );
    expect(multiHopOut.toLowerCase()).toContain(
      RAMSES_V2_POLYGON_HOOK.slice(2),
    );

    // Top pools discovery for USDC.e and USDC, and non-matching for native POL / WPOL
    const usdceTopPools = await dex.getTopPoolsForToken(USDCE_ADDRESS, 20);
    const usdcTopPools = await dex.getTopPoolsForToken(USDC_ADDRESS, 20);
    const wpolTopPools = await dex.getTopPoolsForToken(WPOL_ADDRESS, 20);
    const polTopPools = await dex.getTopPoolsForToken(ETHER_ADDRESS, 20);
    const nullTopPools = await dex.getTopPoolsForToken(NULL_ADDRESS, 20);

    const usdceEntry = usdceTopPools.find(p => p.address === pool.id);
    const usdcEntry = usdcTopPools.find(p => p.address === pool.id);
    expect(usdceEntry).toBeDefined();
    expect(usdcEntry).toBeDefined();
    expect(usdceEntry!.connectorTokens[0].address).toBe(USDC_ADDRESS);
    expect(usdcEntry!.connectorTokens[0].address).toBe(USDCE_ADDRESS);
    expect(usdceEntry!.liquidityUSD).toBeGreaterThan(
      0 * UNISWAPV4_EFFICIENCY_FACTOR,
    );
    expect(usdcEntry!.liquidityUSD).toBeGreaterThan(
      0 * UNISWAPV4_EFFICIENCY_FACTOR,
    );
    expect(wpolTopPools.find(p => p.address === pool.id)).toBeUndefined();
    expect(polTopPools.find(p => p.address === pool.id)).toBeUndefined();
    expect(nullTopPools.find(p => p.address === pool.id)).toBeUndefined();
  });
});
