import './offline-env';
import fs from 'fs';
import path from 'path';
import { ethers } from 'ethers';
import { OptimalRate, OptimalSwapExchange, SwapSide } from '@paraswap/core';
import { NULL_ADDRESS } from '../../src/constants';
import { DexAdapterService } from '../../src/dex';
import { Executor02BytecodeBuilder } from '../../src/executor/Executor02BytecodeBuilder';
import {
  buildEncodingRoutes,
  getEncodingLeaves,
  MultiRouteOptimalRate,
} from '../../src/executor/multi-route';
import { Executors, Flag } from '../../src/executor/types';
import { GenericSwapTransactionBuilder } from '../../src/generic-swap-transaction-builder';
import { DexExchangeBuildParam, DexExchangeParam } from '../../src/types';
import { offlineDexHelper } from './encoding-test-utils';

/**
 * The transaction builder and the bytecode builder have to agree on the order
 * of the exchange params. With merged swaps that order is no longer the
 * `bestRoute` order, so this drives the whole `build()` with stub dexes and
 * checks what each dex was asked to encode and what came out.
 */

const USER = '0x00000000000000000000000000000000000000bb';
const UUID = '6f6f1b6c-3f6d-4c59-9f0e-2f3d7b2d9c11';
const FALLBACK_DEX = 'FallbackDex';

const loadPriceRoute = (name: string): MultiRouteOptimalRate =>
  JSON.parse(
    fs.readFileSync(
      path.join(__dirname, 'multi-route', `${name}.json`),
      'utf-8',
    ),
  ).priceRoute;

type GetDexParamCall = {
  exchange: string;
  srcToken: string;
  destToken: string;
  srcAmount: string;
  recipient: string;
  data: unknown;
};

const targetOf = (exchange: string) =>
  '0x' + ethers.utils.id(exchange).slice(26, 66);

const stubParam = (call: GetDexParamCall): DexExchangeParam => ({
  needWrapNative: true,
  dexFuncHasRecipient: true,
  targetExchange: targetOf(call.exchange),
  exchangeData:
    '0x12345678' +
    ethers.utils.defaultAbiCoder
      .encode(
        ['address', 'address', 'uint256', 'address'],
        [call.srcToken, call.destToken, call.srcAmount, call.recipient],
      )
      .replace('0x', ''),
});

class ExposedTransactionBuilder extends GenericSwapTransactionBuilder {
  public needsWethCallData(
    priceRoute: OptimalRate,
    exchangeParams: DexExchangeBuildParam[],
  ): boolean {
    // equal wrap and unwrap amounts: WETH calldata is only needed when some
    // route mixes wrapping and non-wrapping exchanges on its native hops
    return !!this.getDepositWithdrawWethCallData(
      5n,
      5n,
      SwapSide.SELL,
      priceRoute,
      exchangeParams,
    );
  }
}

const setup = (network: number) => {
  const dexHelper = offlineDexHelper(network);
  const calls: GetDexParamCall[] = [];

  const dexAdapterService = {
    dexHelper,
    network,
    isDirectFunctionNameV6: () => false,
    getTxBuilderDexByKey: (exchange: string) => ({
      needWrapNative: true,
      getDepositWithdrawParam: () => ({
        deposit: { callee: NULL_ADDRESS, calldata: '0x', value: '5' },
      }),
      getDexParam: async (
        srcToken: string,
        destToken: string,
        srcAmount: string,
        _destAmount: string,
        recipient: string,
        data: unknown,
        _side: SwapSide,
      ) => {
        const call = {
          exchange,
          srcToken,
          destToken,
          srcAmount,
          recipient,
          data,
        };
        calls.push(call);
        return stubParam(call);
      },
    }),
  } as unknown as DexAdapterService;

  const txBuilder = new ExposedTransactionBuilder(
    dexAdapterService,
    undefined,
    undefined,
    undefined,
    true, // skipApprovalCheck: no RPC, every exchange gets an approval
  );

  const build = async (priceRoute: OptimalRate) => {
    const params = (await txBuilder.build({
      priceRoute,
      minMaxAmount: '1',
      userAddress: USER,
      partnerAddress: NULL_ADDRESS,
      partnerFeePercent: '0',
      deadline: '0',
      uuid: UUID,
      onlyParams: true,
    })) as (string | string[])[];

    return params[params.length - 1] as string;
  };

  return {
    calls,
    build,
    txBuilder,
    bytecodeBuilder: new Executor02BytecodeBuilder(dexHelper),
    executor: dexHelper.config.data.executorsAddresses![Executors.TWO],
    augustus: dexHelper.config.data.augustusV6Address!,
  };
};

describe('GenericSwapTransactionBuilder with merged swaps', () => {
  it('builds one param per encoded exchange, in the order the encoder reads them', async () => {
    const priceRoute = loadPriceRoute('multi-route-first-and-2-single');
    const { calls, build, bytecodeBuilder, executor } = setup(
      priceRoute.network,
    );

    const bytecode = await build(priceRoute);

    const leaves = getEncodingLeaves(buildEncodingRoutes(priceRoute));
    const bestRouteExchanges = priceRoute.bestRoute.flatMap(route =>
      route.swaps.flatMap(swap => swap.swapExchanges),
    );

    // the merged swap sits in 4 routes but is encoded, and quoted, once
    expect(bestRouteExchanges).toHaveLength(20);
    expect(leaves).toHaveLength(17);
    expect(calls).toHaveLength(17);

    const [mergedSwap] = priceRoute.mergedSwaps!;
    const mergedCalls = calls.filter(
      call =>
        call.srcToken.toLowerCase() === mergedSwap.srcToken.toLowerCase() &&
        call.destToken.toLowerCase() === mergedSwap.destToken.toLowerCase(),
    );

    expect(mergedCalls).toHaveLength(1);
    // with the amount of all four routes, not of one of them
    expect(mergedCalls[0].srcAmount).toBe(
      mergedSwap.swapExchanges[0].srcAmount,
    );
    expect(BigInt(mergedCalls[0].srcAmount)).toBeGreaterThan(
      BigInt(priceRoute.bestRoute[1].swaps[0].swapExchanges[0].srcAmount),
    );
    // its output stays on the executor for the fork to pick up
    expect(mergedCalls[0].recipient).toBe(executor);

    // Rebuild the params the way the encoder indexes them and encode them
    // directly: any disagreement on the order shows up as different bytes.
    const callOf = (exchange: string, data: unknown) =>
      calls.find(call => call.exchange === exchange && call.data === data)!;

    const expectedParams: DexExchangeBuildParam[] = leaves.map(
      ({ swap, swapExchange }) => {
        const param = stubParam(
          callOf(swapExchange.exchange, swapExchange.data),
        );

        return {
          ...param,
          needWrapNative: true,
          approveData: {
            token: swap.swap.srcToken,
            target: param.targetExchange,
          },
        };
      },
    );

    expect(bytecode).toBe(
      bytecodeBuilder.buildByteCode(priceRoute, expectedParams, USER),
    );
  });

  it('encodes a fallback attached to a merged swap', async () => {
    const priceRoute = loadPriceRoute('multi-route-first-and-2-single');
    const [mergedSwap] = priceRoute.mergedSwaps!;
    const primary: OptimalSwapExchange<any> = mergedSwap.swapExchanges[0];
    primary.fallback = { ...primary, exchange: FALLBACK_DEX };

    const { calls, build, executor } = setup(priceRoute.network);
    const bytecode = (await build(priceRoute)).replace('0x', '');

    // the fallback is quoted once, for the merged amount, with the same
    // recipient as the swap it stands in for
    const fallbackCalls = calls.filter(call => call.exchange === FALLBACK_DEX);
    expect(fallbackCalls).toHaveLength(1);
    expect(fallbackCalls[0].srcAmount).toBe(primary.srcAmount);
    expect(fallbackCalls[0].recipient).toBe(executor);

    // a revertable group (specialDex 0xff) that measures its output, because
    // the fork that follows runs on it
    const groups = [
      ...bytecode.matchAll(/0{40}[0-9a-f]{8}0000[0-9a-f]{4}00ff([0-9a-f]{4})/g),
    ];
    expect(groups).toHaveLength(1);
    expect(parseInt(groups[0][1], 16)).toBe(
      Flag.INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP,
    );
    expect(bytecode).toContain(targetOf(FALLBACK_DEX).replace('0x', ''));
  });

  it('delivers the output of a merged tail and of its fallback to Augustus', async () => {
    const priceRoute = loadPriceRoute('multi-route-last-and-1-single');
    const [mergedSwap] = priceRoute.mergedSwaps!;
    const primary: OptimalSwapExchange<any> = mergedSwap.swapExchanges[0];
    primary.fallback = { ...primary, exchange: FALLBACK_DEX };

    const { calls, build, augustus } = setup(priceRoute.network);
    await build(priceRoute);

    const tailCalls = calls.filter(
      call =>
        call.srcToken.toLowerCase() === mergedSwap.srcToken.toLowerCase() &&
        call.destToken.toLowerCase() === mergedSwap.destToken.toLowerCase(),
    );

    expect(tailCalls.map(call => call.exchange).sort()).toEqual(
      [FALLBACK_DEX, primary.exchange].sort(),
    );
    expect(tailCalls.map(call => call.recipient)).toEqual([augustus, augustus]);
  });

  it('reads the wrap-ness of a route from the params of its own exchanges', () => {
    // 11 exchanges in bestRoute, 8 params once the ETH->USDT swap shared by
    // two routes is merged: walking bestRoute with a running index would run
    // past the end of the params.
    const priceRoute = loadPriceRoute('eth-multi-route-first-and-2-single');
    const { txBuilder } = setup(priceRoute.network);
    const leaves = getEncodingLeaves(buildEncodingRoutes(priceRoute));

    expect(
      priceRoute.bestRoute.flatMap(route =>
        route.swaps.flatMap(swap => swap.swapExchanges),
      ),
    ).toHaveLength(11);
    expect(leaves).toHaveLength(8);

    const params = (wrapNative: (index: number) => boolean) =>
      leaves.map(
        (_, index): DexExchangeBuildParam => ({
          needWrapNative: wrapNative(index),
          dexFuncHasRecipient: true,
          exchangeData: '0x',
          targetExchange: NULL_ADDRESS,
        }),
      );

    // every exchange wraps: no route mixes
    expect(
      txBuilder.needsWethCallData(
        priceRoute,
        params(() => true),
      ),
    ).toBe(false);

    // [2,3,4] are the exchanges of the merged ETH->USDT swap; one of them
    // taking raw ETH makes the multi-route a mixed one
    expect(leaves[4].swap.swap.srcToken.toLowerCase()).toBe(
      priceRoute.srcToken.toLowerCase(),
    );
    expect(
      txBuilder.needsWethCallData(
        priceRoute,
        params(index => index !== 4),
      ),
    ).toBe(true);

    // [5] trades USDT->DAI: its wrap-ness is irrelevant
    expect(
      txBuilder.needsWethCallData(
        priceRoute,
        params(index => index !== 5),
      ),
    ).toBe(false);
  });
});
