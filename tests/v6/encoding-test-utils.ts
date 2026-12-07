import './offline-env';
import fs from 'fs';
import path from 'path';
import { ethers } from 'ethers';
import { OptimalRate, OptimalSwap, OptimalSwapExchange } from '@paraswap/core';
import { DummyDexHelper } from '../../src/dex-helper';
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

// One encoder input/output pair. With DUMP_VECTORS=<dir> every vector a suite
// encodes is written to `<dir>/<golden name>.vectors.json`: self-contained
// test vectors for porting the encoder to another language.
type EncodingVector = {
  name: string;
  priceRoute: OptimalRate;
  exchangeParams: DexExchangeBuildParam[];
  maybeWethCallData?: DepositWithdrawReturn;
  sender: string;
  bytecode: string;
};

const vectors: EncodingVector[] = [];

type BytecodeBuilder = {
  buildByteCode(
    priceRoute: OptimalRate,
    exchangeParams: DexExchangeBuildParam[],
    sender: string,
    maybeWethCallData?: DepositWithdrawReturn,
  ): string;
};

// Encodes one case; an encoder error becomes the value, so that a route shape
// the encoder rejects is pinned by the golden file like any other.
export function encodeCase(
  builder: BytecodeBuilder,
  name: string,
  priceRoute: OptimalRate,
  exchangeParams: DexExchangeBuildParam[],
  sender: string,
  maybeWethCallData?: DepositWithdrawReturn,
): string {
  let bytecode: string;
  try {
    bytecode = builder.buildByteCode(
      priceRoute,
      exchangeParams,
      sender,
      maybeWethCallData,
    );
  } catch (e) {
    bytecode = `ERROR: ${(e as Error).message}`;
  }

  if (process.env.DUMP_VECTORS) {
    vectors.push({
      name,
      priceRoute,
      exchangeParams,
      maybeWethCallData,
      sender,
      bytecode,
    });
  }

  return bytecode;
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
      JSON.stringify(
        vectors.splice(0).filter(vector => vector.name in actual),
        null,
        2,
      ) + '\n',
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
