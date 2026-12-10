import { defaultAbiCoder, Interface } from '@ethersproject/abi';
import { getAddress } from '@ethersproject/address';
import { keccak256 } from '@ethersproject/keccak256';
import QuoterAbi from '../../abi/uniswap-v4/quoter.abi.json';
import { BI_MAX_UINT128 } from '../../bigint-constants';
import {
  ETHER_ADDRESS,
  Network,
  NULL_ADDRESS,
  SwapSide,
} from '../../constants';
import { IDexHelper } from '../../dex-helper';
import { generalDecoder } from '../../lib/decoders';
import { MultiCallParams } from '../../lib/multi-wrapper';
import {
  Address,
  AdapterExchangeParam,
  DexExchangeParam,
  ExchangePrices,
  PoolLiquidity,
  PoolPrices,
  Token,
} from '../../types';
import { getBigIntPow, getDexKeysWithNetwork, isETHAddress } from '../../utils';
import * as CALLDATA_GAS_COST from '../../calldata-gas-cost';
import { IDex } from '../idex';
import { SimpleExchange } from '../simple-exchange';
import { encodeDirectV4SingleSwap } from '../uniswap-v4/encoder';
import { Pool, PoolKey, UniswapV4Data } from '../uniswap-v4/types';
import {
  AEGIS_INK_MARKETS_URL,
  AegisInkConfig,
  AegisInkDeployment,
} from './config';

const CATALOG_TTL_MS = 60_000;
const CATALOG_TIMEOUT_MS = 2_000;
const DYNAMIC_FEE = '8388608';
const QUOTER = new Interface(QuoterAbi);
const EXECUTION_GAS_OVERHEAD = 60_000;
const QUOTE_BATCH_SIZE = 16;

type MarketRecord = {
  chainId: number;
  kind: string;
  status: string;
  poolId: string;
  poolKey?: Omit<PoolKey, 'fee'> & { fee: number };
  metrics?: { tvlUsd?: number };
};

type Market = Pool & { liquidityUSD: number };

type Quote = { amount: bigint; gas: number };

function toCurrency(token: Address): Address {
  return isETHAddress(token) ? NULL_ADDRESS : token.toLowerCase();
}

function matchesPair(pool: Pool, a: Address, b: Address): boolean {
  const { currency0, currency1 } = pool.key;
  return (
    (currency0 === a && currency1 === b) || (currency0 === b && currency1 === a)
  );
}

function isDeploymentPool(pool: Pool, deployment: AegisInkDeployment): boolean {
  const { currency0, currency1, fee, tickSpacing, hooks } = pool.key;
  return (
    /^0x[0-9a-f]{40}$/.test(currency0) &&
    /^0x[0-9a-f]{40}$/.test(currency1) &&
    currency0 < currency1 &&
    hooks === deployment.hook &&
    fee === DYNAMIC_FEE &&
    Number.isInteger(tickSpacing) &&
    tickSpacing > 0 &&
    tickSpacing <= 32767 &&
    pool.id ===
      keccak256(
        defaultAbiCoder.encode(
          ['address', 'address', 'uint24', 'int24', 'address'],
          [currency0, currency1, fee, tickSpacing, hooks],
        ),
      )
  );
}

export class AegisInk extends SimpleExchange implements IDex<UniswapV4Data> {
  static dexKeysWithNetwork = getDexKeysWithNetwork(AegisInkConfig);

  readonly hasConstantPriceLargeAmounts = false;
  private readonly deployment: AegisInkDeployment;
  private catalog?: { markets: Market[]; expires: number };
  private catalogRequest?: Promise<Market[]>;

  constructor(network: Network, dexKey: string, dexHelper: IDexHelper) {
    super(dexHelper, dexKey);
    const deployment = AegisInkConfig[dexKey]?.[network];
    if (!deployment || this.network !== network) {
      throw new Error(`Unsupported Aegis deployment: ${dexKey} on ${network}`);
    }
    this.deployment = deployment;
  }

  private async getMarkets(): Promise<Market[]> {
    if (this.catalog && this.catalog.expires > Date.now()) {
      return this.catalog.markets;
    }
    if (!this.catalogRequest) {
      this.catalogRequest = this.fetchMarkets().finally(() => {
        this.catalogRequest = undefined;
      });
    }
    return this.catalogRequest;
  }

  private async fetchMarkets(): Promise<Market[]> {
    const rows = await this.dexHelper.httpRequest.get<MarketRecord[]>(
      AEGIS_INK_MARKETS_URL,
      CATALOG_TIMEOUT_MS,
    );
    if (!Array.isArray(rows)) {
      throw new Error('Invalid Aegis Ink market catalog');
    }
    const markets = new Map<string, Market>();
    for (const row of rows) {
      const key = row?.poolKey;
      if (
        row?.chainId !== Network.INK ||
        row.status !== 'enabled' ||
        row.kind !== 'aegis-direct-v4' ||
        typeof row.poolId !== 'string' ||
        typeof key?.hooks !== 'string' ||
        typeof key.currency0 !== 'string' ||
        typeof key.currency1 !== 'string'
      ) {
        continue;
      }
      const liquidityUSD = row.metrics?.tvlUsd;
      const market = {
        id: row.poolId.toLowerCase(),
        key: {
          currency0: key.currency0.toLowerCase(),
          currency1: key.currency1.toLowerCase(),
          fee: String(key.fee),
          tickSpacing: key.tickSpacing,
          hooks: key.hooks.toLowerCase(),
        },
        liquidityUSD:
          typeof liquidityUSD === 'number' &&
          Number.isFinite(liquidityUSD) &&
          liquidityUSD > 0
            ? liquidityUSD
            : 0,
      };
      if (isDeploymentPool(market, this.deployment)) {
        markets.set(market.id, market);
      }
    }
    const result = [...markets.values()];
    this.catalog = { markets: result, expires: Date.now() + CATALOG_TTL_MS };
    return result;
  }

  private poolIdentifier(pool: Pool): string {
    return `${this.dexKey.toLowerCase()}_${pool.id}`;
  }

  async getPoolIdentifiers(
    srcToken: Token,
    destToken: Token,
    _side: SwapSide,
    _blockNumber: number,
  ): Promise<string[]> {
    const from = toCurrency(srcToken.address);
    const to = toCurrency(destToken.address);
    return (await this.getMarkets())
      .filter(pool => matchesPair(pool, from, to))
      .map(pool => this.poolIdentifier(pool));
  }

  async getPricesVolume(
    srcToken: Token,
    destToken: Token,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
    limitPools?: string[],
  ): Promise<ExchangePrices<UniswapV4Data> | null> {
    const from = toCurrency(srcToken.address);
    const to = toCurrency(destToken.address);
    const limit = limitPools && new Set(limitPools);
    const pools = (await this.getMarkets()).filter(
      pool =>
        matchesPair(pool, from, to) &&
        (!limit || limit.has(this.poolIdentifier(pool))),
    );
    if (!pools.length || !amounts.length) return null;

    const unitAmount = getBigIntPow(
      side === SwapSide.SELL ? srcToken.decimals : destToken.decimals,
    );
    const samples = [...new Set([unitAmount, ...amounts])].filter(
      amount => amount > 0n && amount <= BI_MAX_UINT128,
    );
    if (!samples.length) return null;

    // The Aegis hook applies the dynamic fee and swap deltas during the call.
    // Tick state alone is insufficient to quote these pools.
    const method =
      side === SwapSide.SELL
        ? 'quoteExactInputSingle'
        : 'quoteExactOutputSingle';
    const calls: MultiCallParams<Quote>[] = pools.flatMap(pool =>
      samples.map(amount => ({
        target: this.deployment.quoter,
        callData: QUOTER.encodeFunctionData(method, [
          {
            poolKey: pool.key,
            zeroForOne: from === pool.key.currency0,
            exactAmount: amount,
            hookData: '0x',
          },
        ]),
        decodeFunction: data =>
          generalDecoder(
            data,
            ['uint256', 'uint256'],
            { amount: 0n, gas: 0 },
            ([amount, gas]) => ({
              amount: amount.toBigInt(),
              gas: gas.toNumber(),
            }),
          ),
      })),
    );
    const quotes = await this.dexHelper.multiWrapper.tryAggregate<Quote>(
      false,
      calls,
      blockNumber,
      QUOTE_BATCH_SIZE,
      false,
    );

    const prices: ExchangePrices<UniswapV4Data> = [];
    pools.forEach((pool, index) => {
      const offset = index * samples.length;
      const outputs = new Map(
        samples.map((amount, position) => {
          const quote = quotes[offset + position];
          return [
            amount,
            quote.success ? quote.returnData : undefined,
          ] as const;
        }),
      );
      const poolPrices = amounts.map(
        amount => outputs.get(amount)?.amount ?? 0n,
      );
      if (poolPrices.every(amount => amount === 0n)) return;

      prices.push({
        unit: outputs.get(unitAmount)?.amount ?? 0n,
        prices: poolPrices,
        data: {
          path: [
            {
              pool: { id: pool.id, key: pool.key },
              tokenIn: from,
              tokenOut: to,
              zeroForOne: from === pool.key.currency0,
            },
          ],
        },
        exchange: this.dexKey,
        targetExchange: this.deployment.router,
        gasCost: poolPrices.map((price, i) =>
          price === 0n
            ? 0
            : (outputs.get(amounts[i])?.gas ?? 0) + EXECUTION_GAS_OVERHEAD,
        ),
        poolAddresses: [this.deployment.poolManager],
        poolIdentifiers: [this.poolIdentifier(pool)],
      });
    });
    return prices.length ? prices : null;
  }

  async getTopPoolsForToken(
    tokenAddress: Address,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    const currency = toCurrency(tokenAddress);
    const pools = (await this.getMarkets())
      .filter(
        ({ key, liquidityUSD }) =>
          liquidityUSD > 0 &&
          (currency === key.currency0 || currency === key.currency1),
      )
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .slice(0, limit);
    const connectors = pools.map(({ key }) =>
      currency === key.currency0 ? key.currency1 : key.currency0,
    );
    const tokens = [...new Set(connectors)].filter(
      token => token !== NULL_ADDRESS,
    );
    const decimals = new Map<Address, number>([[NULL_ADDRESS, 18]]);
    if (tokens.length) {
      const quotes = await this.dexHelper.multiWrapper.tryAggregate<number>(
        false,
        tokens.map(token => ({
          target: token,
          callData: this.erc20Interface.encodeFunctionData('decimals'),
          decodeFunction: data => generalDecoder<number>(data, ['uint8'], -1),
        })),
      );
      quotes.forEach((result, i) => {
        if (result.success && result.returnData >= 0) {
          decimals.set(tokens[i], result.returnData);
        }
      });
    }

    return pools.flatMap((pool, i) => {
      const connector = connectors[i];
      const tokenDecimals = decimals.get(connector);
      if (tokenDecimals === undefined) return [];
      return [
        {
          exchange: this.dexKey,
          address: this.deployment.poolManager,
          poolIdentifier: this.poolIdentifier(pool),
          liquidityUSD: pool.liquidityUSD,
          connectorTokens: [
            {
              address: connector === NULL_ADDRESS ? ETHER_ADDRESS : connector,
              decimals: tokenDecimals,
            },
          ],
        },
      ];
    });
  }

  getCalldataGasCost(poolPrices: PoolPrices<UniswapV4Data>): number[] {
    const cost =
      CALLDATA_GAS_COST.DEX_OVERHEAD +
      3 * CALLDATA_GAS_COST.ADDRESS +
      2 * CALLDATA_GAS_COST.AMOUNT +
      2 * CALLDATA_GAS_COST.wordNonZeroBytes(3) +
      CALLDATA_GAS_COST.BOOL +
      (this.deployment.requiresMinHopPrice ? CALLDATA_GAS_COST.ZERO : 0);
    return poolPrices.prices.map(price => (price === 0n ? 0 : cost));
  }

  getAdapters(): null {
    return null;
  }

  getAdapterParam(): AdapterExchangeParam {
    throw new Error('Aegis Ink requires Augustus V6');
  }

  getDexParam(
    srcToken: Address,
    destToken: Address,
    srcAmount: string,
    destAmount: string,
    recipient: Address,
    data: UniswapV4Data,
    side: SwapSide,
  ): DexExchangeParam {
    const from = toCurrency(srcToken);
    const to = toCurrency(destToken);
    const [hop] = data.path;
    if (
      data.path.length !== 1 ||
      !isDeploymentPool(hop.pool, this.deployment) ||
      !matchesPair(hop.pool, from, to) ||
      hop.tokenIn !== from ||
      hop.tokenOut !== to ||
      hop.zeroForOne !== (from === hop.pool.key.currency0)
    ) {
      throw new Error(`Invalid pool or direction for ${this.dexKey}`);
    }

    const swap = encodeDirectV4SingleSwap(
      hop,
      BigInt(srcAmount),
      side === SwapSide.SELL ? 0n : BigInt(destAmount),
      getAddress(recipient),
      side,
      this.deployment.requiresMinHopPrice ? 0n : undefined,
    );
    return {
      ...swap,
      needWrapNative: false,
      dexFuncHasRecipient: true,
      sendEthButSupportsInsertFromAmount: true,
      targetExchange: this.deployment.router,
      transferSrcTokenBeforeSwap:
        from === NULL_ADDRESS ? undefined : this.deployment.router,
      skipApproval: true,
    };
  }
}
