import {
  applyLog,
  bookKey,
  BookStateMismatchError,
  decodeLog,
  emptyBook,
  getQuoteLevels,
  quoteTake,
  SetLog,
  TakeLog,
  takeWindow,
} from './book';
import {
  divPriceX128Down,
  extraBitmapWords,
  levelToPriceX128,
  MAX_LEVEL,
  MIN_LEVEL,
  minCostForOne,
  mulPriceX128Down,
  mulPriceX128Up,
} from './levels';
import { encodeTakeRoute, ROUTE_AMOUNT_OFFSET, ROUTE_LENGTH } from './route';
import {
  bookId,
  decodeLevelDepths,
  encodeLevelDepthsCall,
  levelHeadSlot,
} from './storage';
import { BookState } from './types';

// The first order of the Ethereum book of ETH and USDC, with the logs the
// contract wrote for it. Every expected amount below is what the chain did.
const ETH = '0x0000000000000000000000000000000000000000';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const LEVEL = -204355;
const SIZE = 1_500_000_000_000_000n;

// block 26673776: 0.0015 ETH placed as an ask
const PLACE_LOG =
  '0xdd44796a7334fac01130da54eb436f840f40ec250000000000000000000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4895bb8e549951c98b4273598104a53cee64a0fa2c20e5d9bf1491601d435253d1000000000000000000000000000000fce1bd0000000000000005543df729c000010000000000000000000000000000000000000000000000000000000000000000000000000000000005543df729c00000000000000000000000000000000000';
// block 26674533: 1.538098 USDC taken for 1153465089675384 wei
const TAKE_LOG =
  '0x0000000000000000000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480000000000000000000000000017783200000000000000000003fce1bdfce1bdfffffffffffffffffffbe6edfb11af8800000000000000000000000000177832';
// block 26674817: the rest withdrawn, with the proceeds of what was filled
const WITHDRAW_LOG =
  '0xdd44796a7334fac01130da54eb436f840f40ec250000000000000000000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4895bb8e549951c98b4273598104a53cee64a0fa2c20e5d9bf1491601d435253d1000000000000000000000000000000000000000000000000000000000000000000fce1bd00000000000000013b2bf23b6f880000000000000004191204ee5078fffffffffffffffffffec4d40dc49078ffffffffffffffffffffffffffe887cf';

const TAKEN_USDC = 1_538_098n;
const TAKEN_ETH = 1_153_465_089_675_384n;
const LEFT_ETH = 346_534_910_324_616n;

const book = (asks: Record<number, bigint>, bids: Record<number, bigint>) =>
  ({ token0: ETH, token1: USDC, asks, bids } as BookState);

describe('EkuboLimitOrders levels', () => {
  const price = levelToPriceX128(LEVEL);

  it('prices a level as the contract does', () => {
    // level 0 is a price of one
    expect(levelToPriceX128(0)).toEqual(1n << 128n);
    expect(levelToPriceX128(1)).toBeGreaterThan(1n << 128n);
    expect(levelToPriceX128(-1)).toBeLessThan(1n << 128n);

    expect(divPriceX128Down(TAKEN_USDC, price)).toEqual(TAKEN_ETH);
    expect(mulPriceX128Up(TAKEN_ETH, price)).toEqual(TAKEN_USDC);
    // the maker was paid the filled size rounded down
    expect(mulPriceX128Down(TAKEN_ETH, price)).toEqual(TAKEN_USDC - 1n);
    expect(mulPriceX128Up(SIZE, price)).toEqual(2_000_188n);
    expect(mulPriceX128Up(1_000_000_000_000_000n, price)).toEqual(1_333_459n);
    expect(minCostForOne(price)).toEqual(1n);
    expect(minCostForOne(levelToPriceX128(-LEVEL))).toEqual(749_929_517n);
  });

  it('rejects levels outside of the book', () => {
    expect(() => levelToPriceX128(MAX_LEVEL)).not.toThrow();
    expect(() => levelToPriceX128(MIN_LEVEL)).not.toThrow();
    expect(() => levelToPriceX128(MAX_LEVEL + 1)).toThrow();
    expect(() => levelToPriceX128(MIN_LEVEL - 1)).toThrow();
  });

  it('counts the bitmap words between two levels', () => {
    expect(extraBitmapWords(0, 255)).toEqual(0);
    expect(extraBitmapWords(0, 256)).toEqual(1);
    expect(extraBitmapWords(-1, 0)).toEqual(1);
    expect(extraBitmapWords(-204355, -204355)).toEqual(0);
  });
});

describe('EkuboLimitOrders logs', () => {
  it('decodes a placement', () => {
    expect(decodeLog(PLACE_LOG)).toEqual({
      kind: 'set',
      token0: ETH,
      token1: USDC,
      operations: [
        {
          isToken1: false,
          level: LEVEL,
          size: SIZE,
          placed: true,
          previousLevel: 0,
          removed: 0n,
        },
      ],
    });
  });

  it('decodes a take', () => {
    expect(decodeLog(TAKE_LOG)).toEqual({
      kind: 'take',
      token0: ETH,
      token1: USDC,
      startLevel: LEVEL,
      limitLevel: LEVEL,
      delta0: -TAKEN_ETH,
      delta1: TAKEN_USDC,
    });
  });

  it('decodes a withdrawal', () => {
    expect(decodeLog(WITHDRAW_LOG)).toEqual({
      kind: 'set',
      token0: ETH,
      token1: USDC,
      operations: [
        {
          isToken1: false,
          level: 0,
          size: 0n,
          placed: false,
          previousLevel: LEVEL,
          removed: LEFT_ETH,
        },
      ],
    });
  });

  it('ignores data of any other length', () => {
    expect(decodeLog('0x')).toBeNull();
    expect(decodeLog(TAKE_LOG + '00')).toBeNull();
    expect(decodeLog(PLACE_LOG.slice(0, -2))).toBeNull();
  });

  it('follows the depth of the book through the three logs', () => {
    let state = emptyBook(ETH, USDC);

    state = applyLog(state, decodeLog(PLACE_LOG)!);
    expect(state).toEqual(book({ [LEVEL]: SIZE }, {}));

    state = applyLog(state, decodeLog(TAKE_LOG)!);
    expect(state).toEqual(book({ [LEVEL]: LEFT_ETH }, {}));

    state = applyLog(state, decodeLog(WITHDRAW_LOG)!);
    expect(state).toEqual(book({}, {}));
  });

  it('does not change the state it is given', () => {
    const before = book({ [LEVEL]: SIZE }, {});
    const after = applyLog(before, decodeLog(TAKE_LOG)!);

    expect(before).toEqual(book({ [LEVEL]: SIZE }, {}));
    expect(after.asks).not.toBe(before.asks);
    expect(after.bids).toBe(before.bids);
  });

  it('fills the levels of a take in price order inside its window', () => {
    const take: TakeLog = {
      kind: 'take',
      token0: ETH,
      token1: USDC,
      startLevel: 10,
      limitLevel: 30,
      delta0: -250n,
      delta1: 251n,
    };

    // level 5 is better but outside of the window
    expect(
      applyLog(book({ 5: 100n, 10: 100n, 20: 100n, 30: 100n }, {}), take),
    ).toEqual(book({ 5: 100n, 30: 50n }, {}));

    // bids are taken from the highest level down
    expect(
      applyLog(book({}, { 5: 100n, 10: 100n, 20: 100n, 30: 100n }), {
        ...take,
        startLevel: 30,
        limitLevel: 10,
        delta0: 251n,
        delta1: -250n,
      }),
    ).toEqual(book({}, { 5: 100n, 10: 50n }));
  });

  it('moves, reduces and queues sizes by addition', () => {
    const set = (operations: Partial<SetLog['operations'][0]>[]): SetLog => ({
      kind: 'set',
      token0: ETH,
      token1: USDC,
      operations: operations.map(op => ({
        isToken1: false,
        level: 0,
        size: 0n,
        placed: false,
        previousLevel: 0,
        removed: 0n,
        ...op,
      })),
    });

    // an order moved from one level to another
    expect(
      applyLog(
        book({ 10: 100n }, {}),
        set([
          {
            level: 20,
            size: 70n,
            placed: true,
            previousLevel: 10,
            removed: 100n,
          },
        ]),
      ),
    ).toEqual(book({ 20: 70n }, {}));

    // a bid reduced in place and an ask added to a live level in one batch
    expect(
      applyLog(
        book({ 10: 100n }, { '-5': 60n }),
        set([
          {
            isToken1: true,
            level: -5,
            size: 40n,
            previousLevel: -5,
            removed: 20n,
          },
          { level: 10, size: 5n, placed: true },
        ]),
      ),
    ).toEqual(book({ 10: 105n }, { '-5': 40n }));

    // a fully filled order that is collected removes nothing
    expect(
      applyLog(book({ 10: 100n }, {}), set([{ previousLevel: 3 }])),
    ).toEqual(book({ 10: 100n }, {}));
  });

  it('reports a log that does not fit the tracked depth', () => {
    expect(() => applyLog(emptyBook(ETH, USDC), decodeLog(TAKE_LOG)!)).toThrow(
      BookStateMismatchError,
    );
    expect(() =>
      applyLog(emptyBook(ETH, USDC), decodeLog(WITHDRAW_LOG)!),
    ).toThrow(BookStateMismatchError);
  });
});

describe('EkuboLimitOrders quotes', () => {
  const asks = getQuoteLevels(book({ [LEVEL]: SIZE }, {}), true);

  it('orders asks up and bids down, with the price of the sell token', () => {
    const state = book({ 30: 1n, 10: 2n, 20: 3n }, { 5: 4n, '-7': 5n, 0: 6n });

    expect(getQuoteLevels(state, true).map(l => l.level)).toEqual([10, 20, 30]);
    expect(getQuoteLevels(state, false).map(l => l.level)).toEqual([5, 0, -7]);
    expect(getQuoteLevels(state, true)[0].priceX128).toEqual(
      levelToPriceX128(10),
    );
    expect(getQuoteLevels(state, false)[2].priceX128).toEqual(
      levelToPriceX128(7),
    );
  });

  // the amounts LimitOrdersDataFetcher.quote returns at block 26674532
  it('matches the contract', () => {
    expect(quoteTake(asks, TAKEN_USDC)).toEqual({
      calculated: TAKEN_ETH,
      lastLevel: LEVEL,
      exhaustedLevels: 0,
    });
    expect(quoteTake(asks, 1_000_000n)?.calculated).toEqual(
      749_929_516_633_780n,
    );
    expect(quoteTake(asks, 1n)?.calculated).toEqual(749_929_516n);
    expect(quoteTake(asks, 2_000_188n)).toEqual({
      calculated: SIZE,
      lastLevel: LEVEL,
      exhaustedLevels: 1,
    });
  });

  it('does not quote more than the book holds', () => {
    // one more unit of input than the level costs cannot be spent
    expect(quoteTake(asks, 2_000_189n)).toBeNull();
    expect(quoteTake([], 1n)).toBeNull();
    expect(quoteTake(asks, 0n)).toBeNull();
    expect(quoteTake(asks, 1n << 127n)).toBeNull();
  });

  it('walks levels and leaves dust of the input with the book', () => {
    // level 0 sells at one, level 6932 at about two
    const levels = getQuoteLevels(book({ 0: 100n, 6932: 100n }, {}), true);
    const double = levels[1].priceX128;
    expect(double >> 128n).toEqual(2n);

    expect(quoteTake(levels, 100n)).toEqual({
      calculated: 100n,
      lastLevel: 0,
      exhaustedLevels: 1,
    });
    // 2 units past the first level cannot buy one at the second
    expect(quoteTake(levels, 102n)).toEqual({
      calculated: 100n,
      lastLevel: 6932,
      exhaustedLevels: 1,
    });
    expect(quoteTake(levels, 103n)).toEqual({
      calculated: 101n,
      lastLevel: 6932,
      exhaustedLevels: 1,
    });
    // both levels: 100 units and then 100 more for 201, rounded up
    expect(mulPriceX128Up(100n, double)).toEqual(201n);
    expect(quoteTake(levels, 301n)).toEqual({
      calculated: 200n,
      lastLevel: 6932,
      exhaustedLevels: 2,
    });
    // up to 2 units more are dust that the book keeps
    expect(quoteTake(levels, 303n)?.calculated).toEqual(200n);
    // 3 would buy another unit, and there is none
    expect(quoteTake(levels, 304n)).toBeNull();
  });

  it('buys nothing with an input below the price of one unit', () => {
    const levels = getQuoteLevels(book({ 6932: 100n }, {}), true);
    expect(minCostForOne(levels[0].priceX128)).toEqual(3n);

    expect(quoteTake(levels, 2n)).toEqual({
      calculated: 0n,
      lastLevel: 6932,
      exhaustedLevels: 0,
    });

    // a bid at the same level sells two of token1 for one of token0
    const bids = getQuoteLevels(book({}, { 6932: 100n }), false);
    expect(quoteTake(bids, 10n)).toEqual({
      calculated: 20n,
      lastLevel: 6932,
      exhaustedLevels: 0,
    });
  });

  it('widens the window to the bitmap words it reads', () => {
    expect(takeWindow(LEVEL, LEVEL, true)).toEqual({
      startLevel: -204544,
      limitLevel: -204289,
    });
    expect(takeWindow(LEVEL, LEVEL, false)).toEqual({
      startLevel: -204289,
      limitLevel: -204544,
    });
    expect(takeWindow(0, 300, true)).toEqual({
      startLevel: 0,
      limitLevel: 511,
    });
    expect(takeWindow(MIN_LEVEL, MAX_LEVEL, true)).toEqual({
      startLevel: MIN_LEVEL,
      limitLevel: MAX_LEVEL,
    });
    expect(takeWindow(MAX_LEVEL, MIN_LEVEL, false)).toEqual({
      startLevel: MAX_LEVEL,
      limitLevel: MIN_LEVEL,
    });
  });
});

describe('EkuboLimitOrders storage', () => {
  it('derives the slots the contract uses', () => {
    const id = bookId(ETH, USDC);
    const head = levelHeadSlot(id, false, LEVEL);

    expect(bookKey(ETH, USDC)).toEqual(`${ETH}_${USDC}`);
    expect(levelHeadSlot(id, true, LEVEL) - head).toEqual(1n << 25n);
    expect(levelHeadSlot(id, false, LEVEL + 1) - head).toEqual(2n);

    const callData = encodeLevelDepthsCall(id, false, [LEVEL]);
    expect(callData).toEqual(
      `0x380eb4e0${head.toString(16).padStart(64, '0')}${(head + 1n)
        .toString(16)
        .padStart(64, '0')}`,
    );
  });

  it('adds the queued size to what is left of the head cohort', () => {
    // sload of the head and queued slots of the level at block 26674532
    expect(
      decodeLevelDepths(
        '0x000000000000000000000005543df729c0000000000000000005543df729c0000000000000000000000000000000000000000000000000000000000000000000',
      ),
    ).toEqual([SIZE]);

    // cohort 3 with a queue: 70 of 100 left and 25 queued
    const head = (3n << 225n) | (1n << 224n) | (100n << 112n) | 70n;
    expect(
      decodeLevelDepths(
        `0x${head.toString(16).padStart(64, '0')}${25n
          .toString(16)
          .padStart(64, '0')}${'0'.repeat(128)}`,
      ),
    ).toEqual([95n, 0n]);

    expect(() => decodeLevelDepths('0x00')).toThrow();
    expect(() =>
      decodeLevelDepths({ success: false, returnData: '0x' }),
    ).toThrow();
  });
});

describe('EkuboLimitOrders route', () => {
  const recipient = '0x1111111111111111111111111111111111111111';

  it('rejects values that would change direction or wrap during packing', () => {
    const route = {
      token0: ETH,
      token1: USDC,
      isToken1: true,
      amount: TAKEN_USDC,
      startLevel: LEVEL,
      limitLevel: LEVEL,
      recipient,
    };
    for (const amount of [-1n, 0n, 1n << 127n, (1n << 128n) + 1n]) {
      expect(() => encodeTakeRoute({ ...route, amount })).toThrow('int128');
    }
    expect(() => encodeTakeRoute({ ...route, startLevel: LEVEL + 1 })).toThrow(
      'take window',
    );
    expect(() =>
      encodeTakeRoute({ ...route, limitLevel: MAX_LEVEL + 1 }),
    ).toThrow('take window');
    expect(() => encodeTakeRoute({ ...route, token1: ETH })).toThrow(
      'Unsorted',
    );
    expect(() =>
      encodeTakeRoute({ ...route, recipient: recipient + '00' }),
    ).toThrow('address');
  });

  it('encodes an exact input of token1 for the router', () => {
    const route = encodeTakeRoute({
      token0: ETH,
      token1: USDC,
      isToken1: true,
      amount: TAKEN_USDC,
      startLevel: LEVEL,
      limitLevel: LEVEL,
      recipient,
    });

    expect(route).toEqual(
      '0x' +
        '01' +
        '00' +
        USDC.slice(2) +
        ETH.slice(2) +
        '00000000000000000000000000000000' +
        recipient.slice(2) +
        '00000000000000000000000000177832' +
        '00' +
        '03' +
        '4595274bb18aaa81fefcf9e4dbcb018dd0d4b05a' +
        ETH.slice(2) +
        USDC.slice(2) +
        'fce1bd' +
        'fce1bd' +
        '00',
    );
    expect(route.length).toEqual(2 + ROUTE_LENGTH * 2);
    expect(
      route.slice(
        2 + ROUTE_AMOUNT_OFFSET * 2,
        2 + ROUTE_AMOUNT_OFFSET * 2 + 32,
      ),
    ).toEqual('00000000000000000000000000177832');
  });

  it('encodes an exact input of token0 in lower case', () => {
    const route = encodeTakeRoute({
      token0: USDC,
      token1: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      isToken1: false,
      amount: 1_000_000n,
      startLevel: 255,
      limitLevel: -256,
      recipient,
    });

    // the token the taker pays, then the token it receives
    expect(route.slice(2 + 2 * 2, 2 + 22 * 2)).toEqual(USDC.slice(2));
    expect(route.slice(2 + 22 * 2, 2 + 42 * 2)).toEqual(
      'dac17f958d2ee523a2206206994597c13d831ec7',
    );
    // levels 255 and -256 as int24, before the hop flags
    expect(route.slice(-14, -8)).toEqual('0000ff');
    expect(route.slice(-8, -2)).toEqual('ffff00');
    expect(route).toEqual(route.toLowerCase());
  });
});
