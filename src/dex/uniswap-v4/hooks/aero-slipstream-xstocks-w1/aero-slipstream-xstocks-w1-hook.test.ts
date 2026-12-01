import { defaultAbiCoder, Interface } from '@ethersproject/abi';
import { hexDataSlice } from '@ethersproject/bytes';
import { id } from 'ethers/lib/utils';
import { getLogger } from 'log4js';
import Web3 from 'web3';
import RouterAbi from '../../../../abi/uniswap-v4/router.abi.json';
import { Network, NULL_ADDRESS, SwapSide } from '../../../../constants';
import { IDexHelper } from '../../../../dex-helper';
import { MultiWrapper } from '../../../../lib/multi-wrapper';
import { FullMath } from '../../../uniswap-v3/contract-math/FullMath';
import { UniswapV4Config } from '../../config';
import { UNISWAPV4_EFFICIENCY_FACTOR } from '../../constants';
import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';
import { UniswapV4 } from '../../uniswap-v4';
import { AeroSlipstreamXStocksW1Hook } from './aero-slipstream-xstocks-w1-hook';
import {
  AERO_SLIPSTREAM_XSTOCKS_W1_HOOK,
  AERO_SLIPSTREAM_XSTOCKS_W1_POOLS,
  BASE_STATE_VIEW,
} from './config';
import { MAX_INPUT, quoteExactInput } from './math';
import basePools from './testdata/base-pools.json';

const { blockNumber } = basePools;
const JAR = '0x0000000000000000000000000000000000000001';
const router = new Interface(RouterAbi);
const baseConfig = UniswapV4Config.UniswapV4[Network.BASE];
const PIPS = ProtocolFeeLibrary.PIPS_DENOMINATOR;

type RpcCall = { target: string; callData: string };
type PoolFixture = (typeof basePools.pools)[number];

const signatures = [
  'poolIdToExternalPool(bytes32)',
  'poolIdToFeePips(bytes32)',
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
  fixtures: PoolFixture[] = basePools.pools,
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
    invalidAuthorFee?: boolean;
    wrongTickSpacing?: boolean;
  } = {},
) {
  const logger = getLogger('AeroSlipstreamXStocksW1Hook test');
  logger.level = 'off';
  const encode = (types: string[], ...values: unknown[]) =>
    defaultAbiCoder.encode(types, values);

  const rpc = jest.fn(({ target, callData }: RpcCall) => {
    const addr = target.toLowerCase();
    const method = methodBySelector.get(callData.slice(0, 10));
    const args = '0x' + callData.slice(10);

    if (addr === AERO_SLIPSTREAM_XSTOCKS_W1_HOOK) {
      if (method === 'poolIdToExternalPool(bytes32)') {
        if (options.unmapped) return encode(['address'], NULL_ADDRESS);
        const [poolId] = defaultAbiCoder.decode(['bytes32'], args);
        const match = fixtures.find(f => f.id === poolId.toLowerCase());
        return encode(['address'], match?.externalPool ?? NULL_ADDRESS);
      }
      if (method === 'poolIdToFeePips(bytes32)') {
        if (options.invalidAuthorFee) return encode(['uint24'], 1_000_000);
        const [poolId] = defaultAbiCoder.decode(['bytes32'], args);
        const match = fixtures.find(f => f.id === poolId.toLowerCase());
        return encode(['uint24'], match?.feePips ?? 0);
      }
      if (method === 'protocolFeeMultiplier()') {
        return encode(['uint24'], basePools.protocolFeeMultiplier);
      }
      if (method === 'tokenJar()') {
        return encode(['address'], options.jar ?? basePools.tokenJar);
      }
      if (method === 'pollTokenJar()') {
        return encode(['address'], options.polledJar ?? NULL_ADDRESS);
      }
    }

    if (addr === BASE_STATE_VIEW && method === 'getSlot0(bytes32)') {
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

    if (method === 'balanceOf(address)') {
      const [holder] = defaultAbiCoder.decode(['address'], args);
      const fixture = fixtures.find(
        f => f.externalPool === holder.toLowerCase(),
      )!;
      const idx = addr === fixture.token0 ? 0 : 1;
      return encode(
        ['uint256'],
        options.zeroBalances ? '0' : fixture.balances[idx],
      );
    }

    const fixture = fixtures.find(f => f.externalPool === addr);
    if (!fixture) {
      throw new Error(`Unexpected RPC call to ${target} (${method})`);
    }

    if (method === 'token0()') {
      return encode(
        ['address'],
        options.swapTokens ? fixture.token1 : fixture.token0,
      );
    }
    if (method === 'token1()') {
      return encode(
        ['address'],
        options.swapTokens ? fixture.token0 : fixture.token1,
      );
    }
    if (method === 'slot0()') {
      return encode(
        ['uint160', 'int24', 'uint16', 'uint16', 'uint16', 'bool'],
        fixture.sqrtPriceX96,
        fixture.tick,
        0,
        1,
        1,
        options.locked ? false : fixture.unlocked,
      );
    }
    if (method === 'liquidity()') {
      return encode(['uint128'], fixture.liquidity);
    }
    if (method === 'fee()') {
      return encode(['uint24'], options.invalidFee ? 1_000_000 : fixture.fee);
    }
    if (method === 'tickSpacing()') {
      return encode(
        ['int24'],
        options.wrongTickSpacing ? 60 : fixture.tickSpacing,
      );
    }
    if (method === 'tickBitmap(int16)') {
      const [wordPos] = defaultAbiCoder.decode(['int16'], args);
      const map = fixture.tickBitmap as Partial<Record<string, string>>;
      return encode(['uint256'], map[wordPos.toString()] ?? '0');
    }
    if (method === 'ticks(int24)') {
      const [tickIdx] = defaultAbiCoder.decode(['int24'], args);
      const map = fixture.ticks as Partial<Record<string, string>>;
      const liquidityNet = map[tickIdx.toString()] ?? '0';
      return encode(
        [
          'uint128',
          'int128',
          'int128',
          'uint256',
          'uint256',
          'uint256',
          'int56',
          'uint160',
          'uint32',
          'bool',
        ],
        0,
        liquidityNet,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        liquidityNet !== '0',
      );
    }

    throw new Error(`Unhandled RPC call: ${target} ${method}`);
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
        network: Network.BASE,
        wrappedNativeTokenAddress: '0x4200000000000000000000000000000000000006',
        subgraphProxyUrl: '',
        theGraphKey: '',
      },
    },
    provider: { getBlockNumber: jest.fn(async () => blockNumber) },
    multiWrapper,
    web3Provider: new Web3(),
    getLogger: () => logger,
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
    getUsdTokenAmounts: jest.fn(async (tokens: [string, bigint][]) =>
      tokens.map(([addr, amount]) =>
        addr.toLowerCase() === '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
          ? Number(amount) / 1e6
          : Number(amount) / 1e8,
      ),
    ),
  } as unknown as IDexHelper;

  const hook = new AeroSlipstreamXStocksW1Hook(dexHelper, Network.BASE, logger);
  return { hook, dexHelper, rpc };
}

describe('AeroSlipstreamXStocksW1Hook', () => {
  it('rejects non-Base networks', () => {
    const { dexHelper } = setup();
    const logger = getLogger('AeroSlipstreamXStocksW1Hook net');
    logger.level = 'off';
    expect(
      () => new AeroSlipstreamXStocksW1Hook(dexHelper, Network.MAINNET, logger),
    ).toThrow('AeroSlipstreamXStocksW1Hook requires Base');
  });

  it('matches live Base on-chain hook.quote() with 0-wei parity across all 12 pools and multi-tick swaps', async () => {
    const { hook } = setup();
    let multiTickCount = 0;

    expect(basePools.pools.length).toBe(12);
    for (const fixture of basePools.pools) {
      for (const zeroForOne of [true, false]) {
        const cases = fixture.quotes.filter(q => q.zeroForOne === zeroForOne);
        expect(cases.length).toBeGreaterThanOrEqual(4);

        const amounts = cases.map(c => BigInt(c.amountIn));
        const res = await hook.quoteExactInput(
          fixture.id,
          zeroForOne,
          amounts,
          blockNumber,
        );
        expect(res).not.toBeNull();
        expect(res!.prices).toEqual(cases.map(c => BigInt(c.expectedOut)));

        const maxCrosses = Math.max(...cases.map(c => c.crosses));
        expect(res!.gasCost).toBe(260_000 + maxCrosses * 65_000);
        multiTickCount += cases.filter(c => c.crosses > 0).length;
      }
    }
    expect(multiTickCount).toBeGreaterThanOrEqual(40);
  });

  it('returns external pool token balances from getReserves()', async () => {
    const { hook } = setup();
    for (const fixture of basePools.pools) {
      const reserves = await hook.getReserves(fixture.id, blockNumber);
      expect(reserves).toEqual([
        BigInt(fixture.balances[0]),
        BigInt(fixture.balances[1]),
      ]);
    }
  });

  it('applies directional protocol fees when protocolFee and tokenJar are active', async () => {
    const fixture = basePools.pools[0];
    const zfoCase = fixture.quotes.find(q => q.zeroForOne)!;
    const ofzCase = fixture.quotes.find(q => !q.zeroForOne)!;

    // Baseline without protocol fee
    const { hook: zeroFeeHook } = setup(basePools.pools, { protocolFee: 0 });
    const zfoRaw = (await zeroFeeHook.quoteExactInput(
      fixture.id,
      true,
      [BigInt(zfoCase.amountIn)],
      blockNumber,
    ))!.prices[0];
    const ofzRaw = (await zeroFeeHook.quoteExactInput(
      fixture.id,
      false,
      [BigInt(ofzCase.amountIn)],
      blockNumber,
    ))!.prices[0];

    // zeroForOneFee = 2 (lower 12 bits), oneForZeroFee = 3 (upper 12 bits)
    const packedProtocolFee = 2 | (3 << 12);

    const { hook: activeJarHook } = setup(basePools.pools, {
      protocolFee: packedProtocolFee,
      jar: JAR,
    });
    const zfoRes = await activeJarHook.quoteExactInput(
      fixture.id,
      true,
      [BigInt(zfoCase.amountIn)],
      blockNumber,
    );
    const ofzRes = await activeJarHook.quoteExactInput(
      fixture.id,
      false,
      [BigInt(ofzCase.amountIn)],
      blockNumber,
    );

    const mult = BigInt(basePools.protocolFeeMultiplier);
    expect(zfoRes!.prices[0]).toBe(
      zfoRaw - FullMath.mulDivRoundingUp(zfoRaw, 2n * mult, PIPS),
    );
    expect(ofzRes!.prices[0]).toBe(
      ofzRaw - FullMath.mulDivRoundingUp(ofzRaw, 3n * mult, PIPS),
    );

    // Falls back to pollTokenJar() when tokenJar() is zero
    const { hook: polledHook } = setup(basePools.pools, {
      protocolFee: packedProtocolFee,
      jar: NULL_ADDRESS,
      polledJar: JAR,
    });
    const polledRes = await polledHook.quoteExactInput(
      fixture.id,
      true,
      [BigInt(zfoCase.amountIn)],
      blockNumber,
    );
    expect(polledRes!.prices[0]).toBe(zfoRes!.prices[0]);

    // Skips protocol fee when both tokenJar() and pollTokenJar() return zero
    const { hook: noJarHook } = setup(basePools.pools, {
      protocolFee: packedProtocolFee,
      jar: NULL_ADDRESS,
      polledJar: NULL_ADDRESS,
    });
    const noJarRes = await noJarHook.quoteExactInput(
      fixture.id,
      true,
      [BigInt(zfoCase.amountIn)],
      blockNumber,
    );
    expect(noJarRes!.prices[0]).toBe(zfoRaw);
  });

  it('rejects locked, uninitialized, unmapped, mismatched, or invalid pool states', async () => {
    const [fixture] = basePools.pools;
    const validAmount = BigInt(fixture.quotes[0].amountIn);

    for (const opts of [
      { locked: true },
      { uninitialized: true },
      { unmapped: true },
      { swapTokens: true },
      { invalidFee: true },
      { invalidAuthorFee: true },
      { wrongTickSpacing: true },
    ]) {
      const { hook } = setup(basePools.pools, opts);
      expect(await hook.getReserves(fixture.id, blockNumber)).toBeNull();
      expect(
        await hook.quoteExactInput(
          fixture.id,
          true,
          [validAmount],
          blockNumber,
        ),
      ).toBeNull();
    }

    const { hook: zeroBal } = setup(basePools.pools, { zeroBalances: true });
    expect(await zeroBal.getReserves(fixture.id, blockNumber)).toBeNull();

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
      await hook.quoteExactInput(
        fixture.id,
        true,
        [MAX_INPUT + 1n],
        blockNumber,
      ),
    ).toBeNull();
  });

  it('returns null on partial fill or negative liquidity after tick cross', async () => {
    const [fixture] = basePools.pools;
    const partialFill = await quoteExactInput(
      {
        sqrtPriceX96: BigInt(fixture.sqrtPriceX96),
        tick: BigInt(fixture.tick),
        liquidity: 0n,
        fee: BigInt(fixture.fee),
        tickSpacing: BigInt(fixture.tickSpacing),
        authorFeePips: BigInt(fixture.feePips),
        balances: [BigInt(fixture.balances[0]), BigInt(fixture.balances[1])],
        protocolFees: [0n, 0n],
      },
      async () => 0n,
      async () => 0n,
      true,
      1_000_000n,
    );
    expect(partialFill).toBeNull();

    // Negative liquidity after crossing an initialized tick must return null
    const underflow = await quoteExactInput(
      {
        sqrtPriceX96: BigInt(fixture.sqrtPriceX96),
        tick: BigInt(fixture.tick),
        liquidity: 1_000_000n,
        fee: BigInt(fixture.fee),
        tickSpacing: BigInt(fixture.tickSpacing),
        authorFeePips: BigInt(fixture.feePips),
        balances: [BigInt(fixture.balances[0]), BigInt(fixture.balances[1])],
        protocolFees: [0n, 0n],
      },
      async () => (1n << 256n) - 1n,
      async () => 2_000_000n, // zeroForOne negates liquidityNet -> 1e6 - 2e6 < 0
      true,
      100_000_000_000n,
    );
    expect(underflow).toBeNull();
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
  });

  it('integrates with UniswapV4 on Base for quoting, liquidity discovery, and pre-settled calldata', async () => {
    const { dexHelper } = setup();
    const dex = new UniswapV4(Network.BASE, 'UniswapV4', dexHelper);
    const usdcNvdac = AERO_SLIPSTREAM_XSTOCKS_W1_POOLS[0];
    const usdcNvdacFixture = basePools.pools[0];
    const token0 = { address: usdcNvdac.token0.address, decimals: 6 };
    const token1 = { address: usdcNvdac.token1.address, decimals: 8 };

    const sellIds = await dex.getPoolIdentifiers(
      token0,
      token1,
      SwapSide.SELL,
      blockNumber,
    );
    expect(sellIds).toContain(usdcNvdac.id);

    const buyIds = await dex.getPoolIdentifiers(
      token0,
      token1,
      SwapSide.BUY,
      blockNumber,
    );
    expect(buyIds).not.toContain(usdcNvdac.id);

    const inCases = usdcNvdacFixture.quotes.filter(c => c.zeroForOne);
    const amounts = inCases.map(c => BigInt(c.amountIn));
    const prices = await dex.getPricesVolume(
      token0,
      token1,
      amounts,
      SwapSide.SELL,
      blockNumber,
      [usdcNvdac.id],
    );
    expect(prices).not.toBeNull();
    expect(prices![0].prices).toEqual(inCases.map(c => BigInt(c.expectedOut)));
    expect(prices![0].poolIdentifiers).toEqual([usdcNvdac.id]);

    // Verify pre-settled calldata: SETTLE -> SWAP_EXACT_IN_SINGLE -> TAKE
    const amountIn = amounts[2]; // multi-tick swap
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

    // Top pools for USDC should include all 12 xStocks Slipstream pools even when subgraph fails
    const topPools = await dex.getTopPoolsForToken(token0.address, 20);
    for (const pool of AERO_SLIPSTREAM_XSTOCKS_W1_POOLS) {
      expect(topPools.map(p => p.address)).toContain(pool.id);
      const entry = topPools.find(p => p.address === pool.id)!;
      expect(entry.liquidityUSD).toBeGreaterThan(0);
      expect(entry.connectorTokens[0].liquidityUSD).toBeGreaterThan(
        0 * UNISWAPV4_EFFICIENCY_FACTOR,
      );
    }
  });
});
