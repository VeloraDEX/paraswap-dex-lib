// Offline unit tests of OloBook's arithmetic, held to the worked examples of the
// public specification (limitorder-org/v1-periphery: docs/OLO_INDEXING.md,
// sections 1.2 and 6, and docs/OLO_ROUTER.md, "How an SDK builds a swap").
import {
  priceOf,
  quoteDown,
  simulateTake,
  toUnits,
  TakeRefusal,
  WalkEntry,
  WalkOrder,
} from './math';

const entry = (order: WalkOrder, entryTick = order.tick): WalkEntry => ({
  order,
  entryTick,
});

// A 6/6-decimal market at 50 ppm: an ask and a bid of 5e12 base wei, q 4.
const ask: WalkOrder = {
  tick: 34_334_567,
  q: 4,
  open: 500_000_000n,
  isBid: false,
};
const bid: WalkOrder = {
  tick: 34_334_467,
  q: 4,
  open: 500_000_000n,
  isBid: true,
};
const fine: WalkOrder = { tick: 34_334_568, q: 0, open: 5_000n, isBid: false };

const take = (
  buy: boolean,
  amount: bigint,
  quoteMode: boolean,
  entries: WalkEntry[],
  feePpm = 50,
) => simulateTake({ buy, amount, quoteMode, feePpm }, entries);

describe('OloBook math', () => {
  it('prices the grid', () => {
    expect(priceOf(26_250_000)).toEqual({ mantissa: 250_000n, decade: 29n });
    expect(priceOf(899_999)).toEqual({ mantissa: 999_999n, decade: 0n });
    expect(priceOf(900_000)).toEqual({ mantissa: 100_000n, decade: 1n });
    // a bid of 1.23456789e18 at tick 26,234,567 refunds 2,895,888,862 (section 1.2)
    expect(quoteDown(1_234_567_890_000_000_000n, 26_234_567)).toBe(
      2_895_888_862n,
    );
  });

  it('stores amounts as units x 10^q (section 1.2 table)', () => {
    const cases: [bigint, number, bigint][] = [
      [1_111_000_000_000_000_000n, 10, 111_100_000n],
      [1_123_456_789_123_456_789n, 10, 112_345_678n],
      [10_000_000_000_000_000_000n, 10, 1_000_000_000n],
      [400_000_000_000_000n, 6, 400_000_000n],
      [500_000_000n, 0, 500_000_000n],
      [2_000_000_000n, 1, 200_000_000n],
      [(1n << 30n) - 1n, 0, 1_073_741_823n],
      [1n << 30n, 1, 107_374_182n],
    ];
    for (const [amount, q, units] of cases) {
      expect(toUnits(amount)).toEqual({ units, q });
    }
  });

  it('walks a base-mode sell (section 6, worked)', () => {
    const r = take(false, 1_111_000n, false, [entry(bid)]);
    expect([r.base, r.quote, r.fee, r.quoteAmount]).toEqual([
      1_110_000n,
      2_602_583n,
      131n,
      2_602_452n,
    ]);
  });

  it('walks a base-mode buy', () => {
    expect(take(true, 1_111_000n, false, [entry(ask)]).quoteAmount).toBe(
      2_603_825n,
    );
    const r = take(true, 1_120_000n, false, [entry(ask)]);
    expect([r.base, r.quoteAmount]).toEqual([1_120_000n, 2_627_283n]);
  });

  it('walks a quote-mode buy and sell', () => {
    let r = take(true, 1_111_000n, true, [entry(ask)]);
    expect([r.base, r.quoteAmount]).toEqual([470_000n, 1_102_521n]);
    r = take(false, 1_111_000n, true, [entry(bid)]);
    expect([r.base, r.quoteAmount]).toEqual([470_000n, 1_101_938n]);
    r = take(false, 1_125_386n, true, [entry(bid)]);
    expect([r.base, r.quoteAmount]).toEqual([480_000n, 1_125_384n]);
  });

  it('absorbs a residual in a finer order', () => {
    let r = take(true, 1_111_000n, false, [entry(ask), entry(fine)]);
    expect([r.base, r.quoteAmount]).toEqual([1_111_000n, 2_606_171n]);
    r = take(true, 1_111_000n, true, [entry(ask), entry(fine)]);
    expect([r.base, r.quoteAmount]).toEqual([473_614n, 1_110_999n]);
  });

  it('skips orders worse than their entry, empty, or on the taker side', () => {
    const r = take(true, 1_111_000n, false, [
      entry(ask, ask.tick - 1), // repriced worse than seen
      { order: undefined, entryTick: 0xffffffff },
      entry(bid, 0xffffffff), // the taker's own side
      entry(fine),
    ]);
    expect(r.base).toBe(5_000n);
    expect(r.fills.map(f => f.index)).toEqual([3]);
  });

  it('stops reading entries once a base-mode amount is filled', () => {
    const r = take(true, 10_000n, false, [entry(ask), entry(fine)]);
    expect(r.read).toBe(1);
    expect(take(true, 10_000n, true, [entry(ask), entry(fine)]).read).toBe(2);
  });

  it('refuses a sell whose fee is not below its quote', () => {
    expect(() =>
      take(false, 1n, false, [entry({ ...bid, q: 0 })], 1_000_000),
    ).toThrow(TakeRefusal);
  });

  it('fills nothing from an empty list', () => {
    expect(take(true, 1n, false, []).quoteAmount).toBe(0n);
  });
});
