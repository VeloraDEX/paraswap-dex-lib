import { Interface } from '@ethersproject/abi';
import { DeepReadonly } from 'ts-essentials';
import { Log, Logger } from '../../types';
import { catchParseLogError } from '../../utils';
import { StatefulEventSubscriber } from '../../stateful-event-subscriber';
import { getTopicLogDecoder } from '../../lib/topic-log-decoder';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { MultiCallParams } from '../../lib/multi-wrapper';
import {
  booleanDecode,
  uint16ToBigInt,
  uint256ToBigInt,
} from '../../lib/decoders';
import { CurveInfo, PoolState } from './types';
import BondingCurveABI from '../../abi/liquistate/BondingCurve.json';

export const curveIface = new Interface(BondingCurveABI);

export class LiquistateEventPool extends StatefulEventSubscriber<PoolState> {
  handlers: {
    [event: string]: (
      event: any,
      state: DeepReadonly<PoolState>,
    ) => DeepReadonly<PoolState> | null;
  } = {};

  logDecoder: (log: Log) => any;

  addressesSubscribed: string[];

  constructor(
    readonly parentName: string,
    protected network: number,
    protected dexHelper: IDexHelper,
    logger: Logger,
    readonly info: CurveInfo,
  ) {
    super(parentName, `curve_${info.curve}`, dexHelper, logger);

    this.logDecoder = (log: Log) => getTopicLogDecoder(curveIface).decode(log);
    this.addressesSubscribed = [info.curve];

    this.handlers['Buy'] = this.handleBuy.bind(this);
    this.handlers['Sell'] = this.handleSell.bind(this);
    this.handlers['TaxLowered'] = this.handleFeeLowered.bind(this);
    this.handlers['Graduated'] = this.handleGraduated.bind(this);
  }

  protected processLog(
    state: DeepReadonly<PoolState>,
    log: Readonly<Log>,
  ): DeepReadonly<PoolState> | null {
    try {
      const event = this.logDecoder(log);
      if (event.name in this.handlers) {
        return this.handlers[event.name](event, state);
      }
    } catch (e) {
      catchParseLogError(e, this.logger);
    }

    return null;
  }

  async generateState(
    blockNumber: number | 'latest' = 'latest',
  ): Promise<DeepReadonly<PoolState>> {
    const curve = this.info.curve;
    const calls: MultiCallParams<bigint | boolean>[] = [
      {
        target: curve,
        callData: curveIface.encodeFunctionData('realQuote'),
        decodeFunction: uint256ToBigInt,
      },
      {
        target: curve,
        callData: curveIface.encodeFunctionData('tokenReserve'),
        decodeFunction: uint256ToBigInt,
      },
      {
        target: curve,
        callData: curveIface.encodeFunctionData('taxBps'),
        decodeFunction: uint16ToBigInt,
      },
      {
        target: curve,
        callData: curveIface.encodeFunctionData('graduated'),
        decodeFunction: booleanDecode,
      },
    ];
    const [realQuote, tokenReserve, feeBps, graduated] =
      await this.dexHelper.multiWrapper.aggregate<bigint | boolean>(
        calls,
        blockNumber,
      );

    return {
      realQuote: realQuote as bigint,
      tokenReserve: tokenReserve as bigint,
      feeBps: Number(feeBps as bigint),
      graduated: graduated as boolean,
    };
  }

  // Buy(buyer, recipient, quoteIn, fee, tokenOut): the curve keeps quoteIn - fee.
  // A Buy emitted after graduation (launch remainder routed to the pool) does
  // not touch the curve, so it is ignored.
  handleBuy(
    event: any,
    state: DeepReadonly<PoolState>,
  ): DeepReadonly<PoolState> | null {
    if (state.graduated) return null;
    const quoteIn = BigInt(event.args.quoteIn.toString());
    const fee = BigInt(event.args.tax.toString());
    const tokenOut = BigInt(event.args.tokenOut.toString());
    return {
      ...state,
      realQuote: state.realQuote + quoteIn - fee,
      tokenReserve: state.tokenReserve - tokenOut,
    };
  }

  // Sell(seller, tokenIn, quoteOut, fee): gross = quoteOut + fee leaves the curve.
  handleSell(
    event: any,
    state: DeepReadonly<PoolState>,
  ): DeepReadonly<PoolState> | null {
    if (state.graduated) return null;
    const tokenIn = BigInt(event.args.tokenIn.toString());
    const quoteOut = BigInt(event.args.quoteOut.toString());
    const fee = BigInt(event.args.tax.toString());
    return {
      ...state,
      realQuote: state.realQuote - quoteOut - fee,
      tokenReserve: state.tokenReserve + tokenIn,
    };
  }

  handleFeeLowered(
    event: any,
    state: DeepReadonly<PoolState>,
  ): DeepReadonly<PoolState> | null {
    return { ...state, feeBps: Number(event.args.newBps.toString()) };
  }

  handleGraduated(
    _event: any,
    state: DeepReadonly<PoolState>,
  ): DeepReadonly<PoolState> | null {
    return { ...state, realQuote: 0n, tokenReserve: 0n, graduated: true };
  }
}
