// One launch's state for the dex: its book, read from the `launchBook` and `launchFeeCurve` views at a block. The views
// ARE the state, so there is no replay: any log of the launch (topic 1 = its id) re-reads the book at that log's block.

import type { DeepReadonly } from 'ts-essentials';
import type { BlockHeader, Log, Logger } from '../../types';
import { StatefulEventSubscriber } from '../../stateful-event-subscriber';
import type { IDexHelper } from '../../dex-helper/idex-helper';
import { FN, OUT, calldata, decode, topicUint } from './abi';
import type { AbiValue } from './evm/abi-coder';
import { bookFromView } from './book';
import type { LaunchMeta, PoolState } from './types';

/** An `eth_call` at a block. */
export type EthCall = (
  to: string,
  data: string,
  blockNumber: number | 'latest',
) => Promise<string>;

/**
 * `launchBook(id)` and `launchFeeCurve(id)` at one block, as the math's `Book` (≈ 17 KB of return data: an off-chain
 * `eth_call`).
 */
export async function readState(
  call: EthCall,
  floorAmm: string,
  id: bigint,
  quoteDecimals: number,
  blockNumber: number | 'latest',
): Promise<PoolState> {
  const [bookOut, curveOut] = await Promise.all([
    call(floorAmm, calldata(FN.launchBook, [id]), blockNumber),
    call(floorAmm, calldata(FN.launchFeeCurve, [id]), blockNumber),
  ]);
  const [t] = decode(OUT.launchBook, bookOut) as AbiValue[][];
  const [curve] = decode(OUT.launchFeeCurve, curveOut) as AbiValue[][];
  return { book: bookFromView(t, curve), quoteDecimals };
}

export class FloorAmmEventPool extends StatefulEventSubscriber<PoolState> {
  readonly floorAmm: string;
  readonly meta: LaunchMeta;
  readonly quoteDecimals: number;
  private readonly call: EthCall;

  constructor(
    parentName: string,
    dexHelper: IDexHelper,
    floorAmm: string,
    meta: LaunchMeta,
    quoteDecimals: number,
    logger: Logger,
  ) {
    super(parentName, `${floorAmm}_${meta.id}`, dexHelper, logger);
    this.floorAmm = floorAmm;
    this.meta = meta;
    this.quoteDecimals = quoteDecimals;
    this.addressesSubscribed = [floorAmm];
    this.call = async (to, data, blockNumber) =>
      dexHelper.provider.call({ to, data }, blockNumber);
  }

  async generateState(
    blockNumber: number | 'latest' = 'latest',
  ): Promise<DeepReadonly<PoolState>> {
    return readState(
      this.call,
      this.floorAmm,
      this.meta.id,
      this.quoteDecimals,
      blockNumber,
    ) as Promise<DeepReadonly<PoolState>>;
  }

  /** A log of the proxy for this launch (topic 1 = its id) moves the book: read it again at the log's block. */
  protected async processLog(
    _state: DeepReadonly<PoolState>,
    log: Readonly<Log>,
    _blockHeader: Readonly<BlockHeader>,
  ): Promise<DeepReadonly<PoolState> | null> {
    if (log.address.toLowerCase() !== this.floorAmm.toLowerCase()) return null;
    if (log.topics.length < 2 || topicUint(log.topics[1]) !== this.meta.id)
      return null;
    return this.generateState(log.blockNumber);
  }
}
