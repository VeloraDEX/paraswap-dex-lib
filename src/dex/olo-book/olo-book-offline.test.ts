// Offline tests (no RPC): the reducer on synthetic book logs, the take list's
// encoding, pricing over a known book and the calldata getDexParam builds.
// Words and layouts: limitorder-org/v1-periphery, docs/OLO_INDEXING.md and
// docs/OLO_ROUTER.md.
process.env.HTTP_PROVIDER_1 =
  process.env.HTTP_PROVIDER_1 || 'http://127.0.0.1:1';

import { Interface } from '@ethersproject/abi';
import { DummyDexHelper } from '../../dex-helper/index';
import { Network, SwapSide } from '../../constants';
import { Log, Token } from '../../types';
import { OloBook } from './olo-book';
import {
  applyLog as applyLogTo,
  ReduceContext,
  emptyState,
  oloBookIface,
  OloStateError,
  subOrder,
  tagCarried,
  keyOf,
} from './book-state';
import { consumedOrders, encodeTakeList, planTake } from './take-list';
import { PoolState } from './types';
import OloRouterABI from '../../abi/olo-book/OloRouter.json';

const BOOK = '0xBF6fF6396D192a8e34F986203E745A95CF34b780';
const ctx = () =>
  new ReduceContext({
    book: BOOK,
    brokerFactory: '0x2222222222222222222222222222222222222222',
    flipStrategyFactory: '0x3333333333333333333333333333333333333333',
  });
const applyLog = (state: PoolState, l: Log) => applyLogTo(state, l, ctx());
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const MAKER = '0x1111111111111111111111111111111111111111';

// C: baseId 1 | quoteId 2 | spacing 1 | fee | version | marketId 2 (section 1.1)
const config = (version: number, feePpm: number) =>
  1n |
  (2n << 32n) |
  (1n << 64n) |
  (BigInt(feePpm) << 188n) |
  (BigInt(version) << 208n) |
  (2n << 224n);

let logIndex = 0;
function log(name: string, args: any[]): Log {
  const ev = oloBookIface.getEvent(name);
  const { topics, data } = oloBookIface.encodeEventLog(ev, args);
  return {
    address: BOOK,
    topics,
    data,
    blockNumber: 1,
    logIndex: logIndex++,
    transactionHash: '0x' + '00'.repeat(32),
  } as any;
}

// The maker events' packed word (section 4.1).
const makerPacked = (o: {
  tick: number;
  isBid: boolean;
  q: number;
  amount: bigint;
  pos: number;
  version: number;
}) =>
  BigInt(o.tick) |
  (BigInt(o.isBid) << 26n) |
  (BigInt(o.q) << 27n) |
  (o.amount << 32n) |
  (BigInt(o.pos) << 144n) |
  (BigInt(o.version) << 176n) |
  (2n << 192n);

// A main word with sub-orders (tick, q, units, isBid) at indices 0.. (section 2).
const mainWord = (subs: [number, number, bigint, boolean][]) => {
  let w = 2n; // USED
  subs.forEach(([tick, q, units, isBid], i) => {
    w |=
      (BigInt(tick) | (BigInt(q) << 26n) | (units << 31n)) <<
      BigInt(2 + 61 * i);
    if (isBid) w |= 1n << BigInt(246 + i);
  });
  return w;
};

const hex = (v: bigint | number, bytes: number) =>
  v.toString(16).padStart(bytes * 2, '0');

// ETH/USDC-like ticks: P = 2.5e-9 at 26,250,000 (section 1.2).
const ASK_TICK = 26_250_000;
const BID_TICK = 26_249_000;

function bookAfterScenario(): PoolState {
  const state = emptyState();
  const apply = (l: Log) => applyLog(state, l);
  apply(log('MarketListed', [2, WETH, USDC, config(1, 500)]));
  // pool ask: 1e19 at q 10, position 7 (the spec's example word)
  const placed = makerPacked({
    tick: ASK_TICK,
    isBid: false,
    q: 10,
    amount: 10n ** 19n,
    pos: 7,
    version: 1,
  });
  expect('0x' + hex(placed, 32)).toBe(
    '0x00000000000000020001000000070000000000008ac7230489e8000051908b10',
  );
  apply(log('Placed', [MAKER, placed]));
  // a batch slot: an ask at 26,250,100 (q 12, 500 units) and a bid
  const word = mainWord([
    [26_250_100, 12, 500n, false],
    [BID_TICK, 12, 300n, true],
  ]);
  apply(
    log('BatchUpdated', [
      MAKER,
      (3n << 8n) | (5n << 128n) | (1n << 144n) | (2n << 160n),
      word,
      0n,
    ]),
  );
  // a buy takes 0.4e19 of the pool ask and 100 units of the slot's ask
  const fills =
    '0x' +
    '00' +
    hex(9, 3) +
    hex(7, 4) +
    hex(10, 1) +
    hex(400_000_000n, 4) +
    '01' +
    hex(29, 3) +
    MAKER.slice(2) +
    hex(5, 2) +
    '01' +
    '00' +
    hex(12, 1) +
    hex(100, 4);
  apply(
    log('Take', [
      (2n << 16n) | 1n,
      MAKER,
      1n | (2n << 8n),
      4n * 10n ** 18n + 100n * 10n ** 12n,
      0n,
      0n,
      fills,
    ]),
  );
  // a stream: PLACE a bid at position 9, MODIFY it, PLACE an ask at 10, CANCEL it
  const K = keyOf(config(1, 500));
  const ops =
    '0x01' +
    hex(K, 32) +
    '01' +
    '00' +
    hex(BID_TICK - 1000, 4) +
    '01' +
    hex(3n * 10n ** 18n, 14) +
    hex(9, 4) +
    '04' +
    '00' +
    hex(9, 4) +
    hex(BID_TICK - 500, 4) +
    hex(2n * 10n ** 18n, 14) +
    '01' +
    '00' +
    hex(ASK_TICK + 5, 4) +
    '00' +
    hex(10n ** 18n, 14) +
    hex(10, 4) +
    '02' +
    '00' +
    hex(10, 4);
  apply(log('Ops', [MAKER, ops]));
  return state;
}

describe('OloBook reducer', () => {
  it('follows pool orders, batch slots, takes and streams', () => {
    const state = bookAfterScenario();
    const ver = state.markets[2].versions[1];
    expect(state.markets[2].base).toBe(WETH);
    expect(ver.feePpm).toBe(500);
    expect(ver.positions[7]).toEqual({
      tick: ASK_TICK,
      q: 10,
      open: 600_000_000n,
      isBid: false,
      filled: 400_000_000n,
      owner: MAKER,
    });
    expect(subOrder(ver.slots[`${MAKER}_5`], 0)!.open).toBe(400n);
    expect(subOrder(ver.slots[`${MAKER}_5`], 1)!.isBid).toBe(true);
    // the stream's bid, modified: its side kept, its amount stored by toUnits
    expect(ver.positions[9]).toEqual({
      tick: BID_TICK - 500,
      q: 10,
      open: 200_000_000n,
      isBid: true,
      filled: 0n,
      owner: MAKER,
    });
    expect(ver.positions[10]).toBeUndefined();
  });

  it('keeps an older version and its orders after a fee change', () => {
    const state = bookAfterScenario();
    applyLog(state, log('MarketConfigSet', [2, 2, config(2, 300)]));
    expect(state.markets[2].currentVersion).toBe(2);
    expect(state.markets[2].versions[1].positions[7]).toBeDefined();
    expect(state.markets[2].versions[2].feePpm).toBe(300);
  });

  it('keeps a filled order until its claim', () => {
    const state = bookAfterScenario();
    const take = (units: number) =>
      log('Take', [
        (2n << 16n) | 1n,
        MAKER,
        1n | (1n << 8n),
        BigInt(units) * 10n ** 10n,
        0n,
        0n,
        '0x00' + hex(9, 3) + hex(7, 4) + hex(10, 1) + hex(units, 4),
      ]);
    applyLog(state, take(600_000_000));
    expect(state.markets[2].versions[1].positions[7].open).toBe(0n);
    applyLog(
      state,
      log('Claimed', [
        MAKER,
        makerPacked({
          tick: ASK_TICK,
          isBid: false,
          q: 10,
          amount: 10n ** 19n,
          pos: 7,
          version: 1,
        }),
        0n,
      ]),
    );
    expect(state.markets[2].versions[1].positions[7]).toBeUndefined();
  });

  it('refuses a take of an order it does not hold', () => {
    const state = bookAfterScenario();
    expect(() =>
      applyLog(
        state,
        log('Take', [
          (2n << 16n) | 1n,
          MAKER,
          1n | (1n << 8n),
          10n ** 10n,
          0n,
          0n,
          '0x00' + hex(9, 3) + hex(8, 4) + hex(10, 1) + hex(1, 4),
        ]),
      ),
    ).toThrow(OloStateError);
  });
});

describe('OloBook take list', () => {
  it('lists the consumed side best first and encodes it (section 3.1)', () => {
    const ver = bookAfterScenario().markets[2].versions[1];
    const asks = consumedOrders(ver, true);
    expect(asks.map(o => o.order.tick)).toEqual([ASK_TICK, 26_250_100]);
    const bids = consumedOrders(ver, false);
    expect(bids.map(o => o.order.tick)).toEqual([BID_TICK, BID_TICK - 500]);
    expect(encodeTakeList(asks).list).toBe(
      '0x' +
        '00' +
        hex(8, 2) +
        hex(7, 4) +
        hex(ASK_TICK, 4) +
        '01' +
        hex(27, 2) +
        MAKER.slice(2) +
        hex(5, 2) +
        '01' +
        hex(26_250_100, 4),
    );
  });

  it('lists the orders a take fills and backups after them', () => {
    const ver = bookAfterScenario().markets[2].versions[1];
    const bids = consumedOrders(ver, false);
    // the slot's bid (3e14) then the pool bid: both fill 1e18
    const plan = planTake(bids, false, 10n ** 18n, 500, 0);
    expect(plan.listed.length).toBe(2);
    expect(plan.outcome.base).toBe(10n ** 18n);
    expect(planTake(bids, false, 3n * 10n ** 14n, 500, 0).listed.length).toBe(
      1,
    );
    expect(planTake(bids, false, 3n * 10n ** 14n, 500, 4).listed.length).toBe(
      2,
    );
  });
});

describe('OloBook pricing and calldata', () => {
  const dexHelper = new DummyDexHelper(Network.MAINNET);
  const olo = new OloBook(Network.MAINNET, 'OloBook', dexHelper);
  const weth: Token = { address: WETH, decimals: 18 };
  const usdc: Token = { address: USDC, decimals: 6 };
  const router = new Interface(OloRouterABI);

  beforeAll(() => {
    (olo.eventPool as any).setState(bookAfterScenario(), 100);
  });

  it('prices a sell into the bids', async () => {
    const ids = await olo.getPoolIdentifiers(weth, usdc, SwapSide.SELL, 100);
    expect(ids).toEqual(['olobook_2_1']);
    const amounts = [0n, 10n ** 18n, 15n * 10n ** 17n, 100n * 10n ** 18n];
    const prices = (await olo.getPricesVolume(
      weth,
      usdc,
      amounts,
      SwapSide.SELL,
      100,
    ))!;
    expect(prices.length).toBe(1);
    const p = prices[0];
    // 3e14 at P 2.49e-9 and 9.997e17 at P 2.485e-9: an exact quote of
    // 2,485,001,500, its 500 ppm fee rounded up, 1,242,501
    expect(p.prices[1]).toBe(2_485_001_500n - 1_242_501n);
    expect(p.prices[2]).toBeGreaterThan(p.prices[1]);
    expect(p.prices[3]).toBe(0n); // past the book's depth
    expect(p.data.buy).toBe(false);
    expect(
      await olo.getPricesVolume(weth, usdc, amounts, SwapSide.BUY, 100),
    ).toBeNull();
  });

  it('builds a router swap whose amount the executor can insert', async () => {
    const prices = (await olo.getPricesVolume(
      usdc,
      weth,
      [0n, 1_000_000_000n],
      SwapSide.SELL,
      100,
    ))!;
    const data = prices[0].data;
    expect(data.buy).toBe(true);
    const recipient = '0x2222222222222222222222222222222222222222';
    const param = olo.getDexParam(
      USDC,
      WETH,
      '1000000000',
      '1',
      recipient,
      data,
      SwapSide.SELL,
    );
    expect(param.targetExchange.toLowerCase()).toBe(
      '0x7d15464853d6c4f3f26ce7282e1e6ee43d0ac21e',
    );
    expect(param.dexFuncHasRecipient).toBe(true);
    const [c, take, amounts, dest, list] = router.decodeFunctionData(
      'swap',
      param.exchangeData,
    );
    expect(c.toBigInt()).toBe(config(1, 500));
    // a buy in quote mode, the auto amount, no tag
    expect(take.toBigInt()).toBe(1n | (2n << 113n));
    expect(amounts.toBigInt()).toBe(1_000_000_000n);
    expect(BigInt(dest.toString()) & ((1n << 160n) - 1n)).toBe(
      BigInt(recipient),
    );
    expect(list).toBe(data.list);
    // the word at insertFromAmountPos is `amounts`, the amount the executor overwrites
    const at = param.insertFromAmountPos!;
    expect(
      BigInt('0x' + param.exchangeData.slice(2 + 2 * at, 2 + 2 * (at + 32))),
    ).toBe(1_000_000_000n);
    // the router's tag for the version: the tag the book reads in bits 206-255
    expect(tagCarried(config(1, 500))).toBe(
      ((500n << 14n) | (1n << 34n)) << 206n,
    );
    expect(() =>
      olo.getDexParam(USDC, WETH, '1', '1', recipient, data, SwapSide.BUY),
    ).toThrow();
  });
});
