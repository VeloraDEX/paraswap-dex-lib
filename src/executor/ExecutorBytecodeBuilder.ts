import { Interface } from '@ethersproject/abi';
import { IDexHelper } from '../dex-helper';
import ERC20ABI from '../abi/erc20.json';
import Permit2Abi from '../abi/permit2.json';
import { BigNumber, ethers } from 'ethers';
import {
  Address,
  OptimalRate,
  OptimalSwap,
  OptimalSwapExchange,
} from '@paraswap/core';
import { DepositWithdrawReturn } from '../dex/weth/types';
import { isETHAddress } from '../utils';
import {
  APPROVE_CALLDATA_DEST_TOKEN_POS,
  BYTES_28_LENGTH,
  EXECUTOR_01_02_FUNCTION_CALL_DATA_TYPES,
  EXECUTOR_03_FUNCTION_CALL_DATA_TYPES,
  DEFAULT_RETURN_AMOUNT_POS,
  WRAP_UNWRAP_FROM_AMOUNT_POS,
  ZEROS_12_BYTES,
  ZEROS_28_BYTES,
  ZEROS_4_BYTES,
  DISABLED_MAX_UNIT_APPROVAL_TOKENS,
  BYTES_64_LENGTH,
  FUNCTION_SELECTOR_LENGTH,
} from './constants';
import { Executors, Flag, SpecialDex } from './types';
import { MAX_UINT, Network, PERMIT2_ADDRESS } from '../constants';
import { DexExchangeBuildParam, DexExchangeParam } from '../types';
import { BI_MAX_UINT160, BI_MAX_UINT48 } from '../bigint-constants';

const {
  utils: { hexlify, hexDataLength, hexConcat, hexZeroPad, solidityPack },
} = ethers;

const MAX_UINT48 = BI_MAX_UINT48.toString();
const MAX_UINT160 = BI_MAX_UINT160.toString();

export type SingleSwapCallDataParams<T> = {
  priceRoute: OptimalRate;
  exchangeParams: DexExchangeBuildParam[];
  index: number;
  flags: { approves: Flag[]; dexes: Flag[]; wrap: Flag };
  sender: string;
  maybeWethCallData?: DepositWithdrawReturn;
} & T;

export type DexCallDataParams<T> = {
  priceRoute: OptimalRate;
  routeIndex: number;
  swapIndex: number;
  swapExchangeIndex: number;
  exchangeParams: DexExchangeBuildParam[];
  exchangeParamIndex: number;
  isLastSwap: boolean;
  flag: Flag;
} & T;

export abstract class ExecutorBytecodeBuilder<S = {}, D = {}> {
  type!: Executors;
  erc20Interface: Interface;
  permit2Interface: Interface;

  constructor(protected dexHelper: IDexHelper) {
    this.erc20Interface = new Interface(ERC20ABI);
    this.permit2Interface = new Interface(Permit2Abi);
  }

  protected buildSimpleSwapFlags(
    priceRoute: OptimalRate,
    exchangeParams: DexExchangeBuildParam[],
    routeIndex: number,
    swapIndex: number,
    swapExchangeIndex: number,
    exchangeParamIndex: number,
    maybeWethCallData?: DepositWithdrawReturn,
  ): {
    dexFlag: Flag;
    approveFlag: Flag;
  } {
    return {
      dexFlag:
        Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP,
      approveFlag: 0,
    };
  }

  protected buildMultiMegaSwapFlags(
    priceRoute: OptimalRate,
    exchangeParams: DexExchangeBuildParam[],
    routeIndex: number,
    swapIndex: number,
    swapExchangeIndex: number,
    exchangeParamIndex: number,
    maybeWethCallData?: DepositWithdrawReturn,
  ): {
    dexFlag: Flag;
    approveFlag: Flag;
  } {
    return {
      dexFlag:
        Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_CHECK_SRC_TOKEN_BALANCE_AFTER_SWAP,
      approveFlag: 0,
    };
  }

  public abstract buildByteCode(
    priceRoute: OptimalRate,
    exchangeParams: DexExchangeBuildParam[],
    sender: string,
    maybeWethCallData?: DepositWithdrawReturn,
  ): string;

  public abstract getAddress(): string;

  protected buildSingleSwapCallData(
    params: SingleSwapCallDataParams<S>,
  ): string {
    return '0x';
  }

  protected buildDexCallData(params: DexCallDataParams<D>): string {
    return '0x';
  }

  protected buildApproveCallData(
    spender: string,
    tokenAddr: Address,
    flag: Flag,
    permit2 = false,
    amount = MAX_UINT,
  ): string {
    if (permit2) {
      return this.buildPermit2CallData(spender, tokenAddr, flag);
    }

    let approveCalldata = this.erc20Interface.encodeFunctionData('approve', [
      spender,
      amount,
    ]);

    // as approval given only for MAX_UNIT or 0, no need to use insertFromAmount flag
    const checkSrcTokenBalance = flag % 3 === 2;

    if (checkSrcTokenBalance) {
      approveCalldata = hexConcat([approveCalldata, ZEROS_12_BYTES, tokenAddr]);
    }

    let approvalCalldata = this.buildCallData(
      tokenAddr,
      approveCalldata,
      0,
      APPROVE_CALLDATA_DEST_TOKEN_POS,
      SpecialDex.DEFAULT,
      flag,
    );

    // add additional approval 0 for special cases
    if (
      amount !== '0' &&
      DISABLED_MAX_UNIT_APPROVAL_TOKENS?.[
        this.dexHelper.config.data.network as Network
      ]?.includes(tokenAddr)
    ) {
      approvalCalldata = hexConcat([
        this.buildApproveCallData(
          spender,
          tokenAddr,
          Flag.DONT_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP,
          false,
          '0',
        ),
        approvalCalldata,
      ]);
    }

    return approvalCalldata;
  }

  protected buildPermit2CallData(
    spender: string,
    tokenAddr: Address,
    flag: Flag,
  ): string {
    // first, give approval for Permit2 on the token contract
    // (with this approval, Permit2 contract can invoke safeTransferFrom on the token)
    let approveData = this.erc20Interface.encodeFunctionData('approve', [
      PERMIT2_ADDRESS,
      MAX_UINT,
    ]);

    let approvalCalldata = this.buildCallData(
      tokenAddr,
      approveData,
      0,
      APPROVE_CALLDATA_DEST_TOKEN_POS,
      SpecialDex.DEFAULT,
      Flag.DONT_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP,
    );

    // add additional approval 0 for special cases
    if (
      DISABLED_MAX_UNIT_APPROVAL_TOKENS?.[
        this.dexHelper.config.data.network as Network
      ]?.includes(tokenAddr)
    ) {
      let resetApprove = this.erc20Interface.encodeFunctionData('approve', [
        PERMIT2_ADDRESS,
        0,
      ]);

      approvalCalldata = hexConcat([
        this.buildCallData(
          tokenAddr,
          resetApprove,
          0,
          APPROVE_CALLDATA_DEST_TOKEN_POS,
          SpecialDex.DEFAULT,
          Flag.DONT_INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP,
        ),
        approvalCalldata,
      ]);
    }

    // second, give approval for spender on Permit2 contract
    // (with this approval, spender can interact with Permit2 on behalf of the executor)
    let permit2Data = this.permit2Interface.encodeFunctionData('approve', [
      tokenAddr,
      spender,
      MAX_UINT160,
      MAX_UINT48,
    ]);

    let permit2Calldata = this.buildCallData(
      PERMIT2_ADDRESS,
      permit2Data,
      0,
      APPROVE_CALLDATA_DEST_TOKEN_POS,
      SpecialDex.DEFAULT,
      flag,
    );

    // as approval given only for MAX_UNIT or 0, no need to use insertFromAmount flag
    const checkSrcTokenBalance = flag % 3 === 2;

    if (checkSrcTokenBalance) {
      permit2Calldata = hexConcat([permit2Calldata, ZEROS_12_BYTES, tokenAddr]);
    }

    return hexConcat([approvalCalldata, permit2Calldata]);
  }

  protected findAmountPosInCalldata(
    exchangeData: string,
    encodedAmount: string,
  ): number {
    const rawCalldata = exchangeData.replace('0x', '');
    const rawAmount = encodedAmount.replace('0x', '');

    let amountIndex = -1;
    for (
      let idx = rawCalldata.indexOf(rawAmount);
      idx !== -1;
      idx = rawCalldata.indexOf(rawAmount, idx + 1)
    ) {
      if ((idx - FUNCTION_SELECTOR_LENGTH) % BYTES_64_LENGTH === 0) {
        amountIndex = idx;
        break;
      }
      if (idx % 2 === 0) {
        this.dexHelper
          .getLogger(`ExecutorBytecodeBuilder`)
          .warn(
            `findAmountPosInCalldata: amount found at idx=${idx} (byte-aligned) but not on ABI word boundary. rawCalldata=${rawCalldata}, rawAmount=${rawAmount}`,
          );
      }
    }

    return (amountIndex !== -1 ? amountIndex : exchangeData.length) / 2;
  }

  protected applyIs128(flag: number): number {
    return flag | 0x8000;
  }

  protected findAmountPosWithFallback(
    exchangeData: string,
    amount: string,
    is128: boolean,
  ): number {
    if (is128) {
      return this.findAmount128PosInCalldata(exchangeData, amount);
    }

    const positiveEncoded = ethers.utils.defaultAbiCoder.encode(
      ['uint256'],
      [amount],
    );
    let pos = this.findAmountPosInCalldata(exchangeData, positiveEncoded);

    if (pos >= exchangeData.length / 2) {
      const negativeEncoded = ethers.utils.defaultAbiCoder.encode(
        ['int256'],
        [BigNumber.from(amount).mul(-1)],
      );
      pos = this.findAmountPosInCalldata(exchangeData, negativeEncoded);
    }

    return pos;
  }

  private findAmount128PosInCalldata(
    exchangeData: string,
    amount: string,
  ): number {
    const rawCalldata = exchangeData.replace('0x', '');
    const amountBN = BigNumber.from(amount);

    const positiveHex = hexZeroPad(
      amountBN.toTwos(128).toHexString(),
      16,
    ).replace('0x', '');
    let idx = this.findByteAligned(rawCalldata, positiveHex);

    if (idx === -1) {
      const negativeHex = hexZeroPad(
        amountBN.mul(-1).toTwos(128).toHexString(),
        16,
      ).replace('0x', '');
      idx = this.findByteAligned(rawCalldata, negativeHex);
    }

    if (idx !== -1) {
      const slotPos = idx / 2 - 16;
      if (slotPos >= 0) {
        return slotPos;
      }
    }

    return exchangeData.length / 2;
  }

  private findByteAligned(rawCalldata: string, pattern: string): number {
    for (
      let idx = rawCalldata.indexOf(pattern);
      idx !== -1;
      idx = rawCalldata.indexOf(pattern, idx + 1)
    ) {
      if (idx % 2 === 0) return idx;
    }
    return -1;
  }

  protected buildWrapEthCallData(
    wethAddress: string,
    depositCallData: string,
    flag: Flag,
    destTokenPos = 0,
  ): string {
    return this.buildCallData(
      wethAddress,
      depositCallData,
      WRAP_UNWRAP_FROM_AMOUNT_POS,
      destTokenPos,
      SpecialDex.DEFAULT,
      flag,
    );
  }

  protected buildUnwrapEthCallData(
    wethAddress: string,
    withdrawCallData: string,
  ): string {
    return this.buildCallData(
      wethAddress, // weth address
      withdrawCallData,
      WRAP_UNWRAP_FROM_AMOUNT_POS,
      0,
      SpecialDex.DEFAULT,
      Flag.INSERT_FROM_AMOUNT_CHECK_ETH_BALANCE_AFTER_SWAP, // 7
      hexDataLength(withdrawCallData),
    );
  }

  protected buildTransferCallData(
    transferCallData: string,
    tokenAddr: Address,
  ): string {
    return this.buildCallData(
      tokenAddr,
      transferCallData,
      36,
      0,
      SpecialDex.DEFAULT,
      Flag.INSERT_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP, // 3
      hexDataLength(transferCallData),
    );
  }

  protected buildFinalSpecialFlagCalldata(): string {
    return this.buildCallData(
      this.dexHelper.config.data.augustusV6Address!, // augustus v6 address
      ZEROS_4_BYTES,
      0,
      0,
      SpecialDex.SEND_NATIVE,
      Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP, // 9
    );
  }

  buildCallData(
    tokenAddress: string,
    calldata: string,
    fromAmountPos: number,
    destTokenPos: number,
    specialDexFlag: SpecialDex,
    flag: Flag,
    toAmountPos = 0,
    returnAmountPos = DEFAULT_RETURN_AMOUNT_POS,
  ): string {
    const builder =
      this.type !== Executors.THREE
        ? this.buildExecutor0102CallData.bind(this)
        : this.buildExecutor03CallData.bind(this);

    return builder(
      tokenAddress,
      calldata,
      fromAmountPos,
      destTokenPos,
      specialDexFlag,
      flag,
      toAmountPos,
      returnAmountPos,
    );
  }

  private buildExecutor0102CallData(
    tokenAddress: string,
    calldata: string,
    fromAmountPos: number,
    destTokenPos: number,
    specialDexFlag: SpecialDex,
    flag: Flag,
    toAmountPos = 0, // not used for Executor01 and Executor02, just to follow the same interface
    returnAmountPos = DEFAULT_RETURN_AMOUNT_POS,
  ) {
    return solidityPack(EXECUTOR_01_02_FUNCTION_CALL_DATA_TYPES, [
      tokenAddress, // token address
      hexZeroPad(hexlify(hexDataLength(calldata) + BYTES_28_LENGTH), 4), // calldata length + bytes28(0)
      hexZeroPad(hexlify(fromAmountPos), 2), // fromAmountPos
      hexZeroPad(hexlify(destTokenPos), 2), // destTokenPos
      hexZeroPad(hexlify(returnAmountPos), 1), // returnAmountPos
      hexZeroPad(hexlify(specialDexFlag), 1), // special
      hexZeroPad(hexlify(flag), 2), // flag
      ZEROS_28_BYTES, // bytes28(0)
      calldata, // calldata
    ]);
  }

  private buildExecutor03CallData(
    tokenAddress: string,
    calldata: string,
    fromAmountPos: number,
    destTokenPos: number,
    specialDexFlag: SpecialDex,
    flag: Flag,
    toAmountPos = 0,
  ) {
    return solidityPack(EXECUTOR_03_FUNCTION_CALL_DATA_TYPES, [
      tokenAddress, // token address
      hexZeroPad(hexlify(hexDataLength(calldata) + BYTES_28_LENGTH), 2), // calldata length + bytes28(0)
      hexZeroPad(hexlify(toAmountPos), 2), // toAmountPos
      hexZeroPad(hexlify(fromAmountPos), 2), // fromAmountPos
      hexZeroPad(hexlify(destTokenPos), 2), // destTokenPos
      hexZeroPad(hexlify(specialDexFlag), 2), // special
      hexZeroPad(hexlify(flag), 2), // flag
      ZEROS_28_BYTES, // bytes28(0)
      calldata, // calldata
    ]);
  }

  protected buildFlags(
    priceRoute: OptimalRate,
    exchangeParams: DexExchangeBuildParam[],
    maybeWethCallData?: DepositWithdrawReturn,
  ): { approves: Flag[]; dexes: Flag[]; wrap: Flag } {
    const isMegaSwap = priceRoute.bestRoute.length > 1;
    const isMultiSwap = !isMegaSwap && priceRoute.bestRoute[0].swaps.length > 1;

    const buildFlagsMethod =
      isMultiSwap || isMegaSwap
        ? this.buildMultiMegaSwapFlags.bind(this)
        : this.buildSimpleSwapFlags.bind(this);

    let exchangeParamIndex = 0;
    let flags: { dexes: Flag[]; approves: Flag[] } = {
      dexes: [],
      approves: [],
    };

    priceRoute.bestRoute.map((route, routeIndex) => {
      route.swaps.map((swap, swapIndex) => {
        swap.swapExchanges.map((swapExchange, swapExchangeIndex) => {
          const { dexFlag, approveFlag } = buildFlagsMethod(
            priceRoute,
            exchangeParams,
            routeIndex,
            swapIndex,
            swapExchangeIndex,
            exchangeParamIndex,
            maybeWethCallData,
          );

          flags.dexes.push(dexFlag);
          flags.approves.push(approveFlag);

          exchangeParamIndex++;
        });
      });
    });

    return {
      ...flags,
      wrap:
        isETHAddress(priceRoute.srcToken) && maybeWethCallData?.deposit
          ? Flag.SEND_ETH_EQUAL_TO_FROM_AMOUNT_DONT_CHECK_BALANCE_AFTER_SWAP // 9
          : Flag.INSERT_FROM_AMOUNT_CHECK_ETH_BALANCE_AFTER_SWAP, // 7
    };
  }

  // Position of the 32 byte word that ends with `tokenAddr`. Nothing can be
  // appended to strict exchangeData, so the token has to be there already.
  protected findTokenPosInStrictCallData(
    callData: string,
    tokenAddr: Address,
  ): number {
    const data = callData.slice(2).toLowerCase();
    const token = tokenAddr.slice(2).toLowerCase();
    // An earlier match can start in the first 12 bytes or at a nibble
    // boundary. Either is unusable as the end of a 32-byte token word.
    let tokenAddrIndex = data.indexOf(token, 24);
    while (tokenAddrIndex !== -1 && tokenAddrIndex % 2 !== 0) {
      tokenAddrIndex = data.indexOf(token, tokenAddrIndex + 1);
    }
    if (tokenAddrIndex === -1) {
      throw new Error(
        `Token ${tokenAddr} cannot be located in strict exchangeData`,
      );
    }

    return (tokenAddrIndex - 24) / 2;
  }

  addTokenAddressToCallData(callData: string, tokenAddr: Address): string {
    const isTokenInCallData = callData
      .replace('0x', '')
      .indexOf(tokenAddr.replace('0x', ''));

    if (isTokenInCallData === -1) {
      callData = hexConcat([callData, ZEROS_12_BYTES, tokenAddr]);
    }

    return callData;
  }

  getApprovalTokenAndTarget(
    swap: OptimalSwap,
    exchangeParam: DexExchangeParam,
  ): { target: string; token: Address } | null {
    if (exchangeParam.skipApproval) return null;

    const target = exchangeParam.spender || exchangeParam.targetExchange;

    // WETH src gets unwrapped to ETH before the DEX call; nothing to approve.
    if (
      exchangeParam.needUnwrapNative &&
      this.dexHelper.config.isWETH(swap.srcToken)
    ) {
      return null;
    }

    if (
      !isETHAddress(swap.srcToken) &&
      !exchangeParam.transferSrcTokenBeforeSwap
    ) {
      return {
        token: swap.srcToken,
        target,
      };
    }

    if (exchangeParam.needWrapNative && isETHAddress(swap.srcToken)) {
      return {
        token: this.getWETHAddress(exchangeParam),
        target,
      };
    }

    return null;
  }

  protected getWETHAddress(exchangeParam: DexExchangeParam): string {
    const { wethAddress } = exchangeParam;
    return (
      wethAddress ||
      this.dexHelper.config.data.wrappedNativeTokenAddress.toLowerCase()
    );
  }
}
