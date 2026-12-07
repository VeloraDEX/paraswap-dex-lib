import { ethers } from 'ethers';
import { OptimalSwap, OptimalSwapExchange } from '@paraswap/core';
import { DepositWithdrawReturn } from '../../src/dex/weth/types';
import { DexExchangeBuildParam } from '../../src/types';
import { isETHAddress } from '../../src/utils';

/**
 * Deterministic, network-free stand-ins for `getDexParam` output, used by the
 * offline multi-route encoding tests. A param depends only on the content of
 * the swap / swapExchange it is built for, never on its position in the
 * route, so two encoders that walk the route differently still get the same
 * param for the same exchange.
 *
 * - `uniform`: every dex is WETH-based, delivers to a recipient and needs an
 *   approval — the shape RouteAdvisor routes have in production.
 * - `mixed`: wrap-ness, recipient support, approval presence and
 *   `returnAmountPos` are derived from a hash of the exchange, to exercise the
 *   remaining branches of the encoder.
 */
export type SyntheticVariant = 'uniform' | 'mixed';

const DEPOSIT_SELECTOR = '0xd0e30db0';
const WITHDRAW_SELECTOR = '0x2e1a7d4d';
const FAKE_SWAP_SELECTOR = '0x12345678';
const FAKE_RECIPIENT = '0x00000000000000000000000000000000000000aa';

const hashOf = (swap: OptimalSwap, se: OptimalSwapExchange<any>): string =>
  ethers.utils.id(
    [
      se.exchange,
      ...(se.poolIdentifiers ?? []),
      swap.srcToken.toLowerCase(),
      swap.destToken.toLowerCase(),
    ].join('|'),
  );

const bit = (hash: string, index: number): boolean =>
  ((parseInt(hash.slice(2, 4), 16) >> index) & 1) === 1;

export function syntheticDexParam(
  swap: OptimalSwap,
  se: OptimalSwapExchange<any>,
  variant: SyntheticVariant,
  wethAddress: string,
): DexExchangeBuildParam {
  const hash = hashOf(swap, se);
  const mixed = variant === 'mixed';

  const needWrapNative = mixed ? bit(hash, 0) : true;
  const dexFuncHasRecipient = mixed ? bit(hash, 1) : true;
  const needsApproval = mixed ? bit(hash, 2) : true;
  const hasReturnAmountPos = mixed ? bit(hash, 3) : false;

  const targetExchange = '0x' + hash.slice(26, 66);

  const srcToken =
    isETHAddress(swap.srcToken) && needWrapNative ? wethAddress : swap.srcToken;
  const destToken =
    isETHAddress(swap.destToken) && needWrapNative
      ? wethAddress
      : swap.destToken;

  const exchangeData =
    FAKE_SWAP_SELECTOR +
    ethers.utils.defaultAbiCoder
      .encode(
        ['address', 'address', 'uint256', 'address'],
        [srcToken, destToken, se.srcAmount, FAKE_RECIPIENT],
      )
      .replace('0x', '');

  const param: DexExchangeBuildParam = {
    needWrapNative,
    dexFuncHasRecipient,
    exchangeData,
    targetExchange,
  };

  if (hasReturnAmountPos) {
    param.returnAmountPos = 0;
  }

  if (needsApproval && !isETHAddress(srcToken)) {
    param.approveData = { token: srcToken, target: targetExchange };
  }

  return param;
}

export function syntheticWethCallData(
  entries: {
    swap: OptimalSwap;
    se: OptimalSwapExchange<any>;
    param: DexExchangeBuildParam;
  }[],
  wethAddress: string,
): DepositWithdrawReturn | undefined {
  let deposit = 0n;
  let withdraw = 0n;

  for (const { swap, se, param } of entries) {
    if (!param.needWrapNative) continue;
    if (isETHAddress(swap.srcToken)) deposit += BigInt(se.srcAmount);
    if (isETHAddress(swap.destToken)) withdraw += BigInt(se.destAmount);
  }

  if (deposit === 0n && withdraw === 0n) return undefined;

  const result: DepositWithdrawReturn = {};

  if (deposit > 0n) {
    result.deposit = {
      callee: wethAddress,
      calldata: DEPOSIT_SELECTOR,
      value: deposit.toString(),
    };
  }

  if (withdraw > 0n) {
    result.withdraw = {
      callee: wethAddress,
      calldata:
        WITHDRAW_SELECTOR +
        ethers.utils.defaultAbiCoder
          .encode(['uint256'], [withdraw.toString()])
          .replace('0x', ''),
      value: '0',
    };
  }

  return result;
}
