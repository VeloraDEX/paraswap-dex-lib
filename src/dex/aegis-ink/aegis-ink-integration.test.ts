import { defaultAbiCoder, Interface } from '@ethersproject/abi';
import { keccak256 } from '@ethersproject/keccak256';
import { OptimalRate } from '@paraswap/core';
import Web3 from 'web3';
import QuoterAbi from '../../abi/uniswap-v4/quoter.abi.json';
import RouterAbi from '../../abi/uniswap-v4/router.abi.json';
import {
  ETHER_ADDRESS,
  Network,
  NULL_ADDRESS,
  SwapSide,
} from '../../constants';
import { IDexHelper } from '../../dex-helper';
import { Executor03BytecodeBuilder } from '../../executor/Executor03BytecodeBuilder';
import { normaliseRemoteDexExchangeParam } from '../../generic-swap-transaction-builder';
import { MultiCallParams } from '../../lib/multi-wrapper';
import { AegisInk } from './aegis-ink';

const BLOCK = 63439883;
const RECIPIENT = '0x0000000000000000000000000000000000000010';
const WETH = '0x4200000000000000000000000000000000000006';
const USDC = {
  address: '0x2d270e6886d130d724215a266106e6832161eaed',
  decimals: 6,
};
const USDG = {
  address: '0xe343167631d89b6ffc58b88d6b7fb0228795491d',
  decimals: 6,
};
const ETH = { address: ETHER_ADDRESS, decimals: 18 };
const WAAPLX = {
  address: '0x943bf64d566c32a2bcd41ac92fb63c111cc9de8f',
  decimals: 18,
};

const UNISWAP = {
  quoter: '0x8928074ca1b241d8ec02815881c1af11e8bc5219',
  poolManager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
  router: '0x112908dac86e20e7241b0927479ea3bf935d1fa0',
};
const CALAMARI = {
  quoter: '0x0739cbf29d499e8c6c3c0b2e3bc2151e986aaa3c',
  poolManager: '0x6e4723a612831afb9f5b2a5ae22723c37aab9560',
  router: '0x88b60d8d91457c297d50f3739481db10c9097e5c',
};

const AEGIS_MARKET = {
  chainId: 57073,
  kind: 'aegis-direct-v4',
  status: 'enabled',
  poolId: '0xf58608d5185583091b9724b7fd77a5b64b64ff84d9b69367b7edebf3bf07eb06',
  poolKey: {
    currency0: USDC.address,
    currency1: USDG.address,
    fee: 8388608,
    tickSpacing: 1,
    hooks: '0xe449e013004db4a5681e9622ca10c5ba0ea610cc',
  },
  metrics: { tvlUsd: 61_145 },
};

const CALAMARI_MARKET = {
  ...AEGIS_MARKET,
  poolId: '0x9a200a7cee225100c1365a0da330a976f3977c1606f6bdbf8c2411f4aae061bc',
  poolKey: {
    ...AEGIS_MARKET.poolKey,
    currency0: NULL_ADDRESS,
    currency1: WAAPLX.address,
    hooks: '0x2f449fa3f078960313749bc45ffcde0987f790cc',
  },
  metrics: { tvlUsd: 23_960 },
};

const QUOTER = new Interface(QuoterAbi);
const ROUTER = new Interface(RouterAbi);

function hashPoolKey(poolKey: typeof AEGIS_MARKET.poolKey) {
  const { currency0, currency1, fee, tickSpacing, hooks } = poolKey;
  return keccak256(
    defaultAbiCoder.encode(
      ['address', 'address', 'uint24', 'int24', 'address'],
      [currency0, currency1, fee, tickSpacing, hooks],
    ),
  );
}

function alternatePool(
  tickSpacing: number,
  hooks = AEGIS_MARKET.poolKey.hooks,
) {
  const poolKey = { ...AEGIS_MARKET.poolKey, tickSpacing, hooks };
  return { ...AEGIS_MARKET, poolId: hashPoolKey(poolKey), poolKey };
}

function mockHelper(
  rows: (typeof AEGIS_MARKET)[],
  results: Array<[bigint, number] | undefined> = [],
) {
  const get = jest.fn().mockResolvedValue(rows);
  const tryAggregate = jest.fn(
    async (
      _mandatory: boolean,
      calls: MultiCallParams<unknown>[],
      _blockNumber?: number | string,
    ) =>
      calls.map((call, index) => {
        const result = results[index];
        if (!result) return { success: false };
        const { name } = QUOTER.parseTransaction({ data: call.callData });
        return {
          success: true,
          returnData: call.decodeFunction(
            QUOTER.encodeFunctionResult(name, result),
          ),
        };
      }),
  );
  const helper = {
    web3Provider: new Web3(),
    config: {
      data: {
        network: Network.INK,
        wrappedNativeTokenAddress: WETH,
        augustusAddress: NULL_ADDRESS,
        augustusV6Address: NULL_ADDRESS,
      },
    },
    httpRequest: { get },
    multiWrapper: { tryAggregate },
  } as unknown as IDexHelper;
  return { helper, get, tryAggregate };
}

function decodeSwap(exchangeData: string, withMinHopPrice: boolean) {
  const [commands, inputs] = ROUTER.decodeFunctionData(
    'execute(bytes,bytes[])',
    exchangeData,
  );
  const [actions, params] = defaultAbiCoder.decode(
    ['bytes', 'bytes[]'],
    inputs[0],
  );
  const swapTuple = withMinHopPrice
    ? 'tuple((address,address,uint24,int24,address),bool,uint128,uint128,uint256,bytes)'
    : 'tuple((address,address,uint24,int24,address),bool,uint128,uint128,bytes)';
  const [swap] = defaultAbiCoder.decode([swapTuple], params[0]);
  return { commands, actions, params, swap };
}

function replaceWord(calldata: string, offset: number, amount: bigint) {
  const start = 2 + 2 * offset;
  return (
    calldata.slice(0, start) +
    amount.toString(16).padStart(64, '0') +
    calldata.slice(start + 64)
  );
}

describe('Aegis markets on Ink', () => {
  it('discovers enabled pools only under their own deployment', async () => {
    const { helper, get } = mockHelper([
      AEGIS_MARKET,
      CALAMARI_MARKET,
      { ...alternatePool(2), status: 'disabled' },
      { ...alternatePool(3), chainId: 1 },
      { ...alternatePool(4), kind: 'other' },
      alternatePool(5, NULL_ADDRESS),
      {
        ...alternatePool(6),
        poolKey: { ...AEGIS_MARKET.poolKey, tickSpacing: 7 },
      },
    ]);
    const uniswap = new AegisInk(Network.INK, 'AegisUniswapV4', helper);
    const calamari = new AegisInk(Network.INK, 'AegisCalamari', helper);

    await expect(
      uniswap.getPoolIdentifiers(USDC, USDG, SwapSide.SELL, BLOCK),
    ).resolves.toEqual([`aegisuniswapv4_${AEGIS_MARKET.poolId}`]);
    await expect(
      calamari.getPoolIdentifiers(ETH, WAAPLX, SwapSide.SELL, BLOCK),
    ).resolves.toEqual([`aegiscalamari_${CALAMARI_MARKET.poolId}`]);
    await expect(
      uniswap.getPoolIdentifiers(ETH, WAAPLX, SwapSide.SELL, BLOCK),
    ).resolves.toEqual([]);
    await expect(
      calamari.getPoolIdentifiers(USDC, USDG, SwapSide.SELL, BLOCK),
    ).resolves.toEqual([]);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('batch-quotes the exact-input amounts and preserves failed positions', async () => {
    const { helper, tryAggregate } = mockHelper(
      [AEGIS_MARKET],
      [[999912n, 85_000], undefined],
    );
    const dex = new AegisInk(Network.INK, 'AegisUniswapV4', helper);
    const amount = 1_000_000n;
    const prices = await dex.getPricesVolume(
      USDC,
      USDG,
      [0n, amount, 10n * amount, amount],
      SwapSide.SELL,
      BLOCK,
    );

    expect(tryAggregate).toHaveBeenCalledTimes(1);
    const [mandatory, calls, block] = tryAggregate.mock.calls[0];
    expect(mandatory).toBe(false);
    expect(block).toBe(BLOCK);
    expect(calls.map(call => call.target)).toEqual([
      UNISWAP.quoter,
      UNISWAP.quoter,
    ]);
    const call = QUOTER.decodeFunctionData(
      'quoteExactInputSingle',
      calls[0].callData,
    )[0];
    expect(call.zeroForOne).toBe(true);
    expect(call.exactAmount.toString()).toBe(amount.toString());
    expect(call.hookData).toBe('0x');
    expect(call.poolKey.hooks.toLowerCase()).toBe(AEGIS_MARKET.poolKey.hooks);
    expect(prices).toHaveLength(1);
    expect(prices?.[0]).toMatchObject({
      unit: 999912n,
      prices: [0n, 999912n, 0n, 999912n],
      gasCost: [0, 145000, 0, 145000],
      targetExchange: UNISWAP.router,
      poolAddresses: [UNISWAP.poolManager],
    });
    const calldataGas = dex.getCalldataGasCost(prices![0]);
    expect(calldataGas[1]).toBeGreaterThan(0);
    expect(calldataGas).toEqual([0, calldataGas[1], 0, calldataGas[1]]);
    const buyGas = dex.getCalldataGasCost({
      ...prices![0],
      data: { ...prices![0].data, side: SwapSide.BUY },
    });
    expect(buyGas[1]).toBeGreaterThan(calldataGas[1]);

    const exchange = dex.getDexParam(
      USDC.address,
      USDG.address,
      amount.toString(),
      '999912',
      RECIPIENT,
      prices![0].data,
      SwapSide.SELL,
    );
    const { commands, actions, swap } = decodeSwap(
      exchange.exchangeData,
      false,
    );
    expect(exchange.targetExchange).toBe(UNISWAP.router);
    expect(exchange.transferSrcTokenBeforeSwap).toBe(UNISWAP.router);
    expect(commands).toBe('0x10');
    expect(actions).toBe('0x060b0e');
    expect(swap[0][4].toLowerCase()).toBe(AEGIS_MARKET.poolKey.hooks);
    expect(swap[2].toString()).toBe(amount.toString());
    expect(swap[4]).toBe('0x');
    expect(exchange.insertFromAmountPos).toEqual(expect.any(Number));
    const repriced = replaceWord(
      exchange.exchangeData,
      exchange.insertFromAmountPos!,
      2n,
    );
    expect(decodeSwap(repriced, false).swap[2].toString()).toBe('2');
  });

  it('quotes Calamari exact output and encodes its single-hop price-bound field', async () => {
    const amountIn = 4_475_000_000_000_000_000n;
    const amountOut = 1_000_000_000_000_000_000n;
    const { helper, tryAggregate } = mockHelper(
      [CALAMARI_MARKET],
      [[amountIn, 95_000]],
    );
    const dex = new AegisInk(Network.INK, 'AegisCalamari', helper);
    const prices = await dex.getPricesVolume(
      WAAPLX,
      ETH,
      [amountOut],
      SwapSide.BUY,
      BLOCK,
    );
    const [, calls] = tryAggregate.mock.calls[0];
    expect(calls).toHaveLength(1);
    expect(calls[0].target).toBe(CALAMARI.quoter);
    const call = QUOTER.decodeFunctionData(
      'quoteExactOutputSingle',
      calls[0].callData,
    )[0];
    expect(call.zeroForOne).toBe(false);
    expect(call.exactAmount.toString()).toBe(amountOut.toString());
    expect(prices?.[0]).toMatchObject({
      prices: [amountIn],
      targetExchange: CALAMARI.router,
      poolAddresses: [CALAMARI.poolManager],
    });

    const exchange = dex.getDexParam(
      WAAPLX.address,
      ETH.address,
      amountIn.toString(),
      amountOut.toString(),
      RECIPIENT,
      prices![0].data,
      SwapSide.BUY,
    );
    const { commands, actions, swap } = decodeSwap(exchange.exchangeData, true);
    expect(exchange.targetExchange).toBe(CALAMARI.router);
    expect(commands).toBe('0x1004');
    expect(actions).toBe('0x080b0e');
    expect(swap[0][4].toLowerCase()).toBe(CALAMARI_MARKET.poolKey.hooks);
    expect(swap[1]).toBe(false);
    expect(swap[2].toString()).toBe(amountOut.toString());
    expect(swap[3].toString()).toBe(amountIn.toString());
    expect(swap[4].toString()).toBe('0');
    expect(swap[5]).toBe('0x');

    const uniswap = new AegisInk(Network.INK, 'AegisUniswapV4', helper);
    expect(() =>
      uniswap.getDexParam(
        WAAPLX.address,
        ETH.address,
        amountIn.toString(),
        amountOut.toString(),
        RECIPIENT,
        prices![0].data,
        SwapSide.BUY,
      ),
    ).toThrow('Invalid pool or direction');
  });

  it('points Executor03 at distinct fields for identical BUY amounts that also match an ABI offset', async () => {
    const poolKey = { ...CALAMARI_MARKET.poolKey, currency1: WETH };
    const pool = { ...CALAMARI_MARKET, poolKey, poolId: hashPoolKey(poolKey) };
    const weth = { address: WETH, decimals: 18 };
    // 64 is also the first ABI offset in execute(bytes,bytes[]).
    const amount = '64';
    const { helper } = mockHelper(
      [pool],
      [
        [1_000_000_000_000_000_000n, 95_000],
        [64n, 95_000],
      ],
    );
    const dex = new AegisInk(Network.INK, 'AegisCalamari', helper);
    const prices = await dex.getPricesVolume(
      ETH,
      weth,
      [64n],
      SwapSide.BUY,
      BLOCK,
    );
    const exchange = dex.getDexParam(
      ETH.address,
      WETH,
      amount,
      amount,
      RECIPIENT,
      prices![0].data,
      SwapSide.BUY,
    );
    const { commands, actions, params, swap } = decodeSwap(
      exchange.exchangeData,
      true,
    );
    expect(commands).toBe('0x1004');
    expect(actions).toBe('0x080b0e');
    expect(swap[2].toString()).toBe(amount);
    expect(swap[3].toString()).toBe(amount);
    expect(
      defaultAbiCoder.decode(['address', 'uint256', 'bool'], params[1])[0],
    ).toBe(NULL_ADDRESS);
    expect(
      defaultAbiCoder
        .decode(['address', 'address', 'uint256'], params[2])[0]
        .toLowerCase(),
    ).toBe(WETH);
    expect(exchange.transferSrcTokenBeforeSwap).toBeUndefined();

    const { insertFromAmountPos, insertToAmountPos } = exchange;
    expect(insertFromAmountPos).toEqual(expect.any(Number));
    expect(insertToAmountPos).toEqual(expect.any(Number));
    expect(insertFromAmountPos).not.toBe(insertToAmountPos);
    expect(insertFromAmountPos).not.toBe(4);
    expect(insertToAmountPos).not.toBe(4);
    const updatedInput = replaceWord(
      exchange.exchangeData,
      insertFromAmountPos!,
      65n,
    );
    const updatedBoth = replaceWord(updatedInput, insertToAmountPos!, 66n);
    const repriced = decodeSwap(updatedBoth, true).swap;
    expect(repriced[2].toString()).toBe('66');
    expect(repriced[3].toString()).toBe('65');

    const priceRoute = {
      network: Network.INK,
      side: SwapSide.BUY,
      srcToken: ETH.address,
      destToken: WETH,
      bestRoute: [
        {
          percent: 100,
          swaps: [
            {
              srcToken: ETH.address,
              destToken: WETH,
              swapExchanges: [
                {
                  exchange: 'AegisCalamari',
                  percent: 100,
                  srcAmount: amount,
                  destAmount: amount,
                },
              ],
            },
          ],
        },
      ],
    } as unknown as OptimalRate;
    const bytecode = new Executor03BytecodeBuilder(helper).buildByteCode(
      priceRoute,
      [{ ...exchange, needWrapNative: false }],
      RECIPIENT,
    );
    // Skip outer ABI offset/length and per-path metadata to the router step.
    const step = bytecode.slice(2 + 2 * (64 + 32));
    expect(step.slice(0, 40)).toBe(CALAMARI.router.slice(2));
    expect(parseInt(step.slice(44, 48), 16)).toBe(insertToAmountPos);
    expect(parseInt(step.slice(48, 52), 16)).toBe(insertFromAmountPos);
  });

  it('suppresses pools when all quotes fail and honors caller pool limits', async () => {
    const { helper, tryAggregate } = mockHelper([AEGIS_MARKET]);
    const dex = new AegisInk(Network.INK, 'AegisUniswapV4', helper);
    await expect(
      dex.getPricesVolume(USDC, USDG, [1n], SwapSide.SELL, BLOCK, [
        `aegiscalamari_${CALAMARI_MARKET.poolId}`,
      ]),
    ).resolves.toBeNull();
    expect(tryAggregate).not.toHaveBeenCalled();
    await expect(
      dex.getPricesVolume(USDC, USDG, [1n], SwapSide.SELL, BLOCK),
    ).resolves.toBeNull();
    expect(tryAggregate).toHaveBeenCalledTimes(1);
  });

  it('quotes only amounts that fit the signed v4 balance delta', async () => {
    const invalid = 1n << 127n;
    const valid = invalid - 1n;
    const { helper, tryAggregate } = mockHelper(
      [AEGIS_MARKET],
      [
        [1_000_000n, 100_000],
        [2n, 120_000],
      ],
    );
    const dex = new AegisInk(Network.INK, 'AegisUniswapV4', helper);
    const prices = await dex.getPricesVolume(
      USDC,
      USDG,
      [0n, valid, invalid],
      SwapSide.SELL,
      BLOCK,
    );

    expect(prices?.[0].prices).toEqual([0n, 2n, 0n]);
    const [, calls] = tryAggregate.mock.calls[0];
    expect(calls).toHaveLength(2);
    const { args } = QUOTER.parseTransaction({ data: calls[1].callData });
    expect(args[0].exactAmount.toString()).toBe(valid.toString());
  });

  it('validates the destination amount offset from a remote encoder', () => {
    const raw = {
      needWrapNative: false,
      exchangeData: '0x1234',
      targetExchange: CALAMARI.router,
      dexFuncHasRecipient: true,
    };
    expect(
      normaliseRemoteDexExchangeParam({ ...raw, insertToAmountPos: 772 }),
    ).toHaveProperty('insertToAmountPos', 772);
    expect(
      normaliseRemoteDexExchangeParam({ ...raw, insertToAmountPos: null }),
    ).not.toHaveProperty('insertToAmountPos');
    for (const insertToAmountPos of [-1, 65536, 1.5, 'invalid']) {
      expect(() =>
        normaliseRemoteDexExchangeParam({ ...raw, insertToAmountPos }),
      ).toThrow();
    }
  });

  it('publishes liquid pool connectors only when token decimals resolve', async () => {
    const poolKey = { ...AEGIS_MARKET.poolKey, currency1: WETH };
    const lowerRanked = {
      ...AEGIS_MARKET,
      poolId: hashPoolKey(poolKey),
      poolKey,
      metrics: { tvlUsd: 10_000 },
    };
    const { helper, tryAggregate } = mockHelper([AEGIS_MARKET, lowerRanked]);
    tryAggregate.mockImplementationOnce(async (_mandatory, [top, next]) => [
      { success: true, returnData: top.decodeFunction('0x') },
      {
        success: true,
        returnData: next.decodeFunction(
          defaultAbiCoder.encode(['uint8'], [18]),
        ),
      },
    ]);
    const dex = new AegisInk(Network.INK, 'AegisUniswapV4', helper);
    await expect(
      dex.getTopPoolsForToken(USDC.address, 1),
    ).resolves.toMatchObject([
      {
        address: lowerRanked.poolId,
        connectorTokens: [{ address: WETH, decimals: 18 }],
        liquidityUSD: lowerRanked.metrics.tvlUsd,
      },
    ]);
    const [, calls] = tryAggregate.mock.calls[0];
    expect(calls.map(call => call.target)).toEqual([USDG.address, WETH]);
    expect(calls.every(call => call.callData === '0x313ce567')).toBe(true);
    await expect(dex.getTopPoolsForToken(USDC.address, 1)).resolves.toEqual([]);
  });
});
