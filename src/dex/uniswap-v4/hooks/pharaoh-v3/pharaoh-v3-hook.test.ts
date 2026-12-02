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
  AVALANCHE_STATE_VIEW,
  PHARAOH_V3_HOOK,
  PHARAOH_V3_POOLS,
} from './config';
import { MAX_INPUT, quoteExactInput } from './math';
import { PharaohV3Hook } from './pharaoh-v3-hook';
import avalanchePools from './testdata/avalanche-pools.json';

const { blockNumber } = avalanchePools;
const JAR = '0x0000000000000000000000000000000000000001';
const WAVAX_ADDRESS = '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7';
const BTCB_ADDRESS = '0x152b9d0fdc40c096757f570a51e494bd4b943e50';
const USDC_ADDRESS = '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e';
const router = new Interface(RouterAbi);
const avalancheConfig = UniswapV4Config.UniswapV4[Network.AVALANCHE];
const PIPS = ProtocolFeeLibrary.PIPS_DENOMINATOR;

type RpcCall = { target: string; callData: string };
type PoolFixture = (typeof avalanchePools.pools)[number];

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
  fixtures: PoolFixture[] = avalanchePools.pools,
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
  const logger = getLogger('PharaohV3Hook test');
  logger.level = 'off';
  const encode = (types: string[], ...values: unknown[]) =>
    defaultAbiCoder.encode(types, values);
  let failSlot0Once = Boolean(options.failNextSlot0);

  const rpc = jest.fn(({ target, callData }: RpcCall) => {
    const addr = target.toLowerCase();
    const method = methodBySelector.get(callData.slice(0, 10));
    const args = '0x' + callData.slice(10);

    if (addr === PHARAOH_V3_HOOK) {
      if (method === 'poolIdToExternalPool(bytes32)') {
        if (options.unmapped) return encode(['address'], NULL_ADDRESS);
        const [poolId] = defaultAbiCoder.decode(['bytes32'], args);
        const match = fixtures.find(f => f.id === poolId.toLowerCase());
        return encode(['address'], match?.externalPool ?? NULL_ADDRESS);
      }
      if (method === 'feePips()') {
        return encode(['uint24'], avalanchePools.feePips);
      }
      if (method === 'protocolFeeMultiplier()') {
        return encode(['uint24'], avalanchePools.protocolFeeMultiplier);
      }
      if (method === 'tokenJar()') {
        return encode(['address'], options.jar ?? avalanchePools.tokenJar);
      }
      if (method === 'pollTokenJar()') {
        return encode(['address'], options.polledJar ?? NULL_ADDRESS);
      }
    }

    if (addr === AVALANCHE_STATE_VIEW && method === 'getSlot0(bytes32)') {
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
      if (failSlot0Once) {
        failSlot0Once = false;
        throw new Error('transient RPC failure');
      }
      return encode(
        ['uint160', 'int24', 'uint16', 'uint16', 'uint16', 'uint32', 'bool'],
        fixture.sqrtPriceX96,
        fixture.tick,
        0,
        1,
        1,
        1_000_000,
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
        options.wrongTickSpacing ? 200 : fixture.tickSpacing,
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
        network: Network.AVALANCHE,
        wrappedNativeTokenAddress: WAVAX_ADDRESS,
        subgraphProxyUrl: '',
        theGraphKey: '',
      },
    },
    provider: {
      _isProvider: true,
      getBlockNumber: jest.fn(async () => blockNumber),
    },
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
      tokens.map(([addr, amount]) => {
        const lower = addr.toLowerCase();
        if (lower === BTCB_ADDRESS) return (Number(amount) / 1e8) * 90_000;
        if (lower === USDC_ADDRESS) return Number(amount) / 1e6;
        return (Number(amount) / 1e18) * 10;
      }),
    ),
  } as unknown as IDexHelper;

  const hook = new PharaohV3Hook(dexHelper, Network.AVALANCHE, logger);
  return { hook, dexHelper, rpc };
}

describe('PharaohV3Hook (Avalanche PharaohV3Aggregator)', () => {
  it('rejects non-Avalanche networks', () => {
    const { dexHelper } = setup();
    const logger = getLogger('PharaohV3Hook net');
    logger.level = 'off';
    expect(() => new PharaohV3Hook(dexHelper, Network.MAINNET, logger)).toThrow(
      'PharaohV3Hook requires Avalanche',
    );
  });

  it('matches live Avalanche on-chain quotes with 0-wei parity across all 3 pools and multi-tick swaps', async () => {
    const { hook } = setup();
    let multiTickCount = 0;

    expect(avalanchePools.pools.length).toBe(3);
    for (const fixture of avalanchePools.pools) {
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
    expect(multiTickCount).toBeGreaterThanOrEqual(6);
  });

  it('returns external pool token balances from getReserves()', async () => {
    const { hook } = setup();
    for (const fixture of avalanchePools.pools) {
      const reserves = await hook.getReserves(fixture.id, blockNumber);
      expect(reserves).toEqual([
        BigInt(fixture.balances[0]),
        BigInt(fixture.balances[1]),
      ]);
    }
  });

  it('applies directional protocol fees when protocolFee and tokenJar are active', async () => {
    const fixture = avalanchePools.pools[0];
    const zfoCase = fixture.quotes.find(q => q.zeroForOne)!;
    const ofzCase = fixture.quotes.find(q => !q.zeroForOne)!;

    // zeroForOneFee = 2 (lower 12 bits), oneForZeroFee = 3 (upper 12 bits)
    const packedProtocolFee = 2 | (3 << 12);

    const { hook: activeJarHook } = setup(avalanchePools.pools, {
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

    const mult = BigInt(avalanchePools.protocolFeeMultiplier);
    const zfoRaw = BigInt(zfoCase.expectedOut);
    const ofzRaw = BigInt(ofzCase.expectedOut);
    expect(zfoRes!.prices[0]).toBe(
      zfoRaw - FullMath.mulDivRoundingUp(zfoRaw, 2n * mult, PIPS),
    );
    expect(ofzRes!.prices[0]).toBe(
      ofzRaw - FullMath.mulDivRoundingUp(ofzRaw, 3n * mult, PIPS),
    );

    // Falls back to pollTokenJar() when tokenJar() is zero
    const { hook: polledHook } = setup(avalanchePools.pools, {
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
    const { hook: noJarHook } = setup(avalanchePools.pools, {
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

  it('rejects locked, uninitialized, unmapped, mismatched, or invalid pool states and invalid inputs', async () => {
    const [fixture] = avalanchePools.pools;
    const validAmount = BigInt(fixture.quotes[0].amountIn);

    for (const opts of [
      { locked: true },
      { uninitialized: true },
      { unmapped: true },
      { swapTokens: true },
      { invalidFee: true },
      { wrongTickSpacing: true },
    ]) {
      const { hook } = setup(avalanchePools.pools, opts);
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

    const { hook: zeroBal } = setup(avalanchePools.pools, {
      zeroBalances: true,
    });
    expect(await zeroBal.getReserves(fixture.id, blockNumber)).toBeNull();

    const { hook } = setup();
    expect(
      await hook.getReserves(
        '0x0000000000000000000000000000000000000000000000000000000000000000',
        blockNumber,
      ),
    ).toBeNull();
    expect(await hook.getReserves(fixture.id, 0)).toBeNull();
    expect(await hook.getReserves(fixture.id, -1)).toBeNull();
    expect(
      await hook.quoteExactInput(fixture.id, true, [0n], blockNumber),
    ).toBeNull();
    expect(
      await hook.quoteExactInput(fixture.id, true, [-1n], blockNumber),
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

  it('returns null on partial fill, negative post-cross liquidity, excessive protocolFee, or excessive tick crosses', async () => {
    const [fixture] = avalanchePools.pools;
    const baseState = {
      sqrtPriceX96: BigInt(fixture.sqrtPriceX96),
      tick: BigInt(fixture.tick),
      liquidity: BigInt(fixture.liquidity),
      fee: BigInt(fixture.fee),
      tickSpacing: BigInt(fixture.tickSpacing),
      authorFeePips: BigInt(avalanchePools.feePips),
      balances: [
        BigInt(fixture.balances[0]),
        BigInt(fixture.balances[1]),
      ] as const,
      protocolFees: [0n, 0n] as const,
    };

    // Partial fill with zero liquidity
    expect(
      await quoteExactInput(
        { ...baseState, liquidity: 0n },
        async () => 0n,
        async () => 0n,
        true,
        1_000_000n,
      ),
    ).toBeNull();

    // Reject protocolFee >= PIPS
    expect(
      await quoteExactInput(
        { ...baseState, protocolFees: [PIPS, 0n] },
        async () => 0n,
        async () => 0n,
        true,
        1_000_000n,
      ),
    ).toBeNull();

    // Negative liquidity guard after crossing a tick with corrupted liquidityNet
    const tinyLiquidity = 1_000_000_000n;
    const allOnesWord = (1n << 256n) - 1n;
    expect(
      await quoteExactInput(
        { ...baseState, liquidity: tinyLiquidity },
        async () => allOnesWord,
        async () => tinyLiquidity + 1n,
        true,
        10n ** 22n,
      ),
    ).toBeNull();

    // Exceeds MAX_CROSSES (32) when every tick is initialized with small liquidity
    expect(
      await quoteExactInput(
        { ...baseState, liquidity: tinyLiquidity },
        async () => allOnesWord,
        async () => 0n,
        true,
        10n ** 22n,
      ),
    ).toBeNull();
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

    const [fixture] = avalanchePools.pools;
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
    const { hook: retryHook } = setup(avalanchePools.pools, {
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

  it('integrates with UniswapV4 on Avalanche for quoting, native AVAX discovery & quotes, and pre-settled calldata', async () => {
    const { dexHelper } = setup();
    const dex = new UniswapV4(Network.AVALANCHE, 'UniswapV4', dexHelper);
    const btcbWavax = PHARAOH_V3_POOLS[0];
    const wavaxUsdc = PHARAOH_V3_POOLS[1];
    const wetheWavax = PHARAOH_V3_POOLS[2];
    const btcbWavaxFixture = avalanchePools.pools[0];
    const wavaxUsdcFixture = avalanchePools.pools[1];

    const btcbToken = { address: btcbWavax.token0.address, decimals: 8 };
    const wavaxToken = { address: WAVAX_ADDRESS, decimals: 18 };
    const nativeAvax = { address: ETHER_ADDRESS, decimals: 18 };
    const usdcToken = { address: wavaxUsdc.token1.address, decimals: 6 };

    const sellIds = await dex.getPoolIdentifiers(
      btcbToken,
      wavaxToken,
      SwapSide.SELL,
      blockNumber,
    );
    expect(sellIds).toContain(btcbWavax.id);

    const buyIds = await dex.getPoolIdentifiers(
      btcbToken,
      wavaxToken,
      SwapSide.BUY,
      blockNumber,
    );
    expect(buyIds).not.toContain(btcbWavax.id);

    // Native AVAX -> USDC (WAVAX is currency0) and Native AVAX -> BTC.b (WAVAX is currency1)
    const avaxToUsdcCases = wavaxUsdcFixture.quotes.filter(c => c.zeroForOne);
    const avaxToUsdcPrices = await dex.getPricesVolume(
      nativeAvax,
      usdcToken,
      avaxToUsdcCases.map(c => BigInt(c.amountIn)),
      SwapSide.SELL,
      blockNumber,
      [wavaxUsdc.id],
    );
    expect(avaxToUsdcPrices).not.toBeNull();
    expect(avaxToUsdcPrices![0].prices).toEqual(
      avaxToUsdcCases.map(c => BigInt(c.expectedOut)),
    );

    const avaxToBtcbCases = btcbWavaxFixture.quotes.filter(c => !c.zeroForOne);
    const avaxToBtcbPrices = await dex.getPricesVolume(
      nativeAvax,
      btcbToken,
      avaxToBtcbCases.map(c => BigInt(c.amountIn)),
      SwapSide.SELL,
      blockNumber,
      [btcbWavax.id],
    );
    expect(avaxToBtcbPrices).not.toBeNull();
    expect(avaxToBtcbPrices![0].prices).toEqual(
      avaxToBtcbCases.map(c => BigInt(c.expectedOut)),
    );

    const inCases = btcbWavaxFixture.quotes.filter(c => c.zeroForOne);
    const amounts = inCases.map(c => BigInt(c.amountIn));
    const prices = await dex.getPricesVolume(
      btcbToken,
      wavaxToken,
      amounts,
      SwapSide.SELL,
      blockNumber,
      [btcbWavax.id],
    );
    expect(prices).not.toBeNull();
    expect(prices![0].prices).toEqual(inCases.map(c => BigInt(c.expectedOut)));
    expect(prices![0].poolIdentifiers).toEqual([btcbWavax.id]);

    // Verify pre-settled calldata: SETTLE -> SWAP_EXACT_IN_SINGLE -> TAKE
    const amountIn = amounts[3];
    const swapData = prices![0].data;
    const paramData = dex.getDexParam(
      btcbToken.address,
      wavaxToken.address,
      amountIn.toString(),
      '0',
      JAR,
      swapData,
      SwapSide.SELL,
    );
    expect(paramData.targetExchange).toBe(avalancheConfig.router);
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
      btcbToken.address,
      wavaxToken.address,
      swapData,
      amountIn,
      0n,
      JAR,
      WAVAX_ADDRESS,
      true,
    );
    expect(multiHopIn.toLowerCase()).toContain(PHARAOH_V3_HOOK.slice(2));
    const multiHopOut = swapExactOutputCalldata(
      btcbToken.address,
      wavaxToken.address,
      swapData,
      amountIn,
      amountIn * 2n,
      JAR,
      WAVAX_ADDRESS,
    );
    expect(multiHopOut.toLowerCase()).toContain(PHARAOH_V3_HOOK.slice(2));

    // Top pools for WAVAX, native AVAX (ETHER_ADDRESS), and NULL_ADDRESS must discover all 3 pools
    const wavaxTopPools = await dex.getTopPoolsForToken(WAVAX_ADDRESS, 20);
    const avaxTopPools = await dex.getTopPoolsForToken(ETHER_ADDRESS, 20);
    const nullTopPools = await dex.getTopPoolsForToken(NULL_ADDRESS, 20);

    for (const [pool, expectedConnector] of [
      [btcbWavax, btcbWavax.token0.address],
      [wavaxUsdc, wavaxUsdc.token1.address],
      [wetheWavax, wetheWavax.token0.address],
    ] as const) {
      const wavaxEntry = wavaxTopPools.find(p => p.address === pool.id);
      const avaxEntry = avaxTopPools.find(p => p.address === pool.id);
      const nullEntry = nullTopPools.find(p => p.address === pool.id);
      expect(wavaxEntry).toBeDefined();
      expect(avaxEntry).toBeDefined();
      expect(nullEntry).toBeDefined();
      expect(wavaxEntry!.liquidityUSD).toBeGreaterThan(0);
      expect(wavaxEntry!.connectorTokens[0].address).toBe(expectedConnector);
      expect(avaxEntry!.connectorTokens[0].address).toBe(expectedConnector);
      expect(nullEntry!.connectorTokens[0].address).toBe(expectedConnector);
      expect(avaxEntry!.liquidityUSD).toBe(wavaxEntry!.liquidityUSD);
      expect(nullEntry!.liquidityUSD).toBe(wavaxEntry!.liquidityUSD);
      expect(avaxEntry!.connectorTokens[0].liquidityUSD).toBe(
        wavaxEntry!.connectorTokens[0].liquidityUSD,
      );
      expect(avaxEntry!.connectorTokens[0].liquidityUSD).toBeGreaterThan(
        0 * UNISWAPV4_EFFICIENCY_FACTOR,
      );
    }
  });
});
