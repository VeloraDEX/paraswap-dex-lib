import { OptimalRate, OptimalRoute, OptimalSwap } from '@paraswap/core';
import { ETHER_ADDRESS } from '../constants';
import {
  buildEncodingRoutes,
  EncodingRoute,
  getEncodingLeaves,
  getFirstSwaps,
  getLastSwaps,
  hasMergedSwaps,
  RouteSegment,
} from './multi-route';

const token = (symbol: string) =>
  symbol === 'ETH'
    ? ETHER_ADDRESS
    : '0x' + Buffer.from(symbol).toString('hex').padEnd(40, '0');

// 'A>B' is a swap, 'A>B*' a swap pricing marked as merged; `exchanges` splits
// the swap over that many exchanges.
const swap = (spec: string, exchanges = 1): OptimalSwap => {
  const merged = spec.endsWith('*');
  const [src, dest] = spec.replace('*', '').split('>');

  return {
    srcToken: token(src),
    srcDecimals: 18,
    destToken: token(dest),
    destDecimals: 18,
    swapExchanges: Array.from({ length: exchanges }, (_, i) => ({
      exchange: `${spec}#${i}`,
      srcAmount: '100',
      destAmount: '100',
      percent: 100 / exchanges,
    })),
    ...(merged ? { isMergedSwap: true } : {}),
  } as OptimalSwap;
};

const route = (percent: number, ...swaps: OptimalSwap[]): OptimalRoute => ({
  percent,
  swaps,
});

const priceRoute = (
  bestRoute: OptimalRoute[],
  mergedSwaps: OptimalSwap[] = [],
): OptimalRate => ({ bestRoute, mergedSwaps } as unknown as OptimalRate);

// The shape of a route, as text: 'A>B | fork(B>D , B>C C>D)'
const describeSegment = (segment: RouteSegment): string => {
  const describeSwaps = (swaps: { swap: OptimalSwap }[]) =>
    swaps
      .map(({ swap: { srcToken, destToken } }) =>
        [srcToken, destToken]
          .map(address =>
            address === ETHER_ADDRESS
              ? 'ETH'
              : Buffer.from(address.slice(2), 'hex')
                  .toString()
                  .replace(/\0/g, ''),
          )
          .join('>'),
      )
      .join(' ');

  return segment.type === 'sequence'
    ? describeSwaps(segment.sequence.swaps)
    : `fork(${segment.branches
        .map(branch => describeSwaps(branch.sequence.swaps))
        .join(' , ')})`;
};

const shape = (routes: EncodingRoute[]): string[] =>
  routes.map(r => r.segments.map(describeSegment).join(' | '));

describe('buildEncodingRoutes', () => {
  it('mirrors bestRoute when no swap is merged', () => {
    const rate = priceRoute([
      route(40, swap('A>B', 2), swap('B>C')),
      route(60, swap('A>C')),
    ]);

    const routes = buildEncodingRoutes(rate);

    expect(shape(routes)).toEqual(['A>B B>C', 'A>C']);
    expect(routes.map(r => r.percent)).toEqual([40, 60]);
    expect(hasMergedSwaps(rate)).toBe(false);

    // exchangeParams order is plain bestRoute traversal order
    const leaves = getEncodingLeaves(routes);
    expect(leaves.map(leaf => leaf.exchangeParamIndex)).toEqual([0, 1, 2, 3]);
    expect(leaves.map(leaf => leaf.swapExchange)).toEqual(
      rate.bestRoute.flatMap(r => r.swaps.flatMap(s => s.swapExchanges)),
    );
    expect(leaves.map(({ swap: s }) => [s.routeIndex, s.swapIndex])).toEqual([
      [0, 0],
      [0, 0],
      [0, 1],
      [1, 0],
    ]);
  });

  it('shares a merged head and forks after it', () => {
    const mergedHead = swap('A>B', 2);
    const rate = priceRoute(
      [
        route(20, swap('A>D')),
        route(16, swap('A>B*', 2), swap('B>D')),
        route(64, swap('A>B*', 2), swap('B>C'), swap('C>D')),
      ],
      [mergedHead],
    );

    const routes = buildEncodingRoutes(rate);

    // plain routes first, then the multi-route
    expect(shape(routes)).toEqual(['A>D', 'A>B | fork(B>D , B>C C>D)']);
    expect(routes.map(r => r.percent)).toEqual([20, 80]);
    expect(hasMergedSwaps(rate)).toBe(true);

    const [head, fork] = routes[1].segments;
    if (head.type !== 'sequence' || fork.type !== 'fork') throw new Error();

    // the shared swap comes from mergedSwaps (amounts of both routes), and
    // has to hand its output over to the fork
    expect(head.sequence.swaps[0].swap).toBe(mergedHead);
    expect(head.sequence.feedsNextSegment).toBe(true);
    // first occurrence in bestRoute
    expect(head.sequence.swaps[0].routeIndex).toBe(1);
    expect(head.sequence.swaps[0].swapIndex).toBe(0);

    // 16% and 64% of the trade are 20% and 80% of what the fork receives
    expect(fork.branches.map(branch => branch.percent)).toEqual([20, 80]);
    expect(fork.branches.map(b => b.sequence.feedsNextSegment)).toEqual([
      false,
      false,
    ]);
    // branch swaps keep their own position in bestRoute
    expect(
      fork.branches[1].sequence.swaps.map(s => [s.routeIndex, s.swapIndex]),
    ).toEqual([
      [2, 1],
      [2, 2],
    ]);

    // one param per exchange: the merged swap is counted once
    expect(
      getEncodingLeaves(routes).map(leaf => leaf.swapExchange.exchange),
    ).toEqual(['A>D#0', 'A>B#0', 'A>B#1', 'B>D#0', 'B>C#0', 'C>D#0']);
    expect(
      getEncodingLeaves(routes).map(leaf => leaf.exchangeParamIndex),
    ).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('forks first and shares a merged tail', () => {
    const rate = priceRoute(
      [
        route(25, swap('A>C'), swap('C>D*')),
        route(75, swap('A>B'), swap('B>C'), swap('C>D*')),
      ],
      [swap('C>D')],
    );

    const routes = buildEncodingRoutes(rate);

    expect(shape(routes)).toEqual(['fork(A>C , A>B B>C) | C>D']);

    const [fork, tail] = routes[0].segments;
    if (fork.type !== 'fork' || tail.type !== 'sequence') throw new Error();

    expect(fork.branches.map(branch => branch.percent)).toEqual([25, 75]);
    // nothing follows the tail
    expect(tail.sequence.feedsNextSegment).toBe(false);

    expect(getFirstSwaps(routes[0]).map(s => s.swap.destToken)).toEqual([
      token('C'),
      token('B'),
    ]);
    expect(getLastSwaps(routes[0])).toEqual(tail.sequence.swaps);
  });

  it('keeps consecutive merged swaps in one sequence', () => {
    const routes = buildEncodingRoutes(
      priceRoute(
        [
          route(50, swap('A>B*'), swap('B>C*'), swap('C>E')),
          route(50, swap('A>B*'), swap('B>C*'), swap('C>D'), swap('D>E')),
        ],
        [swap('A>B'), swap('B>C')],
      ),
    );

    expect(shape(routes)).toEqual(['A>B B>C | fork(C>E , C>D D>E)']);
  });

  it('shares both a head and a tail', () => {
    const routes = buildEncodingRoutes(
      priceRoute(
        [
          route(50, swap('A>B*'), swap('B>D'), swap('D>E*')),
          route(50, swap('A>B*'), swap('B>C'), swap('C>D'), swap('D>E*')),
        ],
        [swap('A>B'), swap('D>E')],
      ),
    );

    expect(shape(routes)).toEqual(['A>B | fork(B>D , B>C C>D) | D>E']);
  });

  it('does not merge swaps pricing did not mark', () => {
    // same pair in both routes, but each route trades its own amount
    const rate = priceRoute([
      route(50, swap('A>B'), swap('B>D')),
      route(50, swap('A>B'), swap('B>C'), swap('C>D')),
    ]);

    expect(shape(buildEncodingRoutes(rate))).toEqual([
      'A>B B>D',
      'A>B B>C C>D',
    ]);
  });

  it('treats a lone route with a merged swap as a plain route', () => {
    const rate = priceRoute([
      route(50, swap('A>B*'), swap('B>D')),
      route(50, swap('A>D')),
    ]);

    expect(shape(buildEncodingRoutes(rate))).toEqual(['A>B B>D', 'A>D']);
    expect(hasMergedSwaps(rate)).toBe(false);
  });

  it('leaves a swap merged in the middle of the routes in their branches', () => {
    // head and tail differ, so there is no shared segment to hoist
    const routes = buildEncodingRoutes(
      priceRoute(
        [
          route(50, swap('A>B'), swap('B>C*'), swap('C>E')),
          route(50, swap('A>D'), swap('D>B'), swap('B>C*'), swap('C>F')),
        ],
        [swap('B>C')],
      ),
    );

    expect(shape(routes)).toEqual(['fork(A>B B>C C>E , A>D D>B B>C C>F)']);
  });

  it('fails when a merged swap is missing from mergedSwaps', () => {
    expect(() =>
      buildEncodingRoutes(
        priceRoute([
          route(50, swap('A>B*'), swap('B>D')),
          route(50, swap('A>B*'), swap('B>C'), swap('C>D')),
        ]),
      ),
    ).toThrow('Merged swap not found');
  });

  it('fails when one route is nothing but merged swaps', () => {
    expect(() =>
      buildEncodingRoutes(
        priceRoute(
          [
            route(50, swap('A>B*')),
            route(50, swap('A>B*'), swap('B>C'), swap('C>B')),
          ],
          [swap('A>B')],
        ),
      ),
    ).toThrow('consists of merged swaps only');
  });

  it('fails on a native token between a merged swap and the fork', () => {
    expect(() =>
      buildEncodingRoutes(
        priceRoute(
          [
            route(50, swap('A>ETH*'), swap('ETH>D')),
            route(50, swap('A>ETH*'), swap('ETH>C'), swap('C>D')),
          ],
          [swap('A>ETH')],
        ),
      ),
    ).toThrow('native token between merged and parallel swaps');
  });
});
