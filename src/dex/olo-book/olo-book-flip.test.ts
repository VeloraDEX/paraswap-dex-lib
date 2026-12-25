// Offline tests of Flip to Make: the reducer's clone, strategy and factory
// events, the flip replayed on the state (limitorder-org/v1-periphery,
// docs/BROKER_HOSTING.md, FlipStrategy), pending flips priced as orders and
// the router FLIPS hop getDexParam builds (docs/OLO_ROUTER.md, Flips).
process.env.HTTP_PROVIDER_1 =
  process.env.HTTP_PROVIDER_1 || 'http://127.0.0.1:1';

import { Interface } from '@ethersproject/abi';
import { DummyDexHelper } from '../../dex-helper/index';
import { Network, SwapSide } from '../../constants';
import { Log } from '../../types';
import { OloBook } from './olo-book';
import {
  applyLog,
  bindingKey,
  brokerFactoryIface,
  brokerIface,
  emptyState,
  oloBookIface,
  ReduceContext,
  strategyFactoryIface,
  strategyIface,
} from './book-state';
import * as flipModule from './flip';
import { bidAmount, simulateFlip, storedOf } from './flip';
import { consumedOrders, pendingFlipOrders, planTake } from './take-list';
import { quoteDown } from './math';
import { PoolState } from './types';
import OloRouterABI from '../../abi/olo-book/OloRouter.json';

const BOOK = '0xBF6fF6396D192a8e34F986203E745A95CF34b780';
const BF = '0x65eCb1748277Af5d07047e57e91e46EcDAC27519';
const SF = '0x5D382f9e70479AC362E5D400B7a9c81dB82462D9';
const CLONE = '0x4444444444444444444444444444444444444444';
const STRATEGY = '0x5555555555555555555555555555555555555555';
const OWNER = '0x6666666666666666666666666666666666666666';
const TAKER = '0x7777777777777777777777777777777777777777';
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';

// market 2 (WETH/USDC-like, 6 sig figs, minQuote 1e6), version 1 at 500 ppm
const C1 =
  1n |
  (2n << 32n) |
  (1n << 64n) |
  (1_000_000n << 74n) |
  (500n << 188n) |
  (1n << 208n) |
  (2n << 224n);
const BID_TICK = 26_200_000; // P 2.0e-9: 2,000 USDC per WETH
const ASK_TICK = 26_250_000; // P 2.5e-9: 2,500 USDC per WETH

let logIndex = 0;
let tx = 1;
function log(
  address: string,
  iface: Interface,
  name: string,
  args: any[],
  newTx = false,
): Log {
  if (newTx) tx++;
  const { topics, data } = iface.encodeEventLog(iface.getEvent(name), args);
  return {
    address,
    topics,
    data,
    blockNumber: 1,
    logIndex: logIndex++,
    transactionHash: '0x' + tx.toString(16).padStart(64, '0'),
  } as any;
}
const book = (name: string, args: any[], newTx = false) =>
  log(BOOK, oloBookIface, name, args, newTx);

const packed = (o: {
  tick: number;
  isBid: boolean;
  q: number;
  amount: bigint;
  pos: number;
}) =>
  BigInt(o.tick) |
  (BigInt(o.isBid) << 26n) |
  (BigInt(o.q) << 27n) |
  (o.amount << 32n) |
  (BigInt(o.pos) << 144n) |
  (1n << 176n) |
  (2n << 192n);
const pairWord = (bidPos: number, askPos: number) =>
  BigInt(bidPos) |
  (BigInt(askPos) << 32n) |
  (BigInt(BID_TICK) << 64n) |
  (BigInt(ASK_TICK) << 90n) |
  (2n << 176n) |
  (1n << 208n);
// a seat word: expiry 0-63 | generation 64-127 | actions 128-143 | allMarkets 144
const seat = (expiry: number, actions: number, allMarkets: boolean) =>
  BigInt(expiry) |
  (1n << 64n) |
  (BigInt(actions) << 128n) |
  (BigInt(allMarkets) << 144n);

const FAR = 4_000_000_000;

/** A clone and its strategy made in one transaction (createWith), a pair hosted with both legs. */
function hosted(): { state: PoolState; ctx: ReduceContext } {
  const state = emptyState();
  const ctx = new ReduceContext({
    book: BOOK,
    brokerFactory: BF,
    flipStrategyFactory: SF,
  });
  const apply = (l: Log) => applyLog(state, l, ctx);
  apply(book('MarketListed', [2, WETH, USDC, C1], true));
  // createWith: the strategy is made, then the clone is logged (the clone's
  // own logs of its creation the pool applies on discovering it; here after)
  apply(
    log(
      SF,
      strategyFactoryIface,
      'StrategyCreated',
      [OWNER, CLONE, STRATEGY],
      true,
    ),
  );
  apply(log(BF, brokerFactoryIface, 'BrokerCreated', [OWNER, CLONE]));
  apply(
    log(CLONE, brokerIface, 'DelegateAdded', [STRATEGY, seat(FAR, 15, true)]),
  );
  apply(log(STRATEGY, strategyIface, 'PolicySet', [[true, 0n]]));
  // hostPairs: the legs placed through the clone, then PairSet binds them
  apply(
    book(
      'Placed',
      [
        CLONE,
        packed({
          tick: BID_TICK,
          isBid: true,
          q: 10,
          amount: 10n ** 18n,
          pos: 10,
        }),
      ],
      true,
    ),
  );
  apply(
    book('Placed', [
      CLONE,
      packed({
        tick: ASK_TICK,
        isBid: false,
        q: 10,
        amount: 10n ** 18n,
        pos: 11,
      }),
    ]),
  );
  apply(log(STRATEGY, strategyIface, 'PairSet', [0, pairWord(10, 11)]));
  return { state, ctx };
}

/** A taker's buy of `units` (q 10) of the pair's ask at position 11. */
function takeAsk(state: PoolState, ctx: ReduceContext, units: number) {
  const fills =
    '0x00' +
    (9).toString(16).padStart(6, '0') +
    '0000000b' +
    '0a' +
    units.toString(16).padStart(8, '0');
  applyLog(
    state,
    book(
      'Take',
      [
        (2n << 16n) | 1n,
        TAKER,
        1n | (1n << 8n),
        BigInt(units) * 10n ** 10n,
        0n,
        0n,
        fills,
      ],
      true,
    ),
    ctx,
  );
}

describe('OloBook Flip to Make state', () => {
  it('registers a createWith strategy, its seat, policy and leg records', () => {
    const { state, ctx } = hosted();
    const s = state.strategies[STRATEGY.toLowerCase()];
    expect(s).toBeDefined();
    expect(s.broker).toBe(CLONE.toLowerCase());
    expect(s.enabled).toBe(true);
    expect(s.pairs[0]).toEqual({
      marketId: 2,
      version: 1,
      bidPos: 10,
      askPos: 11,
      bidTick: BID_TICK,
      askTick: ASK_TICK,
    });
    expect(
      state.clones[CLONE.toLowerCase()].seats[STRATEGY.toLowerCase()].actions,
    ).toBe(15);
    expect(state.bindings[bindingKey(STRATEGY, 2, 1, 10)]).toBe(0);
    expect(state.bindings[bindingKey(STRATEGY, 2, 1, 11)]).toBe(0);
    expect(ctx.discovered.map(a => a.toLowerCase()).sort()).toEqual(
      [CLONE.toLowerCase(), STRATEGY.toLowerCase()].sort(),
    );
  });

  it('ignores a strategy whose clone the factory did not make', () => {
    const state = emptyState();
    const ctx = new ReduceContext({
      book: BOOK,
      brokerFactory: BF,
      flipStrategyFactory: SF,
    });
    applyLog(
      state,
      log(
        SF,
        strategyFactoryIface,
        'StrategyCreated',
        [OWNER, CLONE, STRATEGY],
        true,
      ),
      ctx,
    );
    applyLog(
      state,
      log(BF, brokerFactoryIface, 'BrokerCreated', [OWNER, OWNER], false),
      ctx,
    );
    expect(state.strategies).toEqual({});
  });

  it('does not bind an order the clone did not rest in the transaction', () => {
    const { state, ctx } = hosted();
    // an amend in a later transaction names the same positions: nothing new rested
    delete state.bindings[bindingKey(STRATEGY, 2, 1, 10)];
    applyLog(
      state,
      log(STRATEGY, strategyIface, 'PairSet', [0, pairWord(10, 11)], true),
      ctx,
    );
    expect(state.bindings[bindingKey(STRATEGY, 2, 1, 10)]).toBeUndefined();
  });
});

describe('OloBook flip', () => {
  const now = 1_000;

  it('flips a filled ask into the resting bid: the largest bid its proceeds and the bid escrow', () => {
    const { state, ctx } = hosted();
    takeAsk(state, ctx, 40_000_000); // 0.4e18 of the ask sold
    const out = simulateFlip(state, STRATEGY.toLowerCase(), 0, 4, now)!;
    expect(out.kind).toBe('intoResting');
    expect(out.rest).toEqual({ pos: 10, isBid: true });
    const proceeds = quoteDown(4n * 10n ** 17n, ASK_TICK);
    const expected = storedOf(
      bidAmount(proceeds + quoteDown(10n ** 18n, BID_TICK), BID_TICK),
    );
    expect(out.bid!.order.open * 10n ** BigInt(out.bid!.order.q)).toBe(
      expected,
    );
    // 1e18 resting plus 0.4e18 x 2.5/2.0 = 0.5e18
    expect(expected).toBe(15n * 10n ** 17n);
  });

  it('rests an empty leg again at its position', () => {
    const { state, ctx } = hosted();
    takeAsk(state, ctx, 100_000_000); // the whole ask
    // the bid was cancelled through the clone: the leg is empty
    applyLog(
      state,
      book(
        'Cancelled',
        [
          CLONE,
          packed({
            tick: BID_TICK,
            isBid: true,
            q: 10,
            amount: 10n ** 18n,
            pos: 10,
          }),
        ],
        true,
      ),
      ctx,
    );
    const out = simulateFlip(state, STRATEGY.toLowerCase(), 0, 4, now)!;
    expect(out.kind).toBe('intoEmpty');
    expect(out.bid!.pos).toBe(10);
    expect(out.bid!.order.open * 10n ** BigInt(out.bid!.order.q)).toBe(
      storedOf(bidAmount(quoteDown(10n ** 18n, ASK_TICK), BID_TICK)),
    );
  });

  it('waits while an open leg holds less than the policy minimum', () => {
    const { state, ctx } = hosted();
    applyLog(
      state,
      log(
        STRATEGY,
        strategyIface,
        'PolicySet',
        [[true, 5n * 10n ** 17n]],
        true,
      ),
      ctx,
    );
    takeAsk(state, ctx, 40_000_000);
    expect(
      simulateFlip(state, STRATEGY.toLowerCase(), 0, 4, now),
    ).toBeUndefined();
  });

  it('refuses when the clone is paused, the seat expired or lacks an action, or the policy is off', () => {
    const cases: ((s: PoolState, c: ReduceContext) => void)[] = [
      (s, c) =>
        applyLog(s, log(CLONE, brokerIface, 'PausedSet', [true], true), c),
      (s, c) =>
        applyLog(
          s,
          log(
            CLONE,
            brokerIface,
            'DelegateUpdated',
            [STRATEGY, true, 15, 500],
            true,
          ),
          c,
        ),
      (s, c) =>
        applyLog(
          s,
          log(
            CLONE,
            brokerIface,
            'DelegateUpdated',
            [STRATEGY, true, 1 | 8, FAR],
            true,
          ),
          c,
        ),
      (s, c) =>
        applyLog(
          s,
          log(
            CLONE,
            brokerIface,
            'DelegateUpdated',
            [STRATEGY, false, 15, FAR],
            true,
          ),
          c,
        ),
      (s, c) =>
        applyLog(
          s,
          log(STRATEGY, strategyIface, 'PolicySet', [[false, 0n]], true),
          c,
        ),
    ];
    for (const change of cases) {
      const { state, ctx } = hosted();
      takeAsk(state, ctx, 40_000_000);
      change(state, ctx);
      expect(
        simulateFlip(state, STRATEGY.toLowerCase(), 0, 4, now),
      ).toBeUndefined();
    }
  });

  it('flips under a market allowlist once the market is allowed', () => {
    const { state, ctx } = hosted();
    takeAsk(state, ctx, 40_000_000);
    applyLog(
      state,
      log(
        CLONE,
        brokerIface,
        'DelegateUpdated',
        [STRATEGY, false, 15, FAR],
        true,
      ),
      ctx,
    );
    applyLog(
      state,
      log(CLONE, brokerIface, 'MarketPermission', [STRATEGY, 1, 2, true]),
      ctx,
    );
    expect(
      simulateFlip(state, STRATEGY.toLowerCase(), 0, 4, now)?.bid,
    ).toBeDefined();
  });
});

describe('OloBook pending flips priced and built', () => {
  const dexHelper = new DummyDexHelper(Network.MAINNET);
  const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
  olo.now = () => 1_000;
  const weth = { address: WETH, decimals: 18 };
  const usdc = { address: USDC, decimals: 6 };
  const router = new Interface(OloRouterABI);
  const { state, ctx } = hosted();
  takeAsk(state, ctx, 100_000_000); // the ask sold whole: 2,500 USDC to flip into the bid

  beforeAll(() => {
    (olo.eventPool as any).setState(state, 100);
  });

  it('prices a sell into the bid as it will rest after the flip', async () => {
    const amounts = [0n, 10n ** 18n, 2n * 10n ** 18n, 3n * 10n ** 18n];
    const prices = (await olo.getPricesVolume(
      weth,
      usdc,
      amounts,
      SwapSide.SELL,
      100,
    ))!;
    const p = prices[0];
    // the bid grows from 1e18 to 2.25e18 at 2,000 USDC: 2e18 fills, 3e18 does not
    expect(p.prices[1]).toBe(2_000_000_000n - 1_000_000n);
    expect(p.prices[2]).toBe(4_000_000_000n - 2_000_000n);
    expect(p.prices[3]).toBe(0n);
    expect(p.data.flips).toEqual([
      {
        strategy: STRATEGY.toLowerCase(),
        pairId: 0,
        tag: '0x0',
        probes: 4,
        entry: 3,
      },
    ]);
    // the flip's gas is in the price's gas
    expect((p.gasCost as number[])[1]).toBeGreaterThan(75_000 + 50_000);
  });

  it('builds a swapRoute FLIPS hop the executor inserts the amount into', async () => {
    const amounts = [0n, 2n * 10n ** 18n];
    const p = (await olo.getPricesVolume(
      weth,
      usdc,
      amounts,
      SwapSide.SELL,
      100,
    ))![0];
    const recipient = '0x2222222222222222222222222222222222222222';
    const param = olo.getDexParam(
      WETH,
      USDC,
      String(2n * 10n ** 18n),
      '1',
      recipient,
      p.data,
      SwapSide.SELL,
    );
    const [amountsWord, dest, hops] = router.decodeFunctionData(
      'swapRoute',
      param.exchangeData,
    );
    expect(amountsWord.toBigInt()).toBe(2n * 10n ** 18n);
    expect(param.insertFromAmountPos).toBe(4);
    expect(BigInt(dest.toString()) & ((1n << 160n) - 1n)).toBe(
      BigInt(recipient),
    );
    const h: string = hops.slice(2);
    expect(BigInt('0x' + h.slice(0, 64))).toBe(C1);
    const take = BigInt('0x' + h.slice(64, 128));
    // a sell, the auto amount, from the payer, to the recipient, with flips
    expect(take).toBe((1n << 198n) | (1n << 199n) | (1n << 200n));
    const listLen = parseInt(h.slice(128 + 28, 128 + 32), 16);
    const list = '0x' + h.slice(160, 160 + 2 * listLen);
    expect(list).toBe(p.data.list);
    const flips = h.slice(160 + 2 * listLen);
    expect(parseInt(flips.slice(0, 2), 16)).toBe(1);
    expect('0x' + flips.slice(2, 42)).toBe(STRATEGY.toLowerCase());
    expect(parseInt(flips.slice(42, 50), 16)).toBe(0); // pair id
    expect(parseInt(flips.slice(58, 60), 16)).toBe(4); // probes
    // the entry offset names the bid leg's pool entry: its position and tick
    const entry = parseInt(flips.slice(60, 64), 16);
    expect(list.slice(2 + 2 * entry, 2 + 2 * (entry + 8))).toBe(
      (10).toString(16).padStart(8, '0') +
        BID_TICK.toString(16).padStart(8, '0'),
    );
  });
});

describe('OloBook event pool follows new clones and strategies', () => {
  it('applies a new clone and strategy logs in order, those of their creation included', async () => {
    const { OloBookEventPool } = await import('./olo-book-pool');
    logIndex = 0;
    // one transaction of createWith and hostPairs, as the chain logs it: the
    // clone's seat first, the strategy's creation before its clone's
    const logs = [
      book('MarketListed', [2, WETH, USDC, C1], true),
      log(
        CLONE,
        brokerIface,
        'DelegateAdded',
        [STRATEGY, seat(FAR, 15, true)],
        true,
      ),
      log(SF, strategyFactoryIface, 'StrategyCreated', [
        OWNER,
        CLONE,
        STRATEGY,
      ]),
      log(BF, brokerFactoryIface, 'BrokerCreated', [OWNER, CLONE]),
      log(STRATEGY, strategyIface, 'PolicySet', [[true, 0n]]),
      book('Placed', [
        CLONE,
        packed({
          tick: BID_TICK,
          isBid: true,
          q: 10,
          amount: 10n ** 18n,
          pos: 10,
        }),
      ]),
      book('Placed', [
        CLONE,
        packed({
          tick: ASK_TICK,
          isBid: false,
          q: 10,
          amount: 10n ** 18n,
          pos: 11,
        }),
      ]),
      log(STRATEGY, strategyIface, 'PairSet', [0, pairWord(10, 11)]),
    ];
    const asked: string[][] = [];
    const quiet = { info() {}, warn() {}, error() {}, debug() {} };
    const helper: any = {
      getLogger: () => quiet,
      provider: {
        send: async (method: string, args: any[]) => {
          const want = (args[0].address as string[]).map(a => a.toLowerCase());
          asked.push(want);
          return logs
            .filter(l => want.includes(l.address.toLowerCase()))
            .map(l => ({
              ...l,
              blockNumber: '0x1',
              logIndex: '0x' + l.logIndex.toString(16),
            }));
        },
      },
      multiWrapper: {
        defaultBatchSize: 500,
        // no chain reads in this test: every read fails and is skipped
        tryAggregate: async (_: boolean, calls: any[]) =>
          calls.map(() => ({ success: false, returnData: undefined })),
      },
    };
    const pool = new OloBookEventPool('OloBook', 1, helper, quiet as any, {
      book: BOOK,
      router: OWNER,
      startBlock: 1,
      logsBlockRange: 10,
      brokerFactory: BF,
      flipStrategyFactory: SF,
    });
    const state = (await pool.generateState(1)) as PoolState;
    const strategy = STRATEGY.toLowerCase();
    expect(state.clones[CLONE.toLowerCase()].seats[strategy].actions).toBe(15);
    expect(state.strategies[strategy].enabled).toBe(true);
    expect(state.strategies[strategy].pairs[0]).toBeDefined();
    expect(state.bindings[bindingKey(STRATEGY, 2, 1, 10)]).toBe(0);
    expect(pool.addressesSubscribed).toEqual(
      expect.arrayContaining([CLONE.toLowerCase(), strategy]),
    );
    // the first fetch named the book and the factories only; the clone and the strategy were fetched when created
    expect(asked[0]).toEqual([BOOK, BF, SF].map(a => a.toLowerCase()));
  });
});

describe('OloBook top pools without the event subscriber', () => {
  it('builds the state itself once, and counts pending flips as liquidity', async () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
    olo.now = () => 1_000;
    const { state, ctx } = hosted();
    takeAsk(state, ctx, 100_000_000); // 2,500 USDC waiting to flip into the bid
    // the pool tracker's service: no block manager, the subscriber never initialized
    expect(olo.eventPool.getStaleState()).toBeNull();
    const generate = jest
      .spyOn(olo.eventPool, 'generateState')
      .mockResolvedValue(state);
    (olo as any).decimals = { [WETH]: 18, [USDC]: 6 };

    await olo.updatePoolState();
    const [pools] = await Promise.all([
      olo.getTopPoolsForToken(WETH, 10),
      olo.getTopPoolsForToken(USDC, 10),
    ]);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(pools.length).toBe(1);
    expect(pools[0].poolIdentifier).toBe('olobook_2_1');
    // WETH -> USDC takes the bid: 1e18 resting at 2,000 plus the flip's
    // 1.25e18, 4,500 USDC (DummyDexHelper prices a token at 1 per unit)
    expect(pools[0].liquidityUSD).toBe(4_500);
    expect(pools[0].connectorTokens[0].address).toBe(USDC);
  });
});

describe('OloBook take plans with pending flips', () => {
  const now = 1_000;

  it('gives the resting order back when its flip leaves the list', () => {
    const { state, ctx } = hosted();
    takeAsk(state, ctx, 40_000_000); // the bid at 10 grows from 1e18 to 1.5e18
    const ver = state.markets[2].versions[1];
    const orders = consumedOrders(
      ver,
      false,
      pendingFlipOrders(state, 2, false, now, 4),
    );
    expect(orders).toHaveLength(1);
    expect(orders[0].flip).toBeDefined();
    // no flip allowed: the walk takes the bid as it rests, 1e18 at position 10
    const plan = planTake(orders, false, 10n ** 18n, 500, 4, 0);
    expect(plan.flips).toHaveLength(0);
    expect(plan.outcome.base).toBe(10n ** 18n);
    expect(plan.listed[0]).toMatchObject({ kind: 'pool', pos: 10 });
    expect(plan.listed[0].flip).toBeUndefined();
    // with the flip: 1.5e18 fills
    expect(
      planTake(orders, false, 15n * 10n ** 17n, 500, 4, 16).outcome.base,
    ).toBe(15n * 10n ** 17n);
  });

  it('prices only the first of two flips that would rest in one position', () => {
    const { state } = hosted();
    const strategy = STRATEGY.toLowerCase();
    state.strategies[strategy].pairs[1] = {
      ...state.strategies[strategy].pairs[0],
    };
    const order = {
      tick: BID_TICK,
      q: 10,
      open: 100_000_000n,
      filled: 0n,
      isBid: true,
      owner: CLONE.toLowerCase(),
    };
    const spy = jest
      .spyOn(flipModule, 'simulateFlip')
      .mockImplementation((_s, _a, _p, _n, _t, written) => {
        written?.set('1_20', order); // both land in position 20
        return {
          kind: 'move',
          bid: { pos: 20, order },
          rest: { pos: 20, isBid: true },
        };
      });
    try {
      const flips = pendingFlipOrders(state, 2, false, now, 4);
      expect(flips).toHaveLength(1);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('OloBook top pools by version', () => {
  it('lists each version that holds orders under its own identifier', async () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
    olo.now = () => 1_000;
    const { state } = hosted();
    // a version 2 (a fee change) holding one bid of 1e18 at 2,000
    const market = state.markets[2];
    market.versions[2] = {
      ...market.versions[1],
      version: 2,
      positions: {
        30: {
          tick: BID_TICK,
          q: 10,
          open: 100_000_000n,
          filled: 0n,
          isBid: true,
          owner: OWNER.toLowerCase(),
        },
      },
      slots: {},
    };
    market.currentVersion = 2;
    jest.spyOn(olo.eventPool, 'generateState').mockResolvedValue(state);
    (olo as any).decimals = { [WETH]: 18, [USDC]: 6 };
    await olo.updatePoolState();
    const pools = await olo.getTopPoolsForToken(WETH, 10);
    expect(pools.map(p => p.poolIdentifier).sort()).toEqual([
      'olobook_2_1',
      'olobook_2_2',
    ]);
    // version 1: its pair's resting bid alone (no flips in an older version)
    expect(
      pools.find(p => p.poolIdentifier === 'olobook_2_1')!.liquidityUSD,
    ).toBe(2_000);
    expect(
      pools.find(p => p.poolIdentifier === 'olobook_2_2')!.liquidityUSD,
    ).toBe(2_000);
  });
});

describe('OloBook prices that the kept take list serves', () => {
  it('prices an amount only the resting order fills at what the kept list gives it', async () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
    olo.now = () => 1_000;
    const { state, ctx } = hosted();
    // the resting bid in fine units: 5e9 wei at q 3
    state.markets[2].versions[1].positions[10] = {
      ...state.markets[2].versions[1].positions[10],
      q: 3,
      open: 5_000_000n,
    };
    takeAsk(state, ctx, 100_000_000); // the flip grows the bid to units of 1e10
    (olo.eventPool as any).setState(state, 100);
    const weth = { address: WETH, decimals: 18 };
    const usdc = { address: USDC, decimals: 6 };
    const p = (await olo.getPricesVolume(
      weth,
      usdc,
      [0n, 5n * 10n ** 9n, 10n ** 18n],
      SwapSide.SELL,
      100,
    ))![0];
    // 1e18 fills through the flip, and its list is the one kept
    expect(p.prices[2]).toBeGreaterThan(0n);
    expect(p.data.flips).toHaveLength(1);
    // 5e9 fills only the bid as it rests, which the kept list no longer names
    // as such (the flip coarsens it): no price
    expect(p.prices[1]).toBe(0n);
  });

  it('prices the unit at what the kept take list serves', async () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
    olo.now = () => 1_000;
    const { state, ctx } = hosted();
    state.markets[2].versions[1].positions[10] = {
      ...state.markets[2].versions[1].positions[10],
      q: 3,
      open: 5_000_000n,
    };
    takeAsk(state, ctx, 100_000_000);
    (olo.eventPool as any).setState(state, 100);
    const p = (await olo.getPricesVolume(
      { address: WETH, decimals: 18 },
      { address: USDC, decimals: 6 },
      [0n, 5n * 10n ** 9n],
      SwapSide.SELL,
      100,
    ))![0];
    // the kept list is 5e9's: the bid as it rests, no flip
    expect(p.prices[1]).toBeGreaterThan(0n);
    expect(p.data.flips).toBeUndefined();
    // one WETH fills only through the flip, which that list does not run
    expect(p.unit).toBe(0n);
  });
});

describe('OloBook calldata gas cost', () => {
  it('gives one cost per amount, as the gas cost is, and none where there is no price', async () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
    olo.now = () => 1_000;
    const { state, ctx } = hosted();
    takeAsk(state, ctx, 100_000_000);
    (olo.eventPool as any).setState(state, 100);
    const p = (await olo.getPricesVolume(
      { address: WETH, decimals: 18 },
      { address: USDC, decimals: 6 },
      [0n, 10n ** 18n, 3n * 10n ** 18n], // the last is past the book's depth
      SwapSide.SELL,
      100,
    ))![0];
    expect(p.prices.map(x => x > 0n)).toEqual([false, true, false]);
    const cost = olo.getCalldataGasCost(p) as number[];
    // the pricing helper adds the two by index on rollups
    expect(Array.isArray(p.gasCost)).toBe(true);
    expect(cost).toHaveLength((p.gasCost as number[]).length);
    expect(cost[0]).toBe(0);
    expect(cost[1]).toBeGreaterThan(0);
    expect(cost[2]).toBe(0);
  });
});

describe('OloBook top pools and tokens without decimals', () => {
  it('leaves out a market whose token has no readable decimals, and keeps the others', async () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
    olo.now = () => 1_000;
    const { state } = hosted();
    // anyone lists a market: WETH against a contract without decimals()
    const BAD = '0x8888888888888888888888888888888888888888';
    state.markets[3] = {
      ...state.markets[2],
      marketId: 3,
      quote: BAD,
      versions: {
        1: {
          ...state.markets[2].versions[1],
          positions: { ...state.markets[2].versions[1].positions },
        },
      },
    };
    jest.spyOn(olo.eventPool, 'generateState').mockResolvedValue(state);
    const asked: string[] = [];
    (dexHelper.multiWrapper as any).tryAggregate = async (
      _mandatory: boolean,
      calls: any[],
    ) =>
      calls.map(c => {
        asked.push(c.target);
        if (c.target === BAD) return { success: false };
        const hex = (n: number) => '0x' + n.toString(16).padStart(64, '0');
        return {
          success: true,
          returnData: c.decodeFunction(hex(c.target === WETH ? 18 : 6)),
        };
      });
    await olo.updatePoolState();
    const pools = await olo.getTopPoolsForToken(WETH, 10);
    expect(pools.map(p => p.poolIdentifier)).toEqual(['olobook_2_1']);
    // the unreadable token is remembered, not asked again
    await olo.getTopPoolsForToken(WETH, 10);
    expect(asked.filter(a => a === BAD)).toHaveLength(1);
  });
});

describe('OloBook take rebuilt only from a live state', () => {
  it('sends the priced list when the state held is lagging or invalid', async () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
    olo.now = () => 1_000;
    const router = new Interface(OloRouterABI);
    const priced = hosted();
    takeAsk(priced.state, priced.ctx, 100_000_000); // a pending flip into the bid
    (olo.eventPool as any).setState(priced.state, 100);
    const p = (await olo.getPricesVolume(
      { address: WETH, decimals: 18 },
      { address: USDC, decimals: 6 },
      [0n, 10n ** 18n],
      SwapSide.SELL,
      100,
    ))![0];
    expect(p.data.flips).toHaveLength(1);
    // the state this instance holds is then another book: no pending flip
    (olo.eventPool as any).setState(hosted().state, 101);
    const built = () =>
      router.parseTransaction({
        data: olo.getDexParam(
          WETH,
          USDC,
          String(10n ** 18n),
          '1',
          TAKER,
          p.data,
          SwapSide.SELL,
        ).exchangeData,
      }).name;
    // not following the chain: the priced list, with its flip
    expect(olo.eventPool.isTracking()).toBe(false);
    expect(built()).toBe('swapRoute');
    // following it: the take is planned again on the state held
    olo.eventPool.isTracking = () => true;
    expect(built()).toBe('swap');
    // invalid (a reorg not yet replayed): the priced list again
    olo.eventPool.invalidate();
    expect(built()).toBe('swapRoute');
  });
});

describe('OloBook depth behind many small orders', () => {
  it('prices past more small orders than a list names', async () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
    olo.now = () => 1_000;
    const { state } = hosted();
    // 100 bids of 1e9 wei, one tick better than the pair's bid of 1e18
    const positions = state.markets[2].versions[1].positions;
    for (let i = 0; i < 100; i++) {
      positions[100 + i] = {
        tick: BID_TICK + 1,
        q: 3,
        open: 1_000_000n,
        filled: 0n,
        isBid: true,
        owner: OWNER.toLowerCase(),
      };
    }
    (olo.eventPool as any).setState(state, 100);
    const p = (await olo.getPricesVolume(
      { address: WETH, decimals: 18 },
      { address: USDC, decimals: 6 },
      [0n, 10n ** 10n, 5n * 10n ** 17n],
      SwapSide.SELL,
      100,
    ))![0];
    // a small sell fills the small bids; half a WETH reaches the bid behind them
    expect(p.prices[1]).toBeGreaterThan(0n);
    expect(p.prices[2]).toBeGreaterThan(999_000_000n);
    // the list sent names at most 64 orders: a 3-byte head and 8 bytes each
    expect((p.data.list.length - 2) / 2).toBeLessThanOrEqual(3 + 64 * 8);
  });

  it('cuts the backups before it leaves out an order that fills', async () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
    olo.now = () => 1_000;
    const { state } = hosted();
    // 70 bids of 1e16 wei, one tick better than the pair's bid of 1e18
    const positions = state.markets[2].versions[1].positions;
    for (let i = 0; i < 70; i++) {
      positions[100 + i] = {
        tick: BID_TICK + 1,
        q: 10,
        open: 1_000_000n,
        filled: 0n,
        isBid: true,
        owner: OWNER.toLowerCase(),
      };
    }
    (olo.eventPool as any).setState(state, 100);
    // 0.62 WETH fills 62 of them: with four backups the list would name 66
    const p = (await olo.getPricesVolume(
      { address: WETH, decimals: 18 },
      { address: USDC, decimals: 6 },
      [0n, 62n * 10n ** 16n],
      SwapSide.SELL,
      100,
    ))![0];
    // priced at the better tick, not at the bid behind (1,240 USDC less the fee)
    expect(p.prices[1]).toBeGreaterThan(1_239_380_000n);
    // 62 orders that fill and two backups
    expect((p.data.list.length - 2) / 2).toBe(3 + 64 * 8);
  });
});

describe('OloBook pairs still in an older market version', () => {
  it('prices a moved leg in the current version only', async () => {
    const dexHelper = new DummyDexHelper(Network.MAINNET);
    const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
    olo.now = () => 1_000;
    const { state, ctx } = hosted();
    takeAsk(state, ctx, 40_000_000); // 0.4e18 of the ask sold: 1,000 USDC to flip
    // a fee change: version 2 (300 ppm); the pair stays in version 1
    const C2 =
      (C1 & ~(0xffffn << 188n) & ~(0xffffn << 208n)) |
      (300n << 188n) |
      (2n << 208n);
    applyLog(state, book('MarketConfigSet', [2, 2, C2], true), ctx);
    (olo.eventPool as any).setState(state, 100);
    const weth = { address: WETH, decimals: 18 };
    const usdc = { address: USDC, decimals: 6 };
    const prices = (await olo.getPricesVolume(
      weth,
      usdc,
      [0n, 10n ** 18n],
      SwapSide.SELL,
      100,
    ))!;
    // the bid is offered once: in version 2, where the flip rests it (1e18 and
    // the 0.5e18 its proceeds buy), not also as it rests in version 1
    expect(prices.map(p => p.poolIdentifiers![0])).toEqual(['olobook_2_2']);
    expect(prices[0].data.flips).toHaveLength(1);
    expect(
      await olo.getPoolIdentifiers(weth, usdc, SwapSide.SELL, 100),
    ).toEqual(['olobook_2_2']);
    // the ask's open 0.6e18 moves too but does not grow: it stays offered in
    // version 1, and only there
    const buys = (await olo.getPricesVolume(
      usdc,
      weth,
      [0n, 100_000_000n],
      SwapSide.SELL,
      100,
    ))!;
    expect(buys.map(p => p.poolIdentifiers![0])).toEqual(['olobook_2_1']);
  });
});

describe('OloBook event pool: a clone created in an update of several blocks', () => {
  /** A chain where blocks 5 to 7 create a clone and its strategy, host a pair and pause the clone. */
  async function scene(managerLatest: number) {
    const { OloBookEventPool } = await import('./olo-book-pool');
    const hashOf = (n: number) => '0x' + n.toString(16).padStart(64, '0');
    const at = (l: Log, blockNumber: number): Log => ({
      ...l,
      blockNumber,
      blockHash: hashOf(blockNumber),
    });
    const leg = (tick: number, isBid: boolean, pos: number) =>
      packed({ tick, isBid, q: 10, amount: 10n ** 18n, pos });
    // block 5: the clone and its strategy are created
    const created = [
      at(
        log(
          SF,
          strategyFactoryIface,
          'StrategyCreated',
          [OWNER, CLONE, STRATEGY],
          true,
        ),
        5,
      ),
      at(log(BF, brokerFactoryIface, 'BrokerCreated', [OWNER, CLONE]), 5),
    ];
    const theirs5 = [
      at(
        log(CLONE, brokerIface, 'DelegateAdded', [
          STRATEGY,
          seat(FAR, 15, true),
        ]),
        5,
      ),
      at(log(STRATEGY, strategyIface, 'PolicySet', [[true, 0n]]), 5),
    ];
    // block 6: the pair is hosted (the book's logs, then the strategy's)
    const placed = [
      at(book('Placed', [CLONE, leg(BID_TICK, true, 10)], true), 6),
      at(book('Placed', [CLONE, leg(ASK_TICK, false, 11)]), 6),
    ];
    const pairSet = at(
      log(STRATEGY, strategyIface, 'PairSet', [0, pairWord(10, 11)]),
      6,
    );
    // block 7: the clone is paused; the update has no other log of that block
    const paused = at(log(CLONE, brokerIface, 'PausedSet', [true], true), 7);
    const chain = [...created, ...theirs5, ...placed, pairSet, paused];

    const quiet = { info() {}, warn() {}, error() {}, debug() {} };
    const helper: any = {
      getLogger: () => quiet,
      config: { isSlave: false, data: { network: 1 } },
      blockManager: {
        getLatestBlockNumber: () => managerLatest,
        subscribeToLogs() {},
      },
      provider: {
        send: async (_: string, args: any[]) => {
          const want = (args[0].address as string[]).map(a => a.toLowerCase());
          const from = Number(args[0].fromBlock);
          const to = Number(args[0].toBlock);
          return chain
            .filter(
              l =>
                want.includes(l.address.toLowerCase()) &&
                l.blockNumber >= from &&
                l.blockNumber <= to,
            )
            .map(l => ({
              ...l,
              blockNumber: '0x' + l.blockNumber.toString(16),
              logIndex: '0x' + l.logIndex.toString(16),
            }));
        },
      },
    };
    const pool = new OloBookEventPool('OloBook', 1, helper, quiet as any, {
      book: BOOK,
      router: OWNER,
      startBlock: 1,
      logsBlockRange: 10,
      brokerFactory: BF,
      flipStrategyFactory: SF,
    });
    const listed = emptyState();
    applyLog(
      listed,
      book('MarketListed', [2, WETH, USDC, C1], true),
      new ReduceContext({
        book: BOOK,
        brokerFactory: BF,
        flipStrategyFactory: SF,
      }),
    );
    pool.setState(listed, 4);

    const headers = (...blocks: number[]) =>
      Object.fromEntries(
        blocks.map(n => [n, { number: n, hash: hashOf(n) }]),
      ) as any;
    return { pool, chain, created, placed, headers };
  }
  const strategy = STRATEGY.toLowerCase();

  it("applies the clone's and the strategy's logs of the update's later blocks", async () => {
    // the block manager has fetched the update's logs but not applied them
    const { pool, created, placed, headers } = await scene(4);
    // one update of blocks 5 to 7, with the logs of the addresses subscribed
    // when it was fetched: the book and the factories
    await pool.update([...created, ...placed], headers(5, 6, 7));

    const state = pool.getStaleState()!;
    expect(state.clones[CLONE.toLowerCase()].seats[strategy].actions).toBe(15);
    expect(state.strategies[strategy].enabled).toBe(true);
    // block 6: the strategy's PairSet, which the update did not carry
    expect(state.strategies[strategy].pairs[0]).toBeDefined();
    expect(state.bindings[bindingKey(STRATEGY, 2, 1, 10)]).toBe(0);
    // block 7: the clone's pause, in a block the update has no log of
    expect(state.clones[CLONE.toLowerCase()].paused).toBe(true);
    expect(pool.getStateBlockNumber()).toBe(7);
  });

  it('keeps each earlier block of logs fetched ahead as a state of its own', async () => {
    const { pool, created, placed, headers } = await scene(4);
    // the update has a log of block 8, and none of block 7 (the clone's pause)
    const other = {
      ...book(
        'Placed',
        [
          OWNER,
          packed({
            tick: BID_TICK,
            isBid: true,
            q: 10,
            amount: 10n ** 18n,
            pos: 50,
          }),
        ],
        true,
      ),
      blockNumber: 8,
    };
    await pool.update([...created, ...placed, other], headers(5, 6, 7, 8));
    expect(pool.getStateBlockNumber()).toBe(8);
    expect(pool.getStaleState()!.clones[CLONE.toLowerCase()].paused).toBe(true);
    // block 8 is reorged out: the state of block 7 still holds the pause
    pool.invalidate();
    pool.rollback(7);
    expect(pool.getStateBlockNumber()).toBe(7);
    const state = pool.getStaleState()!;
    expect(state.clones[CLONE.toLowerCase()].paused).toBe(true);
    expect(state.markets[2].versions[1].positions[50]).toBeUndefined();
  });

  it('drops the logs fetched ahead of blocks a reorg removes', async () => {
    // the block manager is at block 7 when the update of block 5 is applied
    const { pool, chain, created, placed, headers } = await scene(7);
    await pool.update([...created], headers(5));
    expect(pool.getStaleState()!.strategies[strategy].pairs[0]).toBeUndefined();
    // blocks 6 and 7 are reorged out: the new block 6 hosts no pair, and the
    // clone is not paused
    pool.rollback(5);
    chain.splice(0, chain.length);
    await pool.update([...placed], headers(6));
    const state = pool.getStaleState()!;
    expect(state.strategies[strategy].pairs[0]).toBeUndefined();
    expect(state.clones[CLONE.toLowerCase()].paused).toBe(false);
  });
});
