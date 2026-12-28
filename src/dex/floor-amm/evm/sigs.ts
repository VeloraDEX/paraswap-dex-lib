export const FN = {
  launchCount: 'launchCount()',
  launchToken: 'launchToken(uint256)',
  launchQuote: 'launchQuote(uint256)',
  quoteEntry: 'quoteEntry(address)',
  launchBook: 'launchBook(uint256)',
  launchFeeCurve: 'launchFeeCurve(uint256)',
  buy: 'buy(uint256,uint256,uint256,address,uint256)',
  buyFromBalance: 'buyFromBalance(uint256,uint256,address,address,uint256)',
  sellFromBalance: 'sellFromBalance(uint256,uint256,address,uint256)',
  decimals: 'decimals()',
} as const;
export const OUT = {
  launchCount: ['uint256'],
  launchToken: ['address'],
  launchQuote: ['address'],
  quoteEntry: ['(bool,bool,uint8,uint256,uint256,uint64,uint64)'],
  launchBook: [
    '(uint128,uint128,uint128,uint128[],uint8,(uint128,uint128,uint64,uint64,uint64,uint128,uint16,uint16,uint8,uint8)[48],uint128,uint64,uint64[],uint128[],uint8,uint8,uint128[],uint128[],uint128,uint64,bool,uint32[5],uint128,uint64,bool,uint32)',
  ],
  launchFeeCurve: ['(uint32[5],uint128,uint128)'],
  decimals: ['uint8'],
} as const;
export const EV = {
  LaunchCreated:
    'LaunchCreated(uint256,address,address,address,uint8,uint32,bytes32,uint256,uint256,uint256,uint256,uint256,string,string,string,bool,uint256,uint256)',
  QuoteWritten: 'QuoteWritten(address,bool,uint256,uint256)',
} as const;
export const LAUNCH_CREATED_DATA = [
  'address',
  'uint8',
  'uint32',
  'bytes32',
  'uint256',
  'uint256',
  'uint256',
  'uint256',
  'uint256',
  'string',
  'string',
  'string',
  'bool',
  'uint256',
  'uint256',
] as const;
export const LAUNCH_CREATED_LISTED = 12;
