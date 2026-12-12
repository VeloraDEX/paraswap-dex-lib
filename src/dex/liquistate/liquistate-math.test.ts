import { getBuyOutput, getSellOutput } from './liquistate-math';
import { PoolState } from './types';

const info = { virtualQuote: 5186686122502610632n };
const state: PoolState = {
  realQuote: 262739794875574103n,
  tokenReserve: 951785784620413214673415540n,
  feeBps: 200,
  graduated: false,
};

describe('Liquistate curve math', () => {
  it('buy: fee on input, floor rounding', () => {
    const quoteIn = 10n ** 16n;
    const net = quoteIn - (quoteIn * 200n) / 10_000n;
    const expected =
      (state.tokenReserve * net) / (info.virtualQuote + state.realQuote + net);
    expect(getBuyOutput(info, state, quoteIn)).toEqual(expected);
  });

  it('sell: fee on gross output, floor rounding', () => {
    const tokenIn = 10n ** 24n;
    const gross =
      ((info.virtualQuote + state.realQuote) * tokenIn) /
      (state.tokenReserve + tokenIn);
    expect(getSellOutput(info, state, tokenIn)).toEqual(
      gross - (gross * 200n) / 10_000n,
    );
  });

  it('sell above real quote returns 0 (curve reverts)', () => {
    expect(getSellOutput(info, state, state.tokenReserve * 10n)).toEqual(0n);
  });

  it('zero fee coin', () => {
    const s = { ...state, feeBps: 0 };
    expect(getSellOutput(info, s, 10n ** 24n)).toBeGreaterThan(
      getSellOutput(info, state, 10n ** 24n),
    );
  });

  it('graduated curve and zero amounts return 0', () => {
    const g = { ...state, graduated: true };
    expect(getBuyOutput(info, g, 10n ** 18n)).toEqual(0n);
    expect(getSellOutput(info, g, 10n ** 24n)).toEqual(0n);
    expect(getBuyOutput(info, state, 0n)).toEqual(0n);
    expect(getSellOutput(info, state, 0n)).toEqual(0n);
  });
});
