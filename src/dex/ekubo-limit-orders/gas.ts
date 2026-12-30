import { TakeQuote } from './book';
import { extraBitmapWords } from './levels';

// Gas of the router call an executor makes, measured on a fork of Ethereum at
// block 26674532 with USDC and USDT, which are among the most expensive tokens
// to transfer. A take that fills a part of one level used 71,995 to 75,660,
// and the payment of both tokens is included.
const BASE_GAS = 75_000;
// each level the take exhausts: 7,111 to 9,832
const EXHAUSTED_LEVEL_GAS = 9_000;
// each bitmap word the take reads after the first: 2,473 to 2,740
const BITMAP_WORD_GAS = 2_500;

export function takeGasCost(quote: TakeQuote, startLevel: number): number {
  return (
    BASE_GAS +
    quote.exhaustedLevels * EXHAUSTED_LEVEL_GAS +
    extraBitmapWords(startLevel, quote.lastLevel) * BITMAP_WORD_GAS
  );
}
