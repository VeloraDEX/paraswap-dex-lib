import './offline-env';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { ethers } from 'ethers';
import { OptimalRate, OptimalSwap, OptimalSwapExchange } from '@paraswap/core';
import { DummyDexHelper } from '../../src/dex-helper';
import { Executor02BytecodeBuilder } from '../../src/executor/Executor02BytecodeBuilder';
import {
  MultiRouteOptimalRate,
  MultiRouteOptimalSwap,
} from '../../src/executor/multi-route';
import { DepositWithdrawReturn } from '../../src/dex/weth/types';
import { DexExchangeBuildParam } from '../../src/types';
import {
  SyntheticVariant,
  syntheticDexParam,
  syntheticWethCallData,
} from './multi-route-synthetic';

export type EncodingLeaf = {
  swap: OptimalSwap;
  se: OptimalSwapExchange<any>;
};

// 'priced': use the fallback attached to the swapExchange at pricing, if any.
// 'all': attach a synthetic fallback to every swapExchange.
export type FallbackMode = 'none' | 'priced' | 'all';

export function offlineDexHelper(network: number): DummyDexHelper {
  return new DummyDexHelper(network);
}

export function bestRouteLeaves(priceRoute: OptimalRate): EncodingLeaf[] {
  return priceRoute.bestRoute.flatMap(route =>
    route.swaps.flatMap(swap => swap.swapExchanges.map(se => ({ swap, se }))),
  );
}

// `leaves` must be in the order the encoder expects its flat `exchangeParams`.
export function buildSyntheticInputs(
  leaves: EncodingLeaf[],
  variant: SyntheticVariant,
  fallbackMode: FallbackMode,
  wethAddress: string,
): {
  exchangeParams: DexExchangeBuildParam[];
  maybeWethCallData?: DepositWithdrawReturn;
} {
  const wethEntries: (EncodingLeaf & { param: DexExchangeBuildParam })[] = [];

  const exchangeParams = leaves.map(({ swap, se }) => {
    const param = syntheticDexParam(swap, se, variant, wethAddress);
    wethEntries.push({ swap, se, param });

    const fallbackSe: OptimalSwapExchange<any> | undefined =
      fallbackMode === 'priced'
        ? se.fallback
        : fallbackMode === 'all'
        ? { ...se, exchange: `${se.exchange}#fallback` }
        : undefined;

    if (fallbackSe) {
      const fallbackParam = syntheticDexParam(
        swap,
        fallbackSe,
        variant,
        wethAddress,
      );
      wethEntries.push({ swap, se: fallbackSe, param: fallbackParam });
      param.fallbackParam = fallbackParam;
    }

    return param;
  });

  return {
    exchangeParams,
    maybeWethCallData: syntheticWethCallData(wethEntries, wethAddress),
  };
}

export type Encoder = {
  builder: Executor02BytecodeBuilder;
  dexHelper: DummyDexHelper;
};

export function createEncoder(network: number): Encoder {
  const dexHelper = offlineDexHelper(network);
  return { builder: new Executor02BytecodeBuilder(dexHelper), dexHelper };
}

/**
 * A self-contained encoder test vector, for the Go port of the encoder
 * (VeloraDEX/velora-dex-lib). With DUMP_VECTORS=<dir> every case a suite
 * encodes is also written to `<dir>/<golden name>.vectors.json`.
 *
 * A vector is not the test case verbatim. The Go builders only ever see
 * lowercase hex and a route stripped to what the executor reads, so the case
 * is normalized to that shape first and the bytecode is what the TypeScript
 * builder produces for exactly that normalized input.
 */
type EncodingVector = {
  name: string;
  context: {
    network: number;
    augustusV6Address: string;
    wrappedNativeTokenAddress: string;
  };
  priceRoute: ExecutorRouteVector;
  exchangeParams: DexExchangeBuildParam[];
  maybeWethCallData?: DepositWithdrawReturn;
  bytecode: string;
};

type SwapVector = {
  srcToken: string;
  destToken: string;
  srcAmount: string;
  destAmount: string;
  isMergedSwap?: boolean;
  swapExchanges: {
    exchange: string;
    percent: number;
    srcAmount: string;
    destAmount: string;
  }[];
};

type ExecutorRouteVector = {
  srcToken: string;
  destToken: string;
  destAmount: string;
  bestRoute: { percent: number; swaps: SwapVector[] }[];
  mergedSwaps?: SwapVector[];
};

const vectors: EncodingVector[] = [];

const sumAmounts = (amounts: string[]): string =>
  amounts.reduce((sum, amount) => sum + BigInt(amount), 0n).toString();

const toSwapVector = (swap: OptimalSwap): SwapVector => ({
  srcToken: swap.srcToken,
  destToken: swap.destToken,
  srcAmount: sumAmounts(swap.swapExchanges.map(se => se.srcAmount)),
  destAmount: sumAmounts(swap.swapExchanges.map(se => se.destAmount)),
  ...((swap as MultiRouteOptimalSwap).isMergedSwap
    ? { isMergedSwap: true }
    : {}),
  swapExchanges: swap.swapExchanges.map(se => ({
    exchange: se.exchange,
    percent: se.percent,
    srcAmount: se.srcAmount,
    destAmount: se.destAmount,
  })),
});

const toExecutorRouteVector = (
  priceRoute: OptimalRate,
): ExecutorRouteVector => {
  const { mergedSwaps } = priceRoute as MultiRouteOptimalRate;

  return {
    srcToken: priceRoute.srcToken,
    destToken: priceRoute.destToken,
    destAmount: priceRoute.destAmount,
    bestRoute: priceRoute.bestRoute.map(route => ({
      percent: route.percent,
      swaps: route.swaps.map(toSwapVector),
    })),
    ...(mergedSwaps?.length
      ? { mergedSwaps: mergedSwaps.map(toSwapVector) }
      : {}),
  };
};

const HEX_RE = /^0x[0-9a-fA-F]*$/;

function lowercaseHex<T>(value: T): T {
  if (typeof value === 'string') {
    return (HEX_RE.test(value) ? value.toLowerCase() : value) as T;
  }
  if (Array.isArray(value)) {
    return value.map(lowercaseHex) as T;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, lowercaseHex(inner)]),
    ) as T;
  }
  return value;
}

function recordVector(
  { builder, dexHelper }: Encoder,
  name: string,
  priceRoute: OptimalRate,
  exchangeParams: DexExchangeBuildParam[],
  sender: string,
  maybeWethCallData?: DepositWithdrawReturn,
): void {
  const normalized = lowercaseHex({
    priceRoute: toExecutorRouteVector(priceRoute),
    exchangeParams,
    maybeWethCallData,
  });

  let bytecode: string;
  try {
    bytecode = builder.buildByteCode(
      normalized.priceRoute as unknown as OptimalRate,
      normalized.exchangeParams,
      sender,
      normalized.maybeWethCallData,
    );
  } catch (e) {
    // a shape the encoder rejects has no bytecode to compare
    return;
  }

  vectors.push({
    name,
    context: lowercaseHex({
      network: dexHelper.config.data.network,
      augustusV6Address: dexHelper.config.data.augustusV6Address!,
      wrappedNativeTokenAddress:
        dexHelper.config.data.wrappedNativeTokenAddress,
    }),
    ...normalized,
    bytecode,
  });
}

// Encodes one case; an encoder error becomes the value, so that a route shape
// the encoder rejects is pinned by the golden file like any other.
export function encodeCase(
  encoder: Encoder,
  name: string,
  priceRoute: OptimalRate,
  exchangeParams: DexExchangeBuildParam[],
  sender: string,
  maybeWethCallData?: DepositWithdrawReturn,
): string {
  if (process.env.DUMP_VECTORS) {
    recordVector(
      encoder,
      name,
      priceRoute,
      exchangeParams,
      sender,
      maybeWethCallData,
    );
  }

  try {
    return encoder.builder.buildByteCode(
      priceRoute,
      exchangeParams,
      sender,
      maybeWethCallData,
    );
  } catch (e) {
    return `ERROR: ${(e as Error).message}`;
  }
}

export const digest = (bytecode: string): string =>
  bytecode.startsWith('ERROR')
    ? bytecode
    : ethers.utils.keccak256(bytecode) + `:${(bytecode.length - 2) / 2}`;

/**
 * Golden-file check. Run with UPDATE_GOLDEN=1 to (re)write the file.
 */
export function checkGolden(
  goldenPath: string,
  actual: Record<string, string>,
  transform: (value: string) => string = v => v,
): void {
  const transformed = Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [name, transform(value)]),
  );

  if (process.env.DUMP_VECTORS) {
    const file = path
      .basename(goldenPath)
      .replace('.golden.json', '.vectors.json');
    fs.mkdirSync(process.env.DUMP_VECTORS, { recursive: true });
    fs.writeFileSync(
      path.join(process.env.DUMP_VECTORS, file),
      JSON.stringify({
        tsCommit: execSync('git rev-parse HEAD').toString().trim(),
        vectors: vectors.splice(0).filter(vector => vector.name in actual),
      }) + '\n',
    );
  }

  if (process.env.UPDATE_GOLDEN) {
    fs.writeFileSync(goldenPath, JSON.stringify(transformed, null, 2) + '\n');
    return;
  }

  const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf-8'));
  const mismatched = Object.keys({ ...golden, ...transformed }).filter(
    name => golden[name] !== transformed[name],
  );

  expect(mismatched).toEqual([]);
}
