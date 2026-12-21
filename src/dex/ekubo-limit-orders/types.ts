// Fillable size by level, in the token the makers of the side sell
export type BookSide = Record<string, bigint>;

export type BookState = {
  token0: string;
  token1: string;
  // makers sell token0
  asks: BookSide;
  // makers sell token1
  bids: BookSide;
};

export type LimitOrdersState = {
  books: Record<string, BookState>;
};

export type EkuboLimitOrdersData = {
  token0: string;
  token1: string;
  // whether the taker pays token1, filling asks, or token0, filling bids
  isToken1: boolean;
  startLevel: number;
  limitLevel: number;
};

export type DexParams = {
  // block the LimitOrders contract was deployed at
  deploymentBlock: number;
  // widest block range of one eth_getLogs request
  logsBlockRange: number;
  // how far behind the head the saved scan position stays
  reorgBlocks: number;
};
