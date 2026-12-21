// OloBook's integer arithmetic, as the book runs it.
//
// Specification: limitorder-org/v1-periphery, docs/OLO_INDEXING.md (the grid and
// units: section 1.2; a take's walk, its exact sum and its rounding: section 3;
// the take list: section 3.1). Every amount is an exact integer (bigint); there
// is no floating point anywhere in a price or an amount.

/** Steps in one decade of the price grid. */
export const DECADE_STEPS = 900_000;
/** The decade at which a mantissa is quote wei. */
const UNIT_DECADE = 43n;
const PPM = 1_000_000n;
/** A take's exact sum reverts AmountOverflow when it would reach 2^235. */
const SUM_LIMIT = 1n << 235n;
/** A quote budget's whole part past 2^126 reverts AmountOverflow. */
const BUDGET_LIMIT = 1n << 126n;
/** Every amount a take carries is below 2^112. */
export const AMOUNT_LIMIT = 1n << 112n;

const POW10: bigint[] = [];
for (let i = 0n, p = 1n; i <= 80n; i++, p *= 10n) POW10.push(p);

export function pow10(e: bigint | number): bigint {
  const i = Number(e);
  if (i < 0 || i >= POW10.length) throw new Error(`pow10(${i})`);
  return POW10[i];
}

/** P(t) = (100,000 + j) x 10^(d - 43) quote wei per base wei, t = d x 900,000 + j. */
export function priceOf(tick: number): { mantissa: bigint; decade: bigint } {
  const d = Math.floor(tick / DECADE_STEPS);
  const j = tick - d * DECADE_STEPS;
  return { mantissa: BigInt(100_000 + j), decade: BigInt(d) };
}

/** `toUnits`: an amount stored as units x 10^q with units < 2^30 (section 1.2). */
export function toUnits(amount: bigint): { units: bigint; q: number } {
  let units = amount;
  let q = 0;
  if (units < 1n << 30n) return { units, q };
  while (units >= (1n << 30n) * 10_000n) {
    units /= 10_000n;
    q += 4;
  }
  while (units >= 1n << 30n) {
    units /= 10n;
    q += 1;
  }
  return { units, q };
}

/** `quoteDown(a, t)`: floor(a x P(t)). */
export function quoteDown(amount: bigint, tick: number): bigint {
  const { mantissa, decade } = priceOf(tick);
  return decade >= UNIT_DECADE
    ? amount * mantissa * pow10(decade - UNIT_DECADE)
    : (amount * mantissa) / pow10(UNIT_DECADE - decade);
}

export type TakeRefusalReason =
  | 'AmountOverflow'
  | 'SellBelowFee'
  | 'FokNotFilled'
  | 'ZeroSize';

export class TakeRefusal extends Error {
  constructor(readonly reason: TakeRefusalReason) {
    super(`OloBook take refused: ${reason}`);
  }
}

/** One order as a take list names it, with the state the walk reads. */
export type WalkOrder = {
  /** The order's own tick (the entry's tick is the taker's bound). */
  tick: number;
  q: number;
  /** Open units (of 10^q base wei). */
  open: bigint;
  isBid: boolean;
};

export type WalkEntry = {
  /** The taker's bound for this entry: the most a buy pays, the least a sell receives. */
  entryTick: number;
  /** The order the entry names, or undefined when the position or sub-order is empty. */
  order: WalkOrder | undefined;
};

export type WalkFill = { index: number; units: bigint };

export type TakeOutcome = {
  /** The base filled (`baseAmount`). */
  base: bigint;
  /** The exact quote rounded once (up a buy, down a sell), before the fee. */
  quote: bigint;
  fee: bigint;
  /** What a buy pays (quote + fee) or a sell receives (quote - fee). */
  quoteAmount: bigint;
  /** The entries that filled, in walk order. */
  fills: WalkFill[];
  /** How many entries the walk read (for gas). */
  read: number;
};

export type TakeParams = {
  /** A buy takes asks and pays quote; a sell takes bids and pays base. */
  buy: boolean;
  /** Base wei in base mode, quote wei in quote mode. */
  amount: bigint;
  quoteMode: boolean;
  feePpm: number;
  fok?: boolean;
  maxLeft?: bigint;
};

/**
 * The book's take walk over a list of entries (section 3, base and quote mode;
 * the exact sum aligned at its lowest decade, one rounding at the end). The
 * entries are read in order; an entry whose order is empty, on the taker's own
 * side or worse than the entry's tick is skipped. The orders are not changed:
 * callers that name one order twice pass its state as the earlier entry left it.
 */
export function simulateTake(p: TakeParams, entries: WalkEntry[]): TakeOutcome {
  if (p.amount === 0n) throw new TakeRefusal('ZeroSize');
  const w = new Walk(p);
  let read = 0;
  for (let i = 0; i < entries.length; i++) {
    if (!p.quoteMode && w.remaining === 0n) break;
    read++;
    const { order, entryTick } = entries[i];
    if (!order) continue;
    const units = w.reach(order, entryTick);
    if (units !== 0n) w.fills.push({ index: i, units });
  }
  return w.finish(read);
}

class Walk {
  remaining: bigint;
  filled = 0n;
  sum = 0n;
  low = 0n;
  cap = 0n;
  fills: WalkFill[] = [];
  private readonly fee: bigint;

  constructor(private readonly p: TakeParams) {
    this.remaining = p.quoteMode ? -1n : p.amount; // -1: no base cap
    this.fee = BigInt(p.feePpm);
  }

  reach(order: WalkOrder, entryTick: number): bigint {
    const worse = this.p.buy ? order.tick > entryTick : order.tick < entryTick;
    if (order.open === 0n || order.isBid === this.p.buy || worse) return 0n;
    const unit = pow10(order.q);
    let x: bigint;
    if (this.p.quoteMode) {
      x = this.affordable(order.open, unit, order.tick);
    } else {
      x = this.remaining / unit;
      if (x > order.open) x = order.open;
    }
    if (x === 0n) return 0n;
    this.absorb(x, unit, order.tick);
    return x;
  }

  private absorb(x: bigint, unit: bigint, tick: number) {
    const amount = x * unit;
    this.filled += amount;
    if (!this.p.quoteMode) this.remaining -= amount;
    const { mantissa, decade } = priceOf(tick);
    if (this.sum !== 0n && decade === this.low) {
      this.sum += amount * mantissa;
    } else {
      this.accrue(amount, mantissa, decade);
    }
  }

  // `_accrue`: a fill added to the sum when its decade is not the sum's.
  private accrue(amount: bigint, mantissa: bigint, decade: bigint) {
    const v = amount * mantissa;
    if (this.sum === 0n) {
      this.sum = v;
      this.low = decade;
      return;
    }
    if (decade > this.low) {
      const f = pow10(decade - this.low);
      if (v > SUM_LIMIT / f) throw new TakeRefusal('AmountOverflow');
      this.sum += v * f;
    } else {
      const f = pow10(this.low - decade);
      if (this.sum > SUM_LIMIT / f) throw new TakeRefusal('AmountOverflow');
      this.sum = this.sum * f + v;
      this.low = decade;
    }
    if (this.sum >= SUM_LIMIT) throw new TakeRefusal('AmountOverflow');
  }

  // `_quoteBudget`: Q* = n / y.
  private budget(): [bigint, bigint] {
    const { amount, buy } = this.p;
    if (!buy) {
      const rest = PPM - this.fee;
      return [amount * PPM, rest === 0n ? 1n : rest];
    }
    if (this.fee === 0n) return [amount, 1n];
    const n1 = (amount * PPM) / (PPM + this.fee);
    const n2 = (amount - n1 - 1n) * PPM;
    return n1 * this.fee >= n2 ? [n1, 1n] : [n2, this.fee];
  }

  // `_quoteCap`: the most the sum may reach, aligned at `decade`.
  private capAt(decade: bigint): bigint {
    const [n, y] = this.budget();
    const whole = n / y;
    if (whole > BUDGET_LIMIT) throw new TakeRefusal('AmountOverflow');
    if (decade >= UNIT_DECADE) return whole / pow10(decade - UNIT_DECADE);
    const k = pow10(UNIT_DECADE - decade);
    return whole * k + ((n % y) * k) / y;
  }

  // `_affordable`: the most of `open` units the budget still affords.
  private affordable(open: bigint, unit: bigint, tick: number): bigint {
    const { mantissa, decade } = priceOf(tick);
    const perUnit = unit * mantissa;
    let room: bigint;
    if (this.sum !== 0n && decade >= this.low) {
      const left = this.cap - this.sum;
      room = left <= 0n ? 0n : left / perUnit / pow10(decade - this.low);
    } else {
      let scaled = 0n;
      if (this.sum !== 0n) {
        const f = pow10(this.low - decade);
        if (this.sum > SUM_LIMIT / f) throw new TakeRefusal('AmountOverflow');
        scaled = this.sum * f;
      }
      const cap = this.capAt(decade);
      room = cap > scaled ? (cap - scaled) / perUnit : 0n;
      if (room !== 0n) this.cap = cap;
    }
    return room < open ? room : open;
  }

  // `_finishTake`: the quote rounded once, SellBelowFee, FOK.
  finish(read: number): TakeOutcome {
    const { buy, amount, quoteMode } = this.p;
    const maxLeft = this.p.maxLeft ?? 0n;
    if (this.fills.length === 0) {
      if (this.p.fok && amount > maxLeft) throw new TakeRefusal('FokNotFilled');
      return { base: 0n, quote: 0n, fee: 0n, quoteAmount: 0n, fills: [], read };
    }
    let quote: bigint;
    let fee: bigint;
    if (this.low >= UNIT_DECADE) {
      quote = this.sum * pow10(this.low - UNIT_DECADE);
      fee = ceilDiv(quote * this.fee, PPM);
    } else {
      const d = pow10(UNIT_DECADE - this.low);
      quote = buy ? ceilDiv(this.sum, d) : this.sum / d;
      fee = ceilDiv(this.sum * this.fee, PPM * d);
    }
    const base = this.filled;
    let quoteAmount: bigint;
    if (buy) {
      quoteAmount = quote + fee;
    } else {
      if (fee >= quote) throw new TakeRefusal('SellBelowFee');
      quoteAmount = quote - fee;
    }
    if (this.p.fok) {
      const left = quoteMode ? amount - quoteAmount : this.remaining;
      if (left > maxLeft) throw new TakeRefusal('FokNotFilled');
    }
    return { base, quote, fee, quoteAmount, fills: this.fills, read };
  }
}

function ceilDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return q * b === a ? q : q + 1n;
}
