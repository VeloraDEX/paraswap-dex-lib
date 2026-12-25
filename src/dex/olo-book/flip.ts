// A FlipStrategy's `flip(C, pairId | tag << 206, restPos, probes)`, replayed on
// the state: what a router FLIPS hop makes of a Flip to Make pair just before
// its take, so that the pair's pending flip prices as the order it rests.
//
// Specification: limitorder-org/v1-periphery, docs/BROKER_HOSTING.md
// ("FlipStrategy: Flip to Make pairs, just in time", "The pair's version, and
// its move", "Delegates") and docs/OLO_ROUTER.md ("Flips"); the contract is
// src/hosting/FlipStrategy.sol (`flip`, `_flipPair`, `_movePair`, `_leg`,
// `_placeAt`, `_placeNear`, `_restable`, `_bidAmount`, `_cap`), which this
// follows step for step. `C` is the market's current version; a flip that
// would revert (the policy disabled, the clone paused, the strategy's seat
// expired or without an action or the market, every probe busy) returns
// undefined: the router skips it.
import { DeepReadonly } from 'ts-essentials';
import { Market, MarketVersion, PoolOrder, PoolState } from './types';
import { bindingKey, tagOf } from './book-state';
import { pow10, priceOf, quoteDown, toUnits } from './math';

const PLACE = 1;
const AMEND = 2;
const CANCEL = 4;
const CLAIM = 8;
const MAX_PROBES = 15;
const MASK_112 = (1n << 112n) - 1n;
const M32 = 0xffffffff;

export type FlipKind = 'intoResting' | 'intoEmpty' | 'move';

/** A leg a flip grew: where it rests in the current version and what it holds. */
export type GrownLeg = { pos: number; order: PoolOrder };

export type FlipOutcome = {
  kind: FlipKind;
  /** The legs the flip grew, in the current version. */
  bid?: GrownLeg;
  ask?: GrownLeg;
  /**
   * The rest the strategy returns (OloRouter patches the hop's entry with its
   * position when it is on the side the hop takes): the bid when both grew.
   */
  rest?: { pos: number; isBid: boolean };
};

const cap = (a: bigint) => (a > MASK_112 ? MASK_112 : a);

/** `_storedOf`: an amount as an order stores it, toUnits' units x 10^q. */
export function storedOf(amount: bigint): bigint {
  const { units, q } = toUnits(amount);
  return units * pow10(q);
}

/** `_restable`: the amount stores at least a unit, worth the market's minQuote at the tick. */
function restable(minQuote: bigint, tick: number, amount: bigint): boolean {
  const { units, q } = toUnits(amount);
  if (units === 0n) return false;
  if (minQuote === 0n) return true;
  const { mantissa, decade } = priceOf(tick);
  const v = units * pow10(q) * mantissa;
  return decade >= 43n
    ? v * pow10(decade - 43n) >= minQuote
    : v >= minQuote * pow10(43n - decade);
}

/** `_bidAmount`: the largest base a bid at the tick escrows (quoteUp) within `quote`, capped. */
export function bidAmount(quote: bigint, tick: number): bigint {
  if (quote === 0n) return 0n;
  const { mantissa, decade } = priceOf(tick);
  const amount =
    decade >= 43n
      ? quote / (mantissa * pow10(decade - 43n))
      : (quote * pow10(43n - decade)) / mantissa;
  return cap(amount);
}

type Leg = {
  pos: number;
  tick: number;
  live: boolean;
  busy: boolean;
  /** base wei */
  open: bigint;
  filled: bigint;
};

/** A view over the state that a flip changes (positions written, legs bound). */
class FlipView {
  private positions = new Map<string, PoolOrder | undefined>();
  private bindings = new Map<string, number>();

  constructor(
    readonly state: DeepReadonly<PoolState>,
    readonly marketId: number,
  ) {}

  private ver(version: number): DeepReadonly<MarketVersion> | undefined {
    return this.state.markets[this.marketId]?.versions[version];
  }

  order(version: number, pos: number): PoolOrder | undefined {
    const k = `${version}_${pos}`;
    if (this.positions.has(k)) return this.positions.get(k);
    return this.ver(version)?.positions[pos] as PoolOrder | undefined;
  }

  set(version: number, pos: number, order: PoolOrder | undefined) {
    this.positions.set(`${version}_${pos}`, order);
  }

  busy(version: number, pos: number) {
    const o = this.order(version, pos);
    return !!o && (o.open !== 0n || o.filled !== 0n);
  }

  binding(strategy: string, version: number, pos: number) {
    const k = bindingKey(strategy, this.marketId, version, pos);
    return this.bindings.has(k) ? this.bindings.get(k) : this.state.bindings[k];
  }

  bind(strategy: string, version: number, pos: number, pairId: number) {
    this.bindings.set(
      bindingKey(strategy, this.marketId, version, pos),
      pairId,
    );
  }

  /** Positions this view wrote, for a caller that runs several flips in turn. */
  written() {
    return this.positions;
  }
}

class Flipper {
  constructor(
    readonly view: FlipView,
    readonly strategy: string,
    readonly broker: string,
    readonly pairId: number,
    readonly market: DeepReadonly<Market>,
    readonly now: number,
  ) {}

  /** The clone's checks of the strategy's call: not paused; seated, unexpired, the actions, the market. */
  authorize(needs: number): boolean {
    const clone = this.view.state.clones[this.broker];
    const seat = clone?.seats[this.strategy];
    if (!clone || !seat || clone.paused || seat.retired) return false;
    if (seat.expiry <= this.now || (seat.actions & needs) !== needs)
      return false;
    return seat.allMarkets || seat.markets[this.market.marketId] === true;
  }

  restable(tick: number, amount: bigint) {
    return restable(this.market.minQuote, tick, amount);
  }

  /** Rests the clone's order of `amount` at the position (a place, or a modify: its fills paid) and binds it. */
  rest(
    version: number,
    pos: number,
    isBid: boolean,
    tick: number,
    amount: bigint,
  ): PoolOrder {
    const { units, q } = toUnits(amount);
    const order: PoolOrder = {
      tick,
      q,
      open: units,
      filled: 0n,
      isBid,
      owner: this.broker,
    };
    this.view.set(version, pos, order);
    this.view.bind(this.strategy, version, pos, this.pairId);
    return order;
  }

  claim(version: number, pos: number) {
    const o = this.view.order(version, pos);
    if (!o) return;
    this.view.set(
      version,
      pos,
      o.open === 0n ? undefined : { ...o, filled: 0n },
    );
  }

  /** `_leg`: the clone's order at the pair's position, on the leg's side, at its tick, bound to the pair. */
  leg(version: number, pos: number, tick: number, isBid: boolean): Leg {
    const o = this.view.order(version, pos);
    const holds = !!o && (o.open !== 0n || o.filled !== 0n);
    const live =
      holds &&
      o!.owner === this.broker &&
      o!.isBid === isBid &&
      o!.tick === tick &&
      this.view.binding(this.strategy, version, pos) === this.pairId;
    if (!live)
      return { pos, tick, live: false, busy: holds, open: 0n, filled: 0n };
    const unit = pow10(o!.q);
    return {
      pos,
      tick,
      live: true,
      busy: false,
      open: o!.open * unit,
      filled: o!.filled * unit,
    };
  }

  /** The book's place at the word's position or its probes: the first free one, or undefined (SlotBusy). */
  land(version: number, pos: number, probes: number): number | undefined {
    for (let i = 0; i <= probes; i++) {
      const p = (pos + i) % 2 ** 32;
      if (!this.view.busy(version, p)) return p;
    }
    return undefined;
  }
}

/** `_placeAt`: the place word's position and probes for a leg at `pos`, never in `other`. */
function placeAt(
  pos: number,
  busy: boolean,
  other: number,
  probes: number,
): [number, number] {
  const gap = (other - pos) >>> 0;
  if (gap !== 0 && gap - 1 < probes) {
    if (busy) return [((other + 1) & M32) >>> 0, probes - 1];
    return [pos, gap - 1];
  }
  return [pos, probes];
}

const goes = (leg: Leg, minEligible: bigint) =>
  leg.filled !== 0n && (leg.open === 0n || leg.filled >= minEligible);

/**
 * The flip of a strategy's pair on the state, in the market's current version.
 * Returns the legs it grows, or undefined when it flips nothing or reverts.
 * `written` collects the positions it rests orders in (a caller running several
 * flips in one hop passes the same map to each, so later ones see earlier ones).
 */
export function simulateFlip(
  state: DeepReadonly<PoolState>,
  strategyAddr: string,
  pairId: number,
  probes: number,
  now: number,
  written?: Map<string, PoolOrder | undefined>,
): FlipOutcome | undefined {
  const strategy = state.strategies[strategyAddr];
  const pair = strategy?.pairs[pairId];
  if (!strategy || !pair || !strategy.enabled || probes > MAX_PROBES)
    return undefined;
  const market = state.markets[pair.marketId];
  if (!market || pair.version > market.currentVersion) return undefined;
  const view = new FlipView(state, pair.marketId);
  if (written)
    for (const [k, o] of written)
      (view.written() as Map<string, PoolOrder | undefined>).set(k, o);
  const who = new Flipper(
    view,
    strategyAddr,
    strategy.broker,
    pairId,
    market,
    now,
  );
  const out =
    pair.version === market.currentVersion
      ? flipPair(
          who,
          market.currentVersion,
          pair,
          probes,
          strategy.minEligibleFilled,
        )
      : movePair(
          who,
          pair.version,
          market.currentVersion,
          pair,
          probes,
          strategy.minEligibleFilled,
        );
  if (out && written) for (const [k, o] of view.written()) written.set(k, o);
  return out;
}

/** The tag a FLIPS hop names a pair's version by: 0 for the current version. */
export function flipTag(
  state: DeepReadonly<PoolState>,
  marketId: number,
  version: number,
): bigint {
  const market = state.markets[marketId];
  if (!market || version === market.currentVersion) return 0n;
  return tagOf(BigInt(market.versions[version].c));
}

function flipPair(
  who: Flipper,
  v: number,
  pair: DeepReadonly<{
    bidPos: number;
    askPos: number;
    bidTick: number;
    askTick: number;
  }>,
  probes: number,
  minEligible: bigint,
): FlipOutcome | undefined {
  const bid = who.leg(v, pair.bidPos, pair.bidTick, true);
  const ask = who.leg(v, pair.askPos, pair.askTick, false);
  let bidGo = goes(bid, minEligible);
  let askGo = goes(ask, minEligible);
  // a leg about to be modified pays all its fills: they flip too
  if (askGo && bid.filled !== 0n) bidGo = true;
  if (bidGo && ask.live && ask.filled !== 0n) askGo = true;
  if (!bidGo && !askGo) return undefined;
  const out: FlipOutcome = { kind: 'intoResting' };
  let askPaid = false;
  if (bidGo) {
    // the bid's base, all of it, into the ask
    const amount = cap(ask.open + bid.filled);
    const fits = who.restable(ask.tick, amount);
    const grows = fits && (!ask.live || storedOf(amount) > ask.open);
    if (ask.live && fits && (grows || ask.filled !== 0n)) {
      // claimToAmendRest: the bid's claim, then the ask's modify (which pays the ask's fills)
      if (!who.authorize(CLAIM | AMEND)) return undefined;
      who.claim(v, bid.pos);
      const order = who.rest(
        v,
        ask.pos,
        false,
        ask.tick,
        grows ? amount : ask.open,
      );
      askPaid = true;
      if (grows) {
        out.ask = { pos: ask.pos, order };
        out.rest = { pos: ask.pos, isBid: false };
      }
      bid.live = bid.open !== 0n;
    } else if (!ask.live && grows) {
      // claimToPlace: the bid's claim, then the ask's place at its position or past a busy one
      if (!who.authorize(CLAIM | PLACE)) return undefined;
      who.claim(v, bid.pos);
      const [p, k] = placeAt(ask.pos, ask.busy, bid.pos, probes);
      const landed = who.land(v, p, k);
      if (landed === undefined) return undefined;
      ask.pos = landed;
      const order = who.rest(v, ask.pos, false, ask.tick, amount);
      out.ask = { pos: ask.pos, order };
      out.rest = { pos: ask.pos, isBid: false };
      out.kind = 'intoEmpty';
      bid.live = bid.open !== 0n;
    } else if (bid.open === 0n) {
      // a filled bid too small to rest as an ask, or to add to it: its base to the account
      if (!who.authorize(CLAIM)) return undefined;
      who.claim(v, bid.pos);
      bid.live = false;
    }
  }
  if (askGo) {
    // the ask's proceeds, all of them, into the bid, over what its open part escrows
    const open = bid.live ? bid.open : 0n;
    const quote = quoteDown(ask.filled, ask.tick) + quoteDown(open, bid.tick);
    const amount = bidAmount(quote, bid.tick);
    const grows = storedOf(amount) > open && who.restable(bid.tick, amount);
    if (bid.live && grows) {
      if (!who.authorize(askPaid ? AMEND : CLAIM | AMEND)) return undefined;
      if (!askPaid) who.claim(v, ask.pos);
      out.bid = {
        pos: bid.pos,
        order: who.rest(v, bid.pos, true, bid.tick, amount),
      };
    } else if (!bid.live && grows) {
      if (!who.authorize(askPaid ? PLACE : CLAIM | PLACE)) return undefined;
      if (!askPaid) who.claim(v, ask.pos);
      const [p, k] = placeAt(bid.pos, bid.busy, ask.pos, probes);
      const landed = who.land(v, p, k);
      if (landed === undefined) return undefined;
      bid.pos = landed;
      out.bid = {
        pos: bid.pos,
        order: who.rest(v, bid.pos, true, bid.tick, amount),
      };
      out.kind = 'intoEmpty';
    } else {
      // proceeds too small to rest a unit more: claimed once the ask has nothing open
      if (!askPaid && ask.open === 0n) {
        if (!who.authorize(CLAIM)) return undefined;
        who.claim(v, ask.pos);
      }
      return out;
    }
    out.rest = { pos: bid.pos, isBid: true };
  }
  return out;
}

function movePair(
  who: Flipper,
  src: number,
  v: number,
  pair: DeepReadonly<{
    bidPos: number;
    askPos: number;
    bidTick: number;
    askTick: number;
  }>,
  probes: number,
  minEligible: bigint,
): FlipOutcome | undefined {
  const bid = who.leg(src, pair.bidPos, pair.bidTick, true);
  const ask = who.leg(src, pair.askPos, pair.askTick, false);
  if (!goes(bid, minEligible) && !goes(ask, minEligible)) return undefined;
  const out: FlipOutcome = { kind: 'move' };
  // both legs cancelled in the older version, fills and all, into the clone's account
  for (const leg of [bid, ask]) {
    if (leg.live) {
      if (!who.authorize(CANCEL)) return undefined;
      who.view.set(src, leg.pos, undefined);
    }
  }
  let bidPos = bid.pos;
  let askPos = ask.pos;
  // the ask with its open base and the bid's fills, only when they add a stored unit
  let amount = cap(ask.open + bid.filled);
  if (storedOf(amount) <= ask.open) amount = ask.open;
  if (who.restable(ask.tick, amount)) {
    if (!who.authorize(PLACE)) return undefined;
    const landed = placeNear(who, v, askPos, bidPos, probes);
    if (landed === undefined) return undefined;
    askPos = landed;
    const order = who.rest(v, askPos, false, ask.tick, amount);
    if (storedOf(amount) > ask.open) out.ask = { pos: askPos, order };
    if (bid.filled !== 0n) out.rest = { pos: askPos, isBid: false };
  }
  // the bid as the largest its open part's escrow and the ask's proceeds buy
  amount = bidAmount(
    quoteDown(bid.open, bid.tick) + quoteDown(ask.filled, ask.tick),
    bid.tick,
  );
  if (amount > bid.open && storedOf(amount) <= bid.open) amount = bid.open;
  if (who.restable(bid.tick, amount)) {
    if (!who.authorize(PLACE)) return undefined;
    const landed = placeNear(who, v, bidPos, askPos, probes);
    if (landed === undefined) return undefined;
    bidPos = landed;
    const order = who.rest(v, bidPos, true, bid.tick, amount);
    if (storedOf(amount) > bid.open) out.bid = { pos: bidPos, order };
    if (ask.filled !== 0n) out.rest = { pos: bidPos, isBid: true };
  }
  return out;
}

/** `_placeNear` then the book's place: busy is read only when the other leg is within the probes. */
function placeNear(
  who: Flipper,
  v: number,
  pos: number,
  other: number,
  probes: number,
) {
  const gap = (other - pos) >>> 0;
  const busy =
    probes !== 0 && gap !== 0 && gap - 1 < probes && who.view.busy(v, pos);
  const [p, k] = placeAt(pos, busy, other, probes);
  return who.land(v, p, k);
}
