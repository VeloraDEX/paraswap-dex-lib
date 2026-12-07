import {
  OptimalRate,
  OptimalRoute,
  OptimalSwap,
  OptimalSwapExchange,
} from '@paraswap/core';
import { isETHAddress } from '../utils';

/**
 * Multi-route = several routes of a megaswap that share a swap. Pricing marks
 * the shared swaps with `isMergedSwap` and ships them, with the amounts of all
 * the routes summed, in `priceRoute.mergedSwaps`. Instead of running the
 * shared swap once per route, the executor runs it once for all of them:
 *
 *   bestRoute:  A -> B -> D            encoded as:  A -> B -+-> D
 *               A -> B -> C -> D                            +-> C -> D
 *
 * This module turns a price route into the tree the encoder walks. It is pure
 * (no network, no executor specifics) and is the single source of the order in
 * which the flat `exchangeParams` array is laid out, so the transaction
 * builder and the bytecode builder cannot disagree on it.
 *
 * For a price route without merged swaps the tree mirrors `bestRoute` one to
 * one and the order is the plain `bestRoute` traversal order.
 */

// TODO: drop these two once @paraswap/core ships `isMergedSwap` /
// `mergedSwaps` in the same release as `fallback`.
export type MultiRouteOptimalSwap = OptimalSwap & { isMergedSwap?: boolean };
export type MultiRouteOptimalRate = OptimalRate & {
  mergedSwaps?: OptimalSwap[];
};

export type EncodingSwap = {
  swap: OptimalSwap;
  // Index of each of `swap.swapExchanges` in the flat `exchangeParams` array.
  exchangeParamIndexes: number[];
  // Where the swap sits in `priceRoute.bestRoute`. A merged swap sits in
  // several routes at once; this is its first occurrence.
  routeIndex: number;
  swapIndex: number;
};

// Swaps executed one after another, each consuming the output of the previous.
export type SwapSequence = {
  swaps: EncodingSwap[];
  // True when another segment of the same route consumes the output of the
  // last swap, so that swap has to measure what it received. False for a
  // sequence that ends its path: a whole route, the shared tail of a
  // multi-route, or a branch of a fork (the fork measures the joint output).
  feedsNextSegment: boolean;
};

export type ForkBranch = {
  // Share of the fork's input, 0-100.
  percent: number;
  sequence: SwapSequence;
};

export type RouteSegment =
  | { type: 'sequence'; sequence: SwapSequence }
  | { type: 'fork'; branches: ForkBranch[] };

export type EncodingRoute = {
  // Share of the price route's input, 0-100.
  percent: number;
  // A plain route is a single sequence. A multi-route is
  // [shared head] [fork] [shared tail], each part optional.
  segments: RouteSegment[];
};

export type EncodingLeaf = {
  swap: EncodingSwap;
  swapExchange: OptimalSwapExchange<any>;
  swapExchangeIndex: number;
  exchangeParamIndex: number;
};

export function isSameSwap(swap1: OptimalSwap, swap2: OptimalSwap): boolean {
  return (
    swap1.srcToken.toLowerCase() === swap2.srcToken.toLowerCase() &&
    swap1.destToken.toLowerCase() === swap2.destToken.toLowerCase()
  );
}

const isMergedSwap = (swap: OptimalSwap): boolean =>
  !!(swap as MultiRouteOptimalSwap).isMergedSwap;

export function hasMergedSwaps(priceRoute: OptimalRate): boolean {
  return (
    priceRoute.bestRoute.filter(route => route.swaps.some(isMergedSwap))
      .length > 1
  );
}

type IndexedRoute = { route: OptimalRoute; routeIndex: number };

/**
 * How many swaps all the routes share at their start and at their end. Only
 * swaps pricing marked as merged count: two routes that merely happen to trade
 * the same pair keep their own swaps.
 */
function countSharedSwaps(routes: OptimalRoute[]): {
  head: number;
  tail: number;
} {
  const shortest = Math.min(...routes.map(route => route.swaps.length));
  const isShared = (swaps: OptimalSwap[]) =>
    swaps.every(swap => isMergedSwap(swap) && isSameSwap(swap, swaps[0]));

  let head = 0;
  while (head < shortest && isShared(routes.map(route => route.swaps[head]))) {
    head++;
  }

  let tail = 0;
  while (
    head + tail < shortest &&
    isShared(routes.map(route => route.swaps[route.swaps.length - 1 - tail]))
  ) {
    tail++;
  }

  return { head, tail };
}

function buildMultiRoute(
  priceRoute: MultiRouteOptimalRate,
  multiRoutes: IndexedRoute[],
): EncodingRoute {
  const routes = multiRoutes.map(({ route }) => route);
  const { head, tail } = countSharedSwaps(routes);

  const isFullyShared = routes.every(
    route => route.swaps.length === head + tail,
  );

  // Routes of different lengths where the shorter one is nothing but shared
  // swaps: its branch of the fork would be empty.
  if (
    !isFullyShared &&
    routes.some(route => route.swaps.length === head + tail)
  ) {
    throw new Error(
      'Multi-route is not supported: a route consists of merged swaps only while another one does not',
    );
  }

  const toMergedSwap = (swapIndex: number): EncodingSwap => {
    const { route, routeIndex } = multiRoutes[0];
    const routeSwap = route.swaps[swapIndex];
    const mergedSwap = priceRoute.mergedSwaps?.find(swap =>
      isSameSwap(swap, routeSwap),
    );

    if (!mergedSwap) {
      throw new Error(
        `Merged swap not found for ${routeSwap.srcToken} -> ${routeSwap.destToken}`,
      );
    }

    return {
      swap: mergedSwap,
      exchangeParamIndexes: [],
      routeIndex,
      swapIndex,
    };
  };

  const segments: RouteSegment[] = [];
  const firstRouteLength = routes[0].swaps.length;
  const hasFork = !isFullyShared;

  const sharedHead = Array.from({ length: head }, (_, i) => toMergedSwap(i));
  const sharedTail = Array.from({ length: tail }, (_, i) =>
    toMergedSwap(firstRouteLength - tail + i),
  );

  if (sharedHead.length > 0) {
    segments.push({
      type: 'sequence',
      sequence: {
        swaps: sharedHead,
        feedsNextSegment: hasFork || sharedTail.length > 0,
      },
    });
  }

  if (hasFork) {
    const percentSum = routes.reduce((acc, route) => acc + route.percent, 0);

    segments.push({
      type: 'fork',
      // Route percents are shares of the whole trade; inside the fork they
      // become shares of the fork's own input: [16%, 64%] -> [20%, 80%].
      branches: multiRoutes.map(({ route, routeIndex }) => ({
        percent: (route.percent / percentSum) * 100,
        sequence: {
          swaps: route.swaps
            .slice(head, route.swaps.length - tail)
            .map((swap, i) => ({
              swap,
              exchangeParamIndexes: [],
              routeIndex,
              swapIndex: head + i,
            })),
          feedsNextSegment: false,
        },
      })),
    });
  }

  if (sharedTail.length > 0) {
    segments.push({
      type: 'sequence',
      sequence: { swaps: sharedTail, feedsNextSegment: false },
    });
  }

  // The executor threads amounts between segments by token balance, and the
  // wrap/unwrap bookkeeping of the encoder does not cross a segment boundary.
  // Pricing only joins routes on wrapped tokens, so this never triggers.
  segments.slice(0, -1).forEach(segment => {
    const lastSwaps =
      segment.type === 'sequence'
        ? [segment.sequence.swaps[segment.sequence.swaps.length - 1]]
        : segment.branches.map(
            ({ sequence }) => sequence.swaps[sequence.swaps.length - 1],
          );

    if (lastSwaps.some(({ swap }) => isETHAddress(swap.destToken))) {
      throw new Error(
        'Multi-route is not supported: native token between merged and parallel swaps',
      );
    }
  });

  return {
    percent: routes.reduce((acc, route) => acc + route.percent, 0),
    segments,
  };
}

/**
 * Routes that carry a merged swap are folded into one multi-route, placed
 * after the plain routes. Everything else stays as it is in `bestRoute`.
 */
export function buildEncodingRoutes(priceRoute: OptimalRate): EncodingRoute[] {
  const indexedRoutes: IndexedRoute[] = priceRoute.bestRoute.map(
    (route, routeIndex) => ({ route, routeIndex }),
  );

  const mergeable = hasMergedSwaps(priceRoute);
  const plainRoutes = indexedRoutes.filter(
    ({ route }) => !mergeable || !route.swaps.some(isMergedSwap),
  );
  const multiRoutes = indexedRoutes.filter(
    indexedRoute => !plainRoutes.includes(indexedRoute),
  );

  const routes: EncodingRoute[] = plainRoutes.map(({ route, routeIndex }) => ({
    percent: route.percent,
    segments: [
      {
        type: 'sequence',
        sequence: {
          swaps: route.swaps.map((swap, swapIndex) => ({
            swap,
            exchangeParamIndexes: [],
            routeIndex,
            swapIndex,
          })),
          feedsNextSegment: false,
        },
      },
    ],
  }));

  if (multiRoutes.length > 0) {
    routes.push(buildMultiRoute(priceRoute, multiRoutes));
  }

  let exchangeParamIndex = 0;
  routes.forEach(route =>
    getRouteSequences(route).forEach(sequence =>
      sequence.swaps.forEach(encodingSwap => {
        encodingSwap.exchangeParamIndexes = encodingSwap.swap.swapExchanges.map(
          () => exchangeParamIndex++,
        );
      }),
    ),
  );

  return routes;
}

export function getRouteSequences(route: EncodingRoute): SwapSequence[] {
  return route.segments.flatMap(segment =>
    segment.type === 'sequence'
      ? [segment.sequence]
      : segment.branches.map(branch => branch.sequence),
  );
}

// Every swapExchange of the price route, in `exchangeParams` order.
export function getEncodingLeaves(routes: EncodingRoute[]): EncodingLeaf[] {
  return routes.flatMap(route =>
    getRouteSequences(route).flatMap(sequence =>
      sequence.swaps.flatMap(swap =>
        swap.swap.swapExchanges.map((swapExchange, swapExchangeIndex) => ({
          swap,
          swapExchange,
          swapExchangeIndex,
          exchangeParamIndex: swap.exchangeParamIndexes[swapExchangeIndex],
        })),
      ),
    ),
  );
}

// The swaps that receive a route's input: one for a route that starts with a
// sequence, one per branch for a route that starts with a fork.
export function getFirstSwaps(route: EncodingRoute): EncodingSwap[] {
  const segment = route.segments[0];

  return segment.type === 'sequence'
    ? [segment.sequence.swaps[0]]
    : segment.branches.map(({ sequence }) => sequence.swaps[0]);
}

// The swaps that produce a route's output.
export function getLastSwaps(route: EncodingRoute): EncodingSwap[] {
  const segment = route.segments[route.segments.length - 1];

  return segment.type === 'sequence'
    ? [segment.sequence.swaps[segment.sequence.swaps.length - 1]]
    : segment.branches.map(
        ({ sequence }) => sequence.swaps[sequence.swaps.length - 1],
      );
}
