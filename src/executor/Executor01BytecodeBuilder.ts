import { ethers } from 'ethers';
import { DexExchangeBuildParam } from '../types';
import { OptimalRate } from '@paraswap/core';
import { isETHAddress } from '../utils';
import { DepositWithdrawReturn } from '../dex/weth/types';
import { Executors, Flag, SpecialDex } from './types';
import {
  BYTES_64_LENGTH,
  DEFAULT_RETURN_AMOUNT_POS,
  ZEROS_20_BYTES,
} from './constants';
import {
  DexCallDataParams,
  ExecutorBytecodeBuilder,
  SingleSwapCallDataParams,
} from './ExecutorBytecodeBuilder';

const {
  utils: { hexlify, hexDataLength, hexConcat, hexZeroPad, solidityPack },
} = ethers;

export type Executor01SingleSwapCallDataParams = {};
export type Executor01DexCallDataParams = {};

/**
 * Class to build bytecode for Executor01 - simpleSwap (SINGLE_STEP) with 100% on a path and multiSwap with 100% amounts on each path (HORIZONTAL_SEQUENCE)
 */
export class Executor01BytecodeBuilder extends ExecutorBytecodeBuilder<
  Executor01SingleSwapCallDataParams,
  Executor01DexCallDataParams
> {
  type = Executors.ONE;
  /**
   * Executor01 Flags:
   * switch (flag % 4):
   * case 0: don't instert fromAmount
   * case 1: sendEth equal to fromAmount
   * case 2: sendEth equal to fromAmount + insert fromAmount
   * case 3: insert fromAmount

   * switch (flag % 3):
   * case 0: don't check balance after swap
   * case 1: check eth balance after swap
   * case 2: check destToken balance after swap
   */
  protected buildSimpleSwapFlags(
    priceRoute: OptimalRate,
    exchangeParams: DexExchangeBuildParam[],
    routeIndex: number,
    swapIndex: number,
    swapExchangeIndex: number,
    exchangeParamIndex: number,
    maybeWethCallData?: DepositWithdrawReturn,
  ): { dexFlag: Flag; approveFlag: Flag } {
    const { srcToken, destToken } =
      priceRoute.bestRoute[routeIndex].swaps[swapIndex];
    const isEthSrc = isETHAddress(srcToken);
    const isEthDest = isETHAddress(destToken);

    const exchangeParam = exchangeParams[exchangeParamIndex];
    const {
      dexFuncHasRecipient,
      needWrapNative,
      needUnwrapNative,
      specialDexFlag,
      specialDexSupportsInsertFromAmount,
      swappedAmountNotPresentInExchangeData,
      sendEthButSupportsInsertFromAmount,
      executorIsDestReceiver,
    } = exchangeParam;

    const isWETHSrc =
      !!needUnwrapNative && this.dexHelper.config.isWETH(srcToken);
    const isWETHDest =
      !!needUnwrapNative && this.dexHelper.config.isWETH(destToken);

    const needWrap = needWrapNative && isEthSrc && maybeWethCallData?.deposit;
    const needUnwrap =
      needWrapNative && isEthDest && maybeWethCallData?.withdraw;
    const isSpecialDex =
      specialDexFlag !== undefined && specialDexFlag !== SpecialDex.DEFAULT;

    const forcePreventInsertFromAmount =
      swappedAmountNotPresentInExchangeData ||
      (isSpecialDex && !specialDexSupportsInsertFromAmount);

    let dexFlag = forcePreventInsertFromAmount
      ? Flag.DONT_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP
      : Flag.INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP; // 0 or 3
    let approveFlag =
      Flag.DONT_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP; // 0

    if (isEthSrc && !needWrap) {
      dexFlag = dexFuncHasRecipient
        ? !sendEthButSupportsInsertFromAmount
          ? Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP // 9
          : Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_PLUS_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP // 18
        : !sendEthButSupportsInsertFromAmount
        ? Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP // 5
        : Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_PLUS_INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP; // 14
    } else if (isEthDest && !needUnwrap) {
      dexFlag = forcePreventInsertFromAmount
        ? Flag.DONT_INSERT_FROM_AMOUNT_CHECK_ETH_BALANCE_AFTER_SWAP
        : Flag.INSERT_FROM_AMOUNT_CHECK_ETH_BALANCE_AFTER_SWAP; // 4 or 7
    } else if (
      !dexFuncHasRecipient ||
      // group fallback redirected to the executor — capture its real output
      // so the group threads it to the route-level forward
      executorIsDestReceiver ||
      (isEthDest && needUnwrap)
    ) {
      dexFlag = forcePreventInsertFromAmount
        ? Flag.DONT_INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP
        : Flag.INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP; // 8 or 11
    }

    // DEX operates on native ETH; we unwrap WETH to ETH before the call, then
    // check WETH src balance (should be 0) after. Some DEXes don't have a 1:1
    // ETH -> custom_ETH rate.
    if (isWETHSrc) {
      // Also insert the runtime fromAmount into the dex calldata when the dex
      // supports it: value is always the threaded amount, and split slicing can
      // drift a wei from the quoted amount — dexes that require
      // msg.value == amountIn (e.g. FluidDex) revert on the mismatch otherwise.
      dexFlag =
        sendEthButSupportsInsertFromAmount && !forcePreventInsertFromAmount
          ? Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_PLUS_INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP // 14
          : Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP; // 5
    } else if (isWETHDest) {
      // DEX returns native ETH; wrap after. Check ETH balance post-swap so the
      // wrap amount can be picked up from it.
      dexFlag = forcePreventInsertFromAmount
        ? Flag.DONT_INSERT_FROM_AMOUNT_CHECK_ETH_BALANCE_AFTER_SWAP
        : Flag.INSERT_FROM_AMOUNT_CHECK_ETH_BALANCE_AFTER_SWAP;
    }

    return {
      dexFlag,
      approveFlag,
    };
  }

  /**
   * Executor01 Flags:
   * switch (flag % 4):
   * case 0: don't insert fromAmount
   * case 1: sendEth equal to fromAmount
   * case 2: sendEth equal to fromAmount + insert fromAmount
   * case 3: insert fromAmount

   * switch (flag % 3):
   * case 0: don't check balance after swap
   * case 1: check eth balance after swap
   * case 2: check destToken balance after swap
   */
  // Executor01 doesn't support mega swap routes, flags are built for multi swap routes only here
  protected buildMultiMegaSwapFlags(
    priceRoute: OptimalRate,
    exchangeParams: DexExchangeBuildParam[],
    routeIndex: number,
    swapIndex: number,
    swapExchangeIndex: number,
    exchangeParamIndex: number,
    maybeWethCallData?: DepositWithdrawReturn,
  ): { dexFlag: Flag; approveFlag: Flag } {
    // same as for Executor02 multi flags, except forceBalanceOfCheck
    const swap = priceRoute.bestRoute[routeIndex].swaps[swapIndex];
    const { srcToken, destToken } = swap;
    const exchangeParam = exchangeParams[exchangeParamIndex];
    const {
      dexFuncHasRecipient,
      needWrapNative,
      needUnwrapNative,
      specialDexFlag,
      specialDexSupportsInsertFromAmount,
      swappedAmountNotPresentInExchangeData,
      sendEthButSupportsInsertFromAmount,
      executorIsDestReceiver,
    } = exchangeParam;

    const isLastSwap =
      swapIndex === priceRoute.bestRoute[routeIndex].swaps.length - 1;
    const isEthSrc = isETHAddress(srcToken);
    const isEthDest = isETHAddress(destToken);
    const isWETHSrc =
      !!needUnwrapNative && this.dexHelper.config.isWETH(srcToken);
    const isWETHDest =
      !!needUnwrapNative && this.dexHelper.config.isWETH(destToken);

    const isSpecialDex =
      specialDexFlag !== undefined && specialDexFlag !== SpecialDex.DEFAULT;

    const forcePreventInsertFromAmount =
      swappedAmountNotPresentInExchangeData ||
      (isSpecialDex && !specialDexSupportsInsertFromAmount);

    const needUnwrap =
      needWrapNative && isEthDest && maybeWethCallData?.withdraw;

    const forceBalanceOfCheck = isLastSwap
      ? !dexFuncHasRecipient || needUnwrap || !!executorIsDestReceiver
      : true;

    const needSendEth = isEthSrc && !needWrapNative;
    const needCheckEthBalance = isEthDest && !needWrapNative;

    const needCheckSrcTokenBalanceOf = needUnwrap && !isLastSwap;

    let dexFlag: Flag;
    let approveFlag =
      Flag.DONT_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP; // 0

    if (needSendEth) {
      const preventInsertForSendEth =
        forcePreventInsertFromAmount || !sendEthButSupportsInsertFromAmount;
      dexFlag = forceBalanceOfCheck
        ? preventInsertForSendEth
          ? Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP // 5
          : Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_PLUS_INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP // 14
        : dexFuncHasRecipient
        ? preventInsertForSendEth
          ? Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP // 9
          : Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_PLUS_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP // 18
        : preventInsertForSendEth
        ? Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP // 5
        : Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_PLUS_INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP; // 14
    } else if (needCheckEthBalance) {
      dexFlag =
        needCheckSrcTokenBalanceOf || forceBalanceOfCheck
          ? forcePreventInsertFromAmount && dexFuncHasRecipient
            ? Flag.DONT_INSERT_FROM_AMOUNT_CHECK_ETH_BALANCE_AFTER_SWAP // 4
            : Flag.INSERT_FROM_AMOUNT_CHECK_ETH_BALANCE_AFTER_SWAP // 7
          : forcePreventInsertFromAmount && dexFuncHasRecipient
          ? Flag.DONT_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP // 0
          : Flag.INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP; // 3
    } else {
      dexFlag =
        needCheckSrcTokenBalanceOf || forceBalanceOfCheck
          ? forcePreventInsertFromAmount
            ? Flag.DONT_INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP // 8
            : Flag.INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP // 11
          : forcePreventInsertFromAmount
          ? Flag.DONT_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP // 0
          : Flag.INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP; // 3
    }

    if (isWETHSrc) {
      // Also insert the runtime fromAmount into the dex calldata when the dex
      // supports it: value is always the threaded amount, and split slicing can
      // drift a wei from the quoted amount — dexes that require
      // msg.value == amountIn (e.g. FluidDex) revert on the mismatch otherwise.
      dexFlag =
        sendEthButSupportsInsertFromAmount && !forcePreventInsertFromAmount
          ? Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_PLUS_INSERT_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP // 14
          : Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP; // 5
    } else if (isWETHDest) {
      dexFlag = forcePreventInsertFromAmount
        ? Flag.DONT_INSERT_FROM_AMOUNT_CHECK_ETH_BALANCE_AFTER_SWAP
        : Flag.INSERT_FROM_AMOUNT_CHECK_ETH_BALANCE_AFTER_SWAP;
    }

    return {
      dexFlag,
      approveFlag,
    };
  }

  protected buildSingleSwapCallData(
    params: SingleSwapCallDataParams<Executor01SingleSwapCallDataParams>,
  ): string {
    const { priceRoute, index, exchangeParams, flags, maybeWethCallData } =
      params;

    let swapCallData = '';
    const swap = priceRoute.bestRoute[0].swaps[index];
    const curExchangeParam = exchangeParams[index];

    const dexCallData = this.buildDexCallData({
      priceRoute,
      routeIndex: 0,
      swapIndex: index,
      swapExchangeIndex: 0,
      exchangeParams,
      exchangeParamIndex: index,
      isLastSwap: index === priceRoute.bestRoute[0].swaps.length - 1,
      flag: flags.dexes[index],
    });

    const isWETHSrcUnwrap =
      !!curExchangeParam.needUnwrapNative &&
      this.dexHelper.config.isWETH(swap.srcToken);
    const isWETHDestWrap =
      !!curExchangeParam.needUnwrapNative &&
      this.dexHelper.config.isWETH(swap.destToken);

    if (isWETHSrcUnwrap) {
      const withdrawCallData = this.buildUnwrapEthCallData(
        this.getWETHAddress(curExchangeParam),
        this.erc20Interface.encodeFunctionData('withdraw', [
          swap.swapExchanges[0].srcAmount,
        ]),
      );
      swapCallData = hexConcat([withdrawCallData, dexCallData]);
    } else {
      swapCallData = hexConcat([dexCallData]);
    }

    if (isWETHDestWrap) {
      const depositCallData = this.buildWrapEthCallData(
        this.getWETHAddress(curExchangeParam),
        this.erc20Interface.encodeFunctionData('deposit'),
        Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP, // 9
      );
      swapCallData = hexConcat([swapCallData, depositCallData]);
    }

    if (curExchangeParam.transferSrcTokenBeforeSwap) {
      const transferCallData = this.buildTransferCallData(
        this.erc20Interface.encodeFunctionData('transfer', [
          curExchangeParam.transferSrcTokenBeforeSwap,
          swap.swapExchanges[0].srcAmount,
        ]),
        isETHAddress(swap.srcToken)
          ? this.getWETHAddress(curExchangeParam)
          : swap.srcToken.toLowerCase(),
      );

      swapCallData = hexConcat([transferCallData, swapCallData]);
    }

    if (
      flags.dexes[index] % 4 !== 1 && // not sendEth
      (!isETHAddress(swap.srcToken) ||
        (isETHAddress(swap.srcToken) && index !== 0)) &&
      !curExchangeParam.transferSrcTokenBeforeSwap &&
      !curExchangeParam.skipApproval &&
      curExchangeParam.approveData
    ) {
      const approveCallData = this.buildApproveCallData(
        curExchangeParam.approveData.target,
        curExchangeParam.approveData.token,
        flags.approves[index],
        curExchangeParam.permit2Approval,
      );

      swapCallData = hexConcat([approveCallData, swapCallData]);
    }

    if (curExchangeParam.needWrapNative && maybeWethCallData) {
      if (maybeWethCallData.deposit && isETHAddress(swap.srcToken)) {
        const prevExchangeParam = exchangeParams[index - 1];

        if (
          !prevExchangeParam ||
          (prevExchangeParam && !prevExchangeParam.needWrapNative)
        ) {
          let approveWethCalldata = '0x';
          if (
            curExchangeParam.approveData &&
            !curExchangeParam.transferSrcTokenBeforeSwap &&
            !curExchangeParam.skipApproval
          ) {
            approveWethCalldata = this.buildApproveCallData(
              curExchangeParam.approveData.target,
              curExchangeParam.approveData.token,
              flags.approves[index],
              curExchangeParam.permit2Approval,
            );
          }

          const depositCallData = this.buildWrapEthCallData(
            this.getWETHAddress(curExchangeParam),
            maybeWethCallData.deposit.calldata,
            Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP,
          );

          swapCallData = hexConcat([
            approveWethCalldata,
            depositCallData,
            swapCallData,
          ]);
        }
      }

      if (maybeWethCallData.withdraw && isETHAddress(swap.destToken)) {
        const nextExchangeParam = exchangeParams[index + 1];

        if (
          !nextExchangeParam ||
          (nextExchangeParam && !nextExchangeParam.needWrapNative)
        ) {
          const withdrawCallData = this.buildUnwrapEthCallData(
            this.getWETHAddress(curExchangeParam),
            maybeWethCallData.withdraw.calldata,
          );
          swapCallData = hexConcat([swapCallData, withdrawCallData]);
        }
      }
    }

    return swapCallData;
  }

  /**
   * Build a revertable fallback group (Style 2): a special-dex step (0xFF) whose calldata payload is
   * [tryLen(4)][fallbackLen(4)][try-block][fallback-block]. The try-block is the primary exchange's
   * per-swap calldata; the fallback-block is the alternative's, built by substituting the fallback
   * param at this hop and recomputing its flags. Executor01 runs the try-block in a self-call and,
   * on revert, runs the fallback-block from the original pre-group input.
   */
  protected buildRevertableGroup(
    params: SingleSwapCallDataParams<Executor01SingleSwapCallDataParams>,
  ): string {
    const { priceRoute, index, exchangeParams, maybeWethCallData } = params;
    const fallbackParam = exchangeParams[index].fallbackParam;

    // Defensive: only reachable when a fallback is present.
    if (!fallbackParam) {
      return this.buildSingleSwapCallData(params);
    }

    // Mixed wrap-ness on an ETH-dest hop (raw-native primary vs WETH-based
    // fallback or the reverse): final hops are normalized below via the
    // fallback unit's unwrap / appended native send, mid-route hops further down.
    const groupSwap = priceRoute.bestRoute[0].swaps[index];
    const isLastSwapHop = index === priceRoute.bestRoute[0].swaps.length - 1;
    const mixedEthDestWethFallback =
      isETHAddress(groupSwap.destToken) &&
      !exchangeParams[index].needWrapNative &&
      Boolean(fallbackParam.needWrapNative);

    // try-block: the primary's normal per-swap calldata (approve/wrap/swap, contiguous).
    const tryBlock = this.buildSingleSwapCallData(params);

    // fallback-block: substitute the fallback param at this hop and recompute flags for it.
    const fallbackExchangeParams = exchangeParams.slice();
    fallbackExchangeParams[index] = fallbackParam;
    const fallbackFlags = this.buildFlags(
      priceRoute,
      fallbackExchangeParams,
      maybeWethCallData,
    );
    let fallbackBlock = this.buildSingleSwapCallData({
      ...params,
      exchangeParams: fallbackExchangeParams,
      flags: fallbackFlags,
    });

    // Recipient-capable primary (buildByteCode appends no route-level
    // forward) with a fallback whose output stays on the executor: append
    // the executor->Augustus forward inside the fallback block, amount
    // inserted from the threaded fromAmount.
    if (
      isLastSwapHop &&
      !isETHAddress(priceRoute.destToken) &&
      exchangeParams[index].dexFuncHasRecipient &&
      !fallbackParam.dexFuncHasRecipient
    ) {
      const transferCallData = this.buildTransferCallData(
        this.erc20Interface.encodeFunctionData('transfer', [
          this.dexHelper.config.data.augustusV6Address,
          priceRoute.destAmount,
        ]),
        priceRoute.destToken,
      );
      fallbackBlock = hexConcat([fallbackBlock, transferCallData]);
    }

    // Final-hop ETH-dest mixed wrap-ness: the raw-native primary delivers to
    // Augustus itself while the WETH-based fallback unwraps onto the executor.
    // Append the native send inside the fallback block (amount = threaded
    // fromAmount); buildByteCode suppresses its route-level send for this shape.
    if (
      mixedEthDestWethFallback &&
      isLastSwapHop &&
      exchangeParams[index].dexFuncHasRecipient
    ) {
      fallbackBlock = hexConcat([
        fallbackBlock,
        this.buildFinalSpecialFlagCalldata(),
      ]);
    }

    // Mid-route ETH-dest mixed wrap-ness: make the fallback block end in the
    // token form the primary threads to the next hop (WETH only when a
    // needWrapNative primary precedes a needWrapNative hop) — unwrap a
    // WETH-holding fallback, wrap a raw-native one.
    if (!isLastSwapHop && isETHAddress(groupSwap.destToken)) {
      const nextParam = exchangeParams[index + 1];
      const unitEndsInWeth = (param: DexExchangeBuildParam): boolean =>
        Boolean(param.needWrapNative) &&
        !(
          Boolean(param.needWrapNative) &&
          !!maybeWethCallData?.withdraw &&
          (!nextParam || !nextParam.needWrapNative)
        );
      const tryEndsInWeth = unitEndsInWeth(exchangeParams[index]);
      const fallbackEndsInWeth = unitEndsInWeth(fallbackParam);

      if (tryEndsInWeth !== fallbackEndsInWeth) {
        fallbackBlock = hexConcat([
          fallbackBlock,
          fallbackEndsInWeth
            ? this.buildUnwrapEthCallData(
                this.getWETHAddress(fallbackParam),
                this.erc20Interface.encodeFunctionData('withdraw', [
                  groupSwap.swapExchanges[0].destAmount,
                ]),
              )
            : this.buildWrapEthCallData(
                this.getWETHAddress(fallbackParam),
                this.erc20Interface.encodeFunctionData('deposit'),
                Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP, // 9
              ),
        ]);
      }
    }

    // payload = [tryLen(4)][fallbackLen(4)][try-block][fallback-block]
    const payload = hexConcat([
      hexZeroPad(hexlify(hexDataLength(tryBlock)), 4),
      hexZeroPad(hexlify(hexDataLength(fallbackBlock)), 4),
      tryBlock,
      fallbackBlock,
    ]);

    // Standard metadata packing; specialDexFlag = 0xFF marks the group. target/flag unused.
    return this.buildCallData(
      ZEROS_20_BYTES,
      payload,
      0, // fromAmountPos
      0, // destTokenPos
      SpecialDex.REVERTABLE_FALLBACK_GROUP,
      Flag.DONT_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP,
      0, // toAmountPos
      0, // returnAmountPos (unused by the group branch)
    );
  }

  protected buildDexCallData(
    params: DexCallDataParams<Executor01DexCallDataParams>,
  ): string {
    const {
      priceRoute,
      exchangeParamIndex,
      exchangeParams,
      routeIndex,
      swapIndex,
      flag,
      swapExchangeIndex,
    } = params;

    const dontCheckBalanceAfterSwap = flag % 3 === 0;
    const checkDestTokenBalanceAfterSwap = flag % 3 === 2;
    const insertFromAmount = flag % 4 === 3 || flag % 4 === 2;
    const exchangeParam = exchangeParams[exchangeParamIndex];
    const swap = priceRoute.bestRoute[routeIndex].swaps[swapIndex];
    let {
      exchangeData,
      specialDexFlag,
      amountsPacked128 = false,
    } = exchangeParam;

    const returnAmountPos =
      exchangeParam.returnAmountPos !== undefined
        ? exchangeParam.returnAmountPos
        : DEFAULT_RETURN_AMOUNT_POS;

    let destTokenPos = 0;
    if (checkDestTokenBalanceAfterSwap && !dontCheckBalanceAfterSwap) {
      const destTokenAddr = isETHAddress(swap.destToken)
        ? this.getWETHAddress(exchangeParam)
        : swap.destToken.toLowerCase();

      if (exchangeParam.strictExchangeData) {
        destTokenPos = this.findTokenPosInStrictCallData(
          exchangeData,
          destTokenAddr,
        );
      } else {
        exchangeData = this.addTokenAddressToCallData(
          exchangeData,
          destTokenAddr,
        );
        const destTokenAddrIndex = exchangeData
          .replace('0x', '')
          .indexOf(destTokenAddr.replace('0x', ''));
        destTokenPos = (destTokenAddrIndex - 24) / 2;
      }
    }

    let fromAmountPos = 0;
    if (insertFromAmount) {
      if (exchangeParam.insertFromAmountPos) {
        fromAmountPos = exchangeParam.insertFromAmountPos;
      } else {
        fromAmountPos = this.findAmountPosWithFallback(
          exchangeData,
          swap.swapExchanges[swapExchangeIndex].srcAmount,
          amountsPacked128,
        );
      }
    }

    const finalFlag = amountsPacked128 ? this.applyIs128(flag) : flag;

    return this.buildCallData(
      exchangeParam.targetExchange,
      exchangeData,
      fromAmountPos,
      destTokenPos,
      specialDexFlag || SpecialDex.DEFAULT,
      finalFlag as Flag,
      undefined,
      returnAmountPos,
    );
  }

  public getAddress(): string {
    return this.dexHelper.config.data.executorsAddresses![Executors.ONE];
  }

  public buildByteCode(
    priceRoute: OptimalRate,
    exchangeParams: DexExchangeBuildParam[],
    sender: string,
    maybeWethCallData?: DepositWithdrawReturn,
  ): string {
    const flags = this.buildFlags(
      priceRoute,
      exchangeParams,
      maybeWethCallData,
    );

    let swapsCalldata = exchangeParams.reduce<string>((acc, ep, index) => {
      const callDataParams = {
        priceRoute,
        exchangeParams,
        index,
        flags,
        sender,
        maybeWethCallData,
      };
      const stepCallData = ep.fallbackParam
        ? this.buildRevertableGroup(callDataParams)
        : this.buildSingleSwapCallData(callDataParams);
      return hexConcat([acc, stepCallData]);
    }, '0x');

    if (
      !exchangeParams[exchangeParams.length - 1].dexFuncHasRecipient &&
      !isETHAddress(priceRoute.destToken)
    ) {
      const transferCallData = this.buildTransferCallData(
        this.erc20Interface.encodeFunctionData('transfer', [
          this.dexHelper.config.data.augustusV6Address,
          priceRoute.destAmount,
        ]),
        priceRoute.destToken,
      );

      swapsCalldata = hexConcat([swapsCalldata, transferCallData]);
    }

    // The group already sends the fallback's native output inside its block
    // (see buildRevertableGroup); a route-level send here would also run
    // after the try branch, with an unthreaded fromAmount.
    const lastParam = exchangeParams[exchangeParams.length - 1];
    const groupHandlesNativeSend =
      isETHAddress(priceRoute.destToken) &&
      !!lastParam.fallbackParam &&
      Boolean(lastParam.fallbackParam.needWrapNative) &&
      !lastParam.needWrapNative &&
      lastParam.dexFuncHasRecipient;

    if (
      !groupHandlesNativeSend &&
      ((maybeWethCallData?.withdraw && isETHAddress(priceRoute.destToken)) ||
        (!exchangeParams[exchangeParams.length - 1].dexFuncHasRecipient &&
          isETHAddress(priceRoute.destToken)))
    ) {
      const finalSpecialFlagCalldata = this.buildFinalSpecialFlagCalldata();
      swapsCalldata = hexConcat([swapsCalldata, finalSpecialFlagCalldata]);
    }

    return solidityPack(
      ['bytes32', 'bytes', 'bytes'],
      [
        hexZeroPad(hexlify(32), 32), // calldata offset
        hexZeroPad(
          hexlify(hexDataLength(swapsCalldata) + BYTES_64_LENGTH), // calldata length  (64 bytes = bytes12(0) + msg.sender)
          32,
        ),
        swapsCalldata, // // calldata
      ],
    );
  }
}
