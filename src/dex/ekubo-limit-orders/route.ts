import { LIMIT_ORDERS_ADDRESS } from './config';
import { isValidLevel } from './levels';

const LIMIT_ORDERS_HOP = '03';
// flag bit 0: the header carries a recipient
const HEADER_WITH_RECIPIENT = '01';

// Byte offset of the int128 amount in a route built by `encodeTakeRoute`
export const ROUTE_AMOUNT_OFFSET = 78;
export const ROUTE_LENGTH = 163;

function address(value: string): string {
  if (!/^0x[0-9a-f]{40}$/i.test(value))
    throw new Error('Invalid route address');
  return value.slice(2).toLowerCase();
}
const int = (value: bigint | number, bytes: number) =>
  BigInt.asUintN(bytes * 8, BigInt(value))
    .toString(16)
    .padStart(bytes * 2, '0');

export type TakeRoute = {
  token0: string;
  token1: string;
  // the token `amount` is denominated in
  isToken1: boolean;
  // exact input
  amount: bigint;
  startLevel: number;
  limitLevel: number;
  recipient: string;
};

// A YulRouter route of one limit orders hop. The router takes raw packed
// calldata without a selector and rejects any byte after the route:
//   flags (1) | routes - 1 (1) | specified token (20) | calculated token (20)
//   | threshold (16) | recipient (20) | amount (16) | hops - 1 (1)
//   | hop type (1) | LimitOrders (20) | token0 (20) | token1 (20)
//   | start level (3) | limit level (3) | hop flags (1)
// The hop flags are zero, so the take fills the whole amount or reverts. The
// router collects the specified token from its caller, as msg.value when it
// is the native token, and pays the calculated token out to `recipient`.
export function encodeTakeRoute(route: TakeRoute): string {
  // A signed int128 with its high bit set requests an exact output.
  // Reject out-of-range inputs before packing can change the trade direction.
  if (route.amount <= 0n || route.amount >= 1n << 127n) {
    throw new Error('Expected a positive int128 input');
  }
  if (
    !isValidLevel(route.startLevel) ||
    !isValidLevel(route.limitLevel) ||
    (route.isToken1
      ? route.startLevel > route.limitLevel
      : route.startLevel < route.limitLevel)
  ) {
    throw new Error('Invalid take window');
  }
  if (BigInt(route.token0) >= BigInt(route.token1)) {
    throw new Error('Unsorted book tokens');
  }

  const [specifiedToken, calculatedToken] = route.isToken1
    ? [route.token1, route.token0]
    : [route.token0, route.token1];

  return [
    '0x',
    HEADER_WITH_RECIPIENT,
    '00',
    address(specifiedToken),
    address(calculatedToken),
    // no minimum output: the caller checks what it receives
    int(0n, 16),
    address(route.recipient),
    int(route.amount, 16),
    '00',
    LIMIT_ORDERS_HOP,
    address(LIMIT_ORDERS_ADDRESS),
    address(route.token0),
    address(route.token1),
    int(route.startLevel, 3),
    int(route.limitLevel, 3),
    '00',
  ].join('');
}
