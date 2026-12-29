import { Interface } from '@ethersproject/abi';
import { DeepReadonly } from 'ts-essentials';
import { Address, Log, Logger } from '../../types';
import { catchParseLogError } from '../../utils';
import { StatefulEventSubscriber } from '../../stateful-event-subscriber';
import { getTopicLogDecoder } from '../../lib/topic-log-decoder';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { uint256ToBigInt } from '../../lib/decoders';
import CoinFactoryABI from '../../abi/liquistate/CoinFactory.json';

export const factoryIface = new Interface(CoinFactoryABI);

export type FactoryState = {
  coinCount: number;
};

export type OnCoinCreated = (
  curve: Address,
  blockNumber: number,
) => Promise<void>;

// Tracks the factory's CoinCreated event so new curves are picked up
// without polling.
export class LiquistateFactory extends StatefulEventSubscriber<FactoryState> {
  addressesSubscribed: string[];

  constructor(
    readonly parentName: string,
    protected network: number,
    protected dexHelper: IDexHelper,
    logger: Logger,
    readonly factory: Address,
    protected onCoinCreated: OnCoinCreated,
  ) {
    super(parentName, `factory_${factory}`, dexHelper, logger);
    this.addressesSubscribed = [factory];
  }

  protected processLog(
    state: DeepReadonly<FactoryState>,
    log: Readonly<Log>,
  ): DeepReadonly<FactoryState> | null {
    try {
      const event = getTopicLogDecoder(factoryIface).decode(log);
      if (event.name === 'CoinCreated') {
        const curve = (event.args.curve as string).toLowerCase();
        this.onCoinCreated(curve, log.blockNumber).catch(e =>
          this.logger.error(
            `${this.parentName}: failed to add curve ${curve}`,
            e,
          ),
        );
        return { coinCount: state.coinCount + 1 };
      }
    } catch (e) {
      catchParseLogError(e, this.logger);
    }
    return null;
  }

  async generateState(
    blockNumber: number | 'latest' = 'latest',
  ): Promise<DeepReadonly<FactoryState>> {
    const [count] = await this.dexHelper.multiWrapper.aggregate<bigint>(
      [
        {
          target: this.factory,
          callData: factoryIface.encodeFunctionData('allCoinsLength'),
          decodeFunction: uint256ToBigInt,
        },
      ],
      blockNumber,
    );
    return { coinCount: Number(count) };
  }
}
