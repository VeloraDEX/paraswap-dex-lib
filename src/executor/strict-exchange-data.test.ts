import dotenv from 'dotenv';
dotenv.config();
// no request is sent, the network configuration only has to exist
process.env.HTTP_PROVIDER_1 ||= 'http://127.0.0.1:1';

import { OptimalRate, ParaSwapVersion } from '@paraswap/core';
import {
  ContractMethod,
  ETHER_ADDRESS,
  Network,
  NULL_ADDRESS,
  SwapSide,
} from '../constants';
import { DummyDexHelper } from '../dex-helper';
import {
  encodeTakeRoute,
  ROUTE_AMOUNT_OFFSET,
  ROUTE_LENGTH,
} from '../dex/ekubo-limit-orders/route';
import { DexExchangeBuildParam } from '../types';
import { Executor01BytecodeBuilder } from './Executor01BytecodeBuilder';
import { Executor02BytecodeBuilder } from './Executor02BytecodeBuilder';
import { Executor03BytecodeBuilder } from './Executor03BytecodeBuilder';

// its timer would keep the test process alive
jest.mock('../lib/promise-scheduler');

const ROUTER = '0xafd6ebc00c04c5162e86ab0a7ef3ca3e7cb08aa6';
const ETH = ETHER_ADDRESS.toLowerCase();
const ZERO = NULL_ADDRESS;
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const RECIPIENT = '0x6a000f20005980200259b80c5102003040001068';

type Leg = { src: string; dest: string; amount: bigint; percent?: number };

const hex = (value: number, bytes: number) =>
  value.toString(16).padStart(bytes * 2, '0');

// A route of the Ekubo router: packed calldata without a selector, of which
// the router rejects any byte after the last one it reads.
function route({ src, dest, amount }: Leg): string {
  const native = (token: string) => (token === ETH ? ZERO : token);
  const srcIsToken1 = BigInt(native(src)) > BigInt(native(dest));

  return encodeTakeRoute({
    token0: native(srcIsToken1 ? dest : src),
    token1: native(srcIsToken1 ? src : dest),
    isToken1: srcIsToken1,
    amount,
    startLevel: srcIsToken1 ? 0 : 255,
    limitLevel: srcIsToken1 ? 255 : 0,
    recipient: RECIPIENT,
  });
}

const param = (
  leg: Leg,
  strictExchangeData: boolean,
): DexExchangeBuildParam => ({
  needWrapNative: false,
  exchangeData: route(leg),
  targetExchange: ROUTER,
  dexFuncHasRecipient: true,
  returnAmountPos: undefined,
  sendEthButSupportsInsertFromAmount: true,
  amountsPacked128: true,
  insertFromAmountPos: ROUTE_AMOUNT_OFFSET - 16,
  strictExchangeData,
  approveData: leg.src === ETH ? undefined : { target: ROUTER, token: leg.src },
});

// one route of consecutive swaps, each split over one or more exchanges
function priceRoute(swaps: Leg[][], side = SwapSide.SELL): OptimalRate {
  const first = swaps[0][0];
  const last = swaps[swaps.length - 1][0];

  return {
    blockNumber: 0,
    network: Network.MAINNET,
    srcToken: first.src,
    srcDecimals: 6,
    srcAmount: swaps[0].reduce((sum, leg) => sum + leg.amount, 0n).toString(),
    destToken: last.dest,
    destDecimals: 6,
    destAmount: '1',
    bestRoute: [
      {
        percent: 100,
        swaps: swaps.map(legs => ({
          srcToken: legs[0].src,
          srcDecimals: 6,
          destToken: legs[0].dest,
          destDecimals: 6,
          swapExchanges: legs.map(leg => ({
            exchange: 'EkuboLimitOrders',
            srcAmount: leg.amount.toString(),
            destAmount: '1',
            percent: leg.percent ?? 100,
            data: {},
            poolAddresses: [],
          })),
        })),
      },
    ],
    gasCostUSD: '0',
    gasCost: '0',
    others: [],
    side,
    contractAddress: RECIPIENT,
    tokenTransferProxy: '',
    version: ParaSwapVersion.V6,
    hmac: '0',
    srcUSD: '0',
    destUSD: '0',
    contractMethod:
      side === SwapSide.SELL
        ? ContractMethod.swapExactAmountIn
        : ContractMethod.swapExactAmountOut,
    partnerFee: 0,
  } as unknown as OptimalRate;
}

// The calls of the router in the bytecode: the target, the size of what
// follows it less four, the positions and the flag, 28 bytes of padding and
// the calldata.
function routerCalls(bytecode: string) {
  const calls = [];
  const head = new RegExp(
    `${ROUTER.slice(
      2,
    )}([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})ff00([0-9a-f]{4})`,
    'g',
  );
  for (const match of bytecode.matchAll(head)) {
    const size = parseInt(match[1], 16) - 28;
    const start = match.index! + match[0].length + 2 * 28;
    calls.push({
      size,
      fromAmountPos: parseInt(match[2], 16),
      destTokenPos: parseInt(match[3], 16),
      flag: parseInt(match[4], 16),
      callData: `0x${bytecode.slice(start, start + 2 * size)}`,
    });
  }
  return calls;
}

describe('strict exchangeData', () => {
  const dexHelper = new DummyDexHelper(Network.MAINNET, 'http://127.0.0.1:1');
  const executor01 = new Executor01BytecodeBuilder(dexHelper);
  const executor02 = new Executor02BytecodeBuilder(dexHelper);
  const executor03 = new Executor03BytecodeBuilder(dexHelper);

  const build = (
    builder: Executor01BytecodeBuilder | Executor02BytecodeBuilder,
    swaps: Leg[][],
    strict: boolean,
  ) =>
    routerCalls(
      builder.buildByteCode(
        priceRoute(swaps),
        swaps.flat().map(leg => param(leg, strict)),
        NULL_ADDRESS,
      ),
    );

  describe('Executor01', () => {
    const swaps: Leg[][] = [
      [{ src: USDT, dest: USDC, amount: 1_000_000n }],
      [{ src: USDC, dest: ETH, amount: 1_000_500n }],
    ];

    it('sends the routes of consecutive swaps as they were built', () => {
      const calls = build(executor01, swaps, true);

      expect(calls.map(call => call.callData)).toEqual(swaps.flat().map(route));
      expect(calls.map(call => call.size)).toEqual([
        ROUTE_LENGTH,
        ROUTE_LENGTH,
      ]);
      // The amount is written to the low half of the word at 62. The balance
      // read after the first swap is of the token whose word starts at 10,
      // the calculated token of the route.
      expect(calls[0]).toMatchObject({
        fromAmountPos: 62,
        destTokenPos: 10,
        // is128, insert the amount, check the balance of the dest token
        flag: 0x800b,
      });
      expect(calls[1]).toMatchObject({
        fromAmountPos: 62,
        destTokenPos: 0,
        // is128, insert the amount
        flag: 0x8003,
      });
    });

    it('still appends a token it locates to other exchangeData', () => {
      const calls = build(executor01, swaps, false);

      // USDC is in the route already
      expect(calls[0].size).toEqual(ROUTE_LENGTH);
      expect(calls[0].destTokenPos).toEqual(10);
    });

    it('uses a full token word even if an earlier match has no room for it', () => {
      const params = swaps.flat().map(leg => param(leg, true));
      params[0].exchangeData = USDC + params[0].exchangeData.slice(2);
      const encoded = executor01.buildByteCode(
        priceRoute(swaps),
        params,
        NULL_ADDRESS,
      );
      expect(routerCalls(encoded)[0].destTokenPos).toBe(30);
    });

    it('fails to build when a token to locate is not in the data', () => {
      const params = swaps.flat().map(leg => param(leg, true));
      // a route of another pair, without USDC
      params[0].exchangeData = route({ src: USDT, dest: ETH, amount: 1n });

      expect(() =>
        executor01.buildByteCode(priceRoute(swaps), params, NULL_ADDRESS),
      ).toThrow(`Token ${USDC} cannot be located in strict exchangeData`);
    });
  });

  describe('Executor02', () => {
    const split = (src: string, dest: string): Leg[][] => [
      [
        { src, dest, amount: 600_000n, percent: 60 },
        { src, dest, amount: 400_000n, percent: 40 },
      ],
    ];

    it.each([
      ['a token for a token', USDT, USDC],
      ['a token for the native token', USDC, ETH],
      ['the native token for a token', ETH, USDC],
    ])(
      'sends the routes of a split of %s as they were built',
      (_, src, dest) => {
        const swaps = split(src, dest);
        const calls = build(executor02, swaps, true);

        expect(calls.map(call => call.callData)).toEqual(
          swaps.flat().map(route),
        );
        for (const call of calls) {
          expect(call.size).toEqual(ROUTE_LENGTH);
          expect(call.fromAmountPos).toEqual(62);
          expect(call.flag & 0x8000).toEqual(0x8000);
        }
      },
    );

    // It appends the source token always and the dest token of a split that
    // is not the only swap of its route.
    it.each([
      ['sold in a split', split(ETH, USDC)],
      [
        'bought in a split after another swap',
        [[{ src: USDT, dest: USDC, amount: 1_000_000n }], ...split(USDC, ETH)],
      ],
    ])(
      'appends the marker of the native token %s to other exchangeData only',
      (_, swaps) => {
        const marker = ETH.slice(2);
        const bytecode = (strict: boolean) =>
          executor02.buildByteCode(
            priceRoute(swaps),
            swaps.flat().map(leg => param(leg, strict)),
            NULL_ADDRESS,
          );

        const appended = routerCalls(bytecode(false)).slice(-2);
        for (const call of appended) {
          expect(call.size).toEqual(ROUTE_LENGTH + 32);
          expect(call.callData.endsWith(marker)).toBe(true);
        }

        // the router reverts with InvalidRoute() on bytes after the route
        const strict = routerCalls(bytecode(true));
        expect(strict.map(call => call.callData)).toEqual(
          swaps.flat().map(route),
        );
        expect(bytecode(true)).not.toContain(`00${marker}`);
      },
    );
  });

  describe('Executor03', () => {
    it('does not build an exact output, for which it appends both tokens', () => {
      const swaps: Leg[][] = [[{ src: USDT, dest: USDC, amount: 1_000_000n }]];

      expect(() =>
        executor03.buildByteCode(
          priceRoute(swaps, SwapSide.BUY),
          swaps.flat().map(leg => param(leg, true)),
          NULL_ADDRESS,
        ),
      ).toThrow(
        'EkuboLimitOrders: strict exchangeData is not supported for exact output',
      );
    });
  });
});
