import { Interface } from '@ethersproject/abi';
import { hexDataLength, hexDataSlice, defaultAbiCoder } from 'ethers/lib/utils';
import { DeepReadonly } from 'ts-essentials';
import { BlockHeader } from 'web3-eth';
import { SwapSide } from '../../constants';
import { Log } from '../../types';
import { extractSuccessAndValue, uint256ToBigInt } from '../../lib/decoders';
import { MultiCallParams } from '../../lib/multi-wrapper';
import ABI from '../../abi/oswap/multi-asset.abi.json';
import { OSwapEventPool } from './oswap-pool';
import { OSwapPoolState } from './types';

const iface = new Interface(ABI);
const SCALE = 10n ** 36n;

// The older Ethena deployment omits baseAssetDecimals from the getter.
// Both deployed layouts share the first seven fields and end with the adapter.
function decodeConfig(data: Parameters<typeof extractSuccessAndValue>[0]) {
  const [success, raw] = extractSuccessAndValue(data);
  const length = hexDataLength(raw);
  if (!success || (length !== 8 * 32 && length !== 9 * 32)) {
    throw new Error('Unsupported ARM base asset configuration');
  }
  const values = defaultAbiCoder.decode(
    ['uint128', 'uint128', 'uint128', 'uint128', 'uint128', 'uint128', 'bool'],
    raw,
  );
  return {
    buyPrice: values[0].toString(),
    sellPrice: values[1].toString(),
    buyLiquidityRemaining: values[2].toString(),
    sellLiquidityRemaining: values[3].toString(),
    peggedToLiquidityAsset: values[6] as boolean,
    adapter: defaultAbiCoder.decode(
      ['address'],
      hexDataSlice(raw, length - 32),
    )[0] as string,
  };
}

export class OSwapMultiAssetPool extends OSwapEventPool {
  // Refresh once per event block, including events for another base asset:
  // all pairs share liquidity and the withdrawal reserve.
  protected async processBlockLogs(
    state: DeepReadonly<OSwapPoolState>,
    logs: Readonly<Log>[],
    blockHeader: Readonly<BlockHeader>,
  ): Promise<DeepReadonly<OSwapPoolState> | null> {
    const armTopic = `0x${this.pool.address.slice(2).padStart(64, '0')}`;
    const transferTopic = this.iERC20.getEventTopic('Transfer');
    const relevant = logs.some(
      log =>
        log.address.toLowerCase() === this.pool.address ||
        (log.topics[0] === transferTopic &&
          (log.topics[1]?.toLowerCase() === armTopic ||
            log.topics[2]?.toLowerCase() === armTopic)),
    );
    return relevant ? this.generateState(blockHeader.number) : null;
  }

  async generateState(blockNumber: number): Promise<OSwapPoolState> {
    const calls: MultiCallParams<Partial<OSwapPoolState>>[] = [
      {
        target: this.pool.address,
        callData: iface.encodeFunctionData('baseAssetConfigs', [
          this.pool.token1,
        ]),
        decodeFunction: decodeConfig,
      },
      {
        target: this.pool.address,
        callData: iface.encodeFunctionData('getReserves', [this.pool.token1]),
        decodeFunction: data => {
          const [success, raw] = extractSuccessAndValue(data);
          if (!success) throw new Error('Failed ARM reserve read');
          const values = iface.decodeFunctionResult('getReserves', raw);
          return {
            balance0: values[0].toString(),
            balance1: values[1].toString(),
          };
        },
      },
      {
        target: this.pool.address,
        callData: iface.encodeFunctionData('paused'),
        decodeFunction: data => {
          const [success, raw] = extractSuccessAndValue(data);
          if (!success) throw new Error('Failed ARM pause read');
          return {
            paused: iface.decodeFunctionResult('paused', raw)[0] as boolean,
          };
        },
      },
    ];
    const results = await this.dexHelper.multiWrapper.aggregate(
      calls,
      blockNumber,
    );
    return Object.assign(
      {
        traderate0: '0',
        traderate1: '0',
        balance0: '0',
        balance1: '0',
        withdrawsQueued: '0',
        withdrawsClaimed: '0',
      },
      ...results,
    );
  }

  async getStateOrGenerate(blockNumber: number): Promise<OSwapPoolState> {
    // Lending maxWithdraw and adapter conversion rates can change without an
    // ARM event. Always use a snapshot at the requested block, never a stale
    // event balance. Reuse only a snapshot from exactly the requested block.
    if (this.getStateBlockNumber() === blockNumber) {
      const cached = this.getState(blockNumber);
      if (cached) return cached;
    }
    const state = await this.generateState(blockNumber);
    this.setState(state, blockNumber);
    return state;
  }

  async prices(
    state: OSwapPoolState,
    fromLiquidity: boolean,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
  ): Promise<bigint[]> {
    if (state.paused || !state.adapter || /^0x0{40}$/i.test(state.adapter)) {
      return amounts.map(() => 0n);
    }
    const isSell = side === SwapSide.SELL;
    const toShares = isSell ? fromLiquidity : !fromLiquidity;
    let converted: bigint[];
    if (state.peggedToLiquidityAsset) {
      const liquidityDecimals = this.pool.token0Decimals ?? 18;
      const baseDecimals = this.pool.token1Decimals ?? 18;
      const [inputDecimals, outputDecimals] = toShares
        ? [liquidityDecimals, baseDecimals]
        : [baseDecimals, liquidityDecimals];
      converted = amounts.map(
        amount =>
          (amount * 10n ** BigInt(outputDecimals)) /
          10n ** BigInt(inputDecimals),
      );
    } else {
      // Query the adapter for each amount, preserving its exact rounding and
      // time-dependent exchange rate (including sUSDe profit vesting).
      const method = toShares ? 'convertToShares' : 'convertToAssets';
      converted = await this.dexHelper.multiWrapper.aggregate<bigint>(
        amounts.map(amount => ({
          target: state.adapter!,
          callData: iface.encodeFunctionData(method, [amount.toString()]),
          decodeFunction: uint256ToBigInt,
        })),
        blockNumber,
      );
    }
    const buy = BigInt(state.buyPrice!);
    const sell = BigInt(state.sellPrice!);
    if (buy === 0n || sell === 0n) return amounts.map(() => 0n);
    return amounts.map((amount, i) => {
      if (amount === 0n) return 0n;
      const price = isSell
        ? fromLiquidity
          ? (converted[i] * SCALE) / sell
          : (converted[i] * buy) / SCALE
        : fromLiquidity
        ? (converted[i] * sell) / SCALE + 3n
        : (converted[i] * SCALE) / buy + 3n;
      const output = isSell ? price : amount;
      // The first amount is the unit quote and does not require liquidity.
      if (i !== 0) {
        const reserve = BigInt(fromLiquidity ? state.balance1 : state.balance0);
        const limit = BigInt(
          fromLiquidity
            ? state.sellLiquidityRemaining!
            : state.buyLiquidityRemaining!,
        );
        if (output > reserve || output > limit) return 0n;
      }
      return price;
    });
  }
}
