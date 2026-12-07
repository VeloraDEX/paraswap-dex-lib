import './offline-env';
import fs from 'fs';
import path from 'path';
import { OptimalRate } from '@paraswap/core';
import { NULL_ADDRESS } from '../../src/constants';
import { Executor02BytecodeBuilder } from '../../src/executor/Executor02BytecodeBuilder';
import {
  buildEncodingRoutes,
  getEncodingLeaves,
} from '../../src/executor/multi-route';
import { Flag } from '../../src/executor/types';
import { DexExchangeBuildParam } from '../../src/types';
import {
  buildSyntheticInputs,
  checkGolden,
  digest,
  encodeCase,
  FallbackMode,
  offlineDexHelper,
} from './encoding-test-utils';
import { SyntheticVariant } from './multi-route-synthetic';

const MULTI_ROUTE_DIR = path.join(__dirname, 'multi-route');
const VARIANTS: SyntheticVariant[] = ['uniform', 'mixed'];

const fixtureNames = fs
  .readdirSync(MULTI_ROUTE_DIR)
  .filter(file => file.endsWith('.json'))
  .map(file => file.replace('.json', ''))
  .sort();

const loadFixture = (name: string) => {
  const priceRoute: OptimalRate = JSON.parse(
    fs.readFileSync(path.join(MULTI_ROUTE_DIR, `${name}.json`), 'utf-8'),
  ).priceRoute;

  const dexHelper = offlineDexHelper(priceRoute.network);
  const leaves = getEncodingLeaves(buildEncodingRoutes(priceRoute));

  return {
    priceRoute,
    leaves,
    builder: new Executor02BytecodeBuilder(dexHelper),
    inputs: (variant: SyntheticVariant, fallbackMode: FallbackMode) =>
      buildSyntheticInputs(
        leaves.map(({ swap, swapExchange }) => ({
          swap: swap.swap,
          se: swapExchange,
        })),
        variant,
        fallbackMode,
        dexHelper.config.data.wrappedNativeTokenAddress,
      ),
  };
};

const encodeAll = (fallbackMode: FallbackMode): Record<string, string> => {
  const actual: Record<string, string> = {};

  for (const name of fixtureNames) {
    const { priceRoute, builder, inputs } = loadFixture(name);

    for (const variant of VARIANTS) {
      const { exchangeParams, maybeWethCallData } = inputs(
        variant,
        fallbackMode,
      );

      actual[`${name}/${variant}`] = encodeCase(
        builder,
        `${name}/${variant}`,
        priceRoute,
        exchangeParams,
        NULL_ADDRESS,
        maybeWethCallData,
      );
    }
  }

  return actual;
};

describe('Executor02 multi-route encoding', () => {
  /**
   * The golden file holds the bytecode the original multi-route implementation
   * (branch feat/back-2111-multi-aggreg, `Executor02BytecodeBuilderMultiRoute`,
   * the one exercised against live simulations) produced for the same price
   * routes and the same synthetic exchange params. A match means the builder
   * encodes a multi-route exactly like the implementation it replaces.
   */
  it('matches the original multi-route implementation byte for byte', () => {
    checkGolden(
      path.join(__dirname, 'multi-route-encoding.golden.json'),
      encodeAll('none'),
    );
  });

  // No earlier implementation to compare against: this pins the encoding of a
  // fallback on every exchange of every multi-route fixture, so a change to it
  // is a deliberate one.
  it('keeps the encoding of fallbacks inside a multi-route stable', () => {
    const actual = encodeAll('all');

    expect(
      Object.entries(actual).filter(([, value]) => value.startsWith('ERROR')),
    ).toEqual([]);

    checkGolden(
      path.join(__dirname, 'multi-route-fallback-encoding.golden.json'),
      actual,
      digest,
    );
  });
});

// Group step metadata (hex, no 0x): [target=20 zero bytes][size(4)][fromAmtPos(2)=0]
// [destTokenPos(2)][returnAmountPos(1)=0][specialDex(1)=ff][flag(2)]
const GROUP_STEP_RE = /0{40}([0-9a-f]{8})0000([0-9a-f]{4})00ff([0-9a-f]{4})/g;

const FALLBACK_TARGET = '0x1111111111111111111111111111111111111111';

describe('Executor02 revertable fallback inside a multi-route', () => {
  // Encodes the fixture with a fallback on one exchange and takes the group
  // step apart.
  const encodeWithFallback = (
    fixture: string,
    exchangeParamIndex: number,
    makeFallback: (param: DexExchangeBuildParam) => DexExchangeBuildParam,
  ) => {
    const { priceRoute, builder, inputs } = loadFixture(fixture);
    const { exchangeParams, maybeWethCallData } = inputs('uniform', 'none');

    const plain = builder
      .buildByteCode(
        priceRoute,
        exchangeParams,
        NULL_ADDRESS,
        maybeWethCallData,
      )
      .replace('0x', '');

    const withFallback = exchangeParams.map(param => ({ ...param }));
    withFallback[exchangeParamIndex].fallbackParam = makeFallback(
      exchangeParams[exchangeParamIndex],
    );

    const grouped = builder
      .buildByteCode(priceRoute, withFallback, NULL_ADDRESS, maybeWethCallData)
      .replace('0x', '');

    expect([...plain.matchAll(GROUP_STEP_RE)]).toHaveLength(0);

    const matches = [...grouped.matchAll(GROUP_STEP_RE)];
    expect(matches).toHaveLength(1);

    const [match] = matches;
    const [, , destTokenPosHex, flagHex] = match;

    // payload = [28-byte padding][tryLen(4)][fallbackLen(4)][try][fallback]
    const payload = grouped.slice(
      match.index! + 64 /* metadata word */ + 56 /* padding */,
    );
    const tryLen = parseInt(payload.slice(0, 8), 16);
    const fallbackLen = parseInt(payload.slice(8, 16), 16);

    return {
      plain,
      flag: parseInt(flagHex, 16),
      destTokenPos: parseInt(destTokenPosHex, 16),
      tryBlock: payload.slice(16, 16 + tryLen * 2),
      fallbackBlock: payload.slice(
        16 + tryLen * 2,
        16 + (tryLen + fallbackLen) * 2,
      ),
    };
  };

  const otherTarget = (param: DexExchangeBuildParam) => ({
    ...param,
    targetExchange: FALLBACK_TARGET,
  });

  // multi-route-first-and-2-single:
  //   [0,1]  plain route
  //   [2]    merged head (single exchange), feeds the fork
  //   [3]    branch 0: one swap
  //   [4,5]  branch 1: two swaps
  //   [6-9]  branch 2, swap 0: split over 4 exchanges
  // multi-route-last-and-1-single:
  //   [0,1]  plain route
  //   [2]    branch 0: one swap
  //   [3,4]  branch 1: two swaps
  //   [5]    merged tail (single exchange)
  const positions: {
    title: string;
    fixture: string;
    exchangeParamIndex: number;
    flag: Flag;
  }[] = [
    {
      title: 'merged head: measures its output for the fork',
      fixture: 'multi-route-first-and-2-single',
      exchangeParamIndex: 2,
      flag: Flag.INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP,
    },
    {
      title: 'first swap of a fork branch: threads to the next swap',
      fixture: 'multi-route-first-and-2-single',
      exchangeParamIndex: 4,
      flag: Flag.INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP,
    },
    {
      title: 'last swap of a fork branch: the fork measures the output',
      fixture: 'multi-route-first-and-2-single',
      exchangeParamIndex: 5,
      flag: Flag.INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP,
    },
    {
      title: 'split member inside a fork branch: the split does the threading',
      fixture: 'multi-route-first-and-2-single',
      exchangeParamIndex: 6,
      flag: Flag.DONT_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP,
    },
    {
      title: 'only swap of a fork branch that feeds a merged tail',
      fixture: 'multi-route-last-and-1-single',
      exchangeParamIndex: 2,
      flag: Flag.INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP,
    },
    {
      title: 'merged tail: last swap of the route',
      fixture: 'multi-route-last-and-1-single',
      exchangeParamIndex: 5,
      flag: Flag.INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP,
    },
  ];

  describe.each(positions)(
    '$title',
    ({ fixture, exchangeParamIndex, flag }) => {
      it('wraps the exchange in a group with the right threading flag', () => {
        const group = encodeWithFallback(
          fixture,
          exchangeParamIndex,
          otherTarget,
        );

        expect(group.flag).toBe(flag);
        // a balance check needs to know which token to look at
        if (flag % 3 === 2) expect(group.destTokenPos).toBeGreaterThan(0);

        // the try block is the exchange exactly as it runs without a fallback
        expect(group.plain).toContain(group.tryBlock);
        expect(group.fallbackBlock).toContain(
          FALLBACK_TARGET.replace('0x', ''),
        );
        expect(group.tryBlock).not.toContain(FALLBACK_TARGET.replace('0x', ''));
      });

      it('builds the fallback block exactly like the try block', () => {
        // a fallback identical to its primary must encode to the same bytes:
        // both blocks sit at the same position of the same route
        const group = encodeWithFallback(
          fixture,
          exchangeParamIndex,
          param => ({
            ...param,
          }),
        );

        expect(group.fallbackBlock).toEqual(group.tryBlock);
      });
    },
  );
});
