import './offline-env';
import fs from 'fs';
import path from 'path';
import { OptimalRate } from '@paraswap/core';
import { Network, NULL_ADDRESS } from '../../src/constants';
import { Executor02BytecodeBuilder } from '../../src/executor/Executor02BytecodeBuilder';
import { DepositWithdrawReturn } from '../../src/dex/weth/types';
import { DexExchangeBuildParam } from '../../src/types';
import {
  bestRouteLeaves,
  buildSyntheticInputs,
  checkGolden,
  digest,
  encodeCase,
  FallbackMode,
  offlineDexHelper,
} from './encoding-test-utils';
import { SyntheticVariant } from './multi-route-synthetic';

/**
 * Regression matrix for the Executor02 encoding of routes WITHOUT merged
 * swaps (simple / multi / mega swaps, with and without revertable fallbacks).
 *
 * The golden file was written from the Executor02 builder as it was on master
 * right before multi-route support was added (035d41905), so a match means
 * the multi-route rework left the encoding of every pre-existing route shape
 * byte-identical. It stores `keccak256(bytecode):byteLength` per case.
 */

const GOLDEN_PATH = path.join(
  __dirname,
  'executor02-encoding-matrix.golden.json',
);
const FIXTURES_DIR = path.join(
  __dirname,
  '../../src/executor/fixtures/executor02',
);
const FALLBACK_ROUTES_PATH = path.join(
  __dirname,
  '../../src/executor/fallback-routes/routes.json',
);
const MULTI_ROUTE_DIR = path.join(__dirname, 'multi-route');

const VARIANTS: SyntheticVariant[] = ['uniform', 'mixed'];

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'));

// Merged swaps are ignored here on purpose: without the flags these are plain
// megaswaps, which is how master encoded them.
const stripMergedSwaps = (priceRoute: OptimalRate): OptimalRate => {
  const { mergedSwaps, ...rest } = priceRoute as OptimalRate & {
    mergedSwaps?: unknown;
  };

  return {
    ...rest,
    bestRoute: rest.bestRoute.map(route => ({
      ...route,
      swaps: route.swaps.map(swap => {
        const { isMergedSwap, ...restSwap } = swap as typeof swap & {
          isMergedSwap?: boolean;
        };
        return restSwap;
      }),
    })),
  };
};

describe('Executor02 encoding matrix (routes without merged swaps)', () => {
  jest.setTimeout(120 * 1000);

  it('matches the pre-multi-route encoding byte for byte', () => {
    const actual: Record<string, string> = {};

    // A. Real exchange params from the executor02 fixtures, plain and with a
    // fallback attached to each exchange in turn.
    const mainnetBuilder = new Executor02BytecodeBuilder(
      offlineDexHelper(Network.MAINNET),
    );

    const fixtureNames = fs
      .readdirSync(path.join(FIXTURES_DIR, 'routes'))
      .filter(file => file.endsWith('.json'))
      .sort();

    for (const file of fixtureNames) {
      const name = file.replace('.json', '');
      const priceRoute: OptimalRate = readJson(
        path.join(FIXTURES_DIR, 'routes', file),
      );
      const params: DexExchangeBuildParam[] = readJson(
        path.join(FIXTURES_DIR, 'exchange-params', file),
      );
      const wethPath = path.join(FIXTURES_DIR, 'maybe-weth-calldata', file);
      const weth: DepositWithdrawReturn | undefined = fs.existsSync(wethPath)
        ? readJson(wethPath)
        : undefined;

      actual[`fixture/${name}/plain`] = encodeCase(
        mainnetBuilder,
        `fixture/${name}/plain`,
        priceRoute,
        params,
        NULL_ADDRESS,
        weth,
      );

      const fallbackShapes: Record<
        string,
        (param: DexExchangeBuildParam) => DexExchangeBuildParam
      > = {
        'other-target': param => ({
          ...param,
          targetExchange: '0x1111111111111111111111111111111111111111',
        }),
        'flipped-wrap': param => ({
          ...param,
          targetExchange: '0x2222222222222222222222222222222222222222',
          needWrapNative: !param.needWrapNative,
        }),
        'flipped-recipient': param => ({
          ...param,
          targetExchange: '0x3333333333333333333333333333333333333333',
          dexFuncHasRecipient: !param.dexFuncHasRecipient,
        }),
      };

      params.forEach((_, index) => {
        for (const [shape, makeFallback] of Object.entries(fallbackShapes)) {
          const withFallback = params.map(param => ({ ...param }));
          withFallback[index].fallbackParam = makeFallback(params[index]);

          const caseName = `fixture/${name}/fallback-${index}-${shape}`;
          actual[caseName] = encodeCase(
            mainnetBuilder,
            caseName,
            priceRoute,
            withFallback,
            NULL_ADDRESS,
            weth,
          );
        }
      });
    }

    // B + C. Synthetic params over the fallback test routes and over the
    // multi-route fixtures with their merged-swap flags stripped.
    const syntheticCases: {
      name: string;
      priceRoute: OptimalRate;
      fallbackModes: FallbackMode[];
    }[] = [
      ...readJson(FALLBACK_ROUTES_PATH).routes.map(
        (route: { name: string; priceRoute: OptimalRate }) => ({
          name: `fallback-routes/${route.name}`,
          priceRoute: route.priceRoute,
          fallbackModes: ['none', 'priced'],
        }),
      ),
      ...fs
        .readdirSync(MULTI_ROUTE_DIR)
        .filter(file => file.endsWith('.json'))
        .sort()
        .map(file => ({
          name: `megaswap/${file.replace('.json', '')}`,
          priceRoute: stripMergedSwaps(
            readJson(path.join(MULTI_ROUTE_DIR, file)).priceRoute,
          ),
          fallbackModes: ['none', 'all'] as FallbackMode[],
        })),
    ];

    for (const { name, priceRoute, fallbackModes } of syntheticCases) {
      const dexHelper = offlineDexHelper(priceRoute.network);
      const builder = new Executor02BytecodeBuilder(dexHelper);
      const weth = dexHelper.config.data.wrappedNativeTokenAddress;

      for (const variant of VARIANTS) {
        for (const fallbackMode of fallbackModes) {
          const { exchangeParams, maybeWethCallData } = buildSyntheticInputs(
            bestRouteLeaves(priceRoute),
            variant,
            fallbackMode,
            weth,
          );

          const caseName = `${name}/${variant}/fallback-${fallbackMode}`;
          actual[caseName] = encodeCase(
            builder,
            caseName,
            priceRoute,
            exchangeParams,
            NULL_ADDRESS,
            maybeWethCallData,
          );
        }
      }
    }

    checkGolden(GOLDEN_PATH, actual, digest);
  });
});
