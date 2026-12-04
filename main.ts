const START_PBTC = 1_000_000_000_000n;
const QTY_SCALE = 1_000_000_000_000n;
const EMA_SCALE = 1_000_000n;
const FEE_NUMERATOR = 9_970n;
const FEE_DENOMINATOR = 10_000n;
const STEP_MS = 15 * 60_000;
const BUY_PCT = 100;
const STRENGTH_PPM = 3_000n;
const TRAIL_STOP_PPM = 30_000n;
const DRAWDOWN_GUARD_PPM = 50_000n;

type Candle = {
  asset: string;
  t: number;
  open: bigint;
  close: bigint;
};

type PendingOrder = {
  side: 'buy' | 'sell';
  decidedAt: number;
  amount: bigint;
};

const HOLD = '{"action":"hold"}\n';
let btc = START_PBTC;
let solQuantity = 0n;
let latestSolClose = 0n;
let pending: PendingOrder | null = null;
let fastEma: bigint | null = null;
let slowEma: bigint | null = null;
let previousSpread: bigint | null = null;
let positionPeak = 0n;
let equityPeak = START_PBTC;

function parseCandle(line: string): Candle | null {
  let input: unknown;
  try {
    input = JSON.parse(line);
  } catch {
    return null;
  }
  if (input === null || typeof input !== 'object') return null;
  const value = input as Record<string, unknown>;
  if (
    typeof value.asset !== 'string' ||
    !Number.isSafeInteger(value.t) ||
    typeof value.open !== 'string' ||
    typeof value.close !== 'string' ||
    !/^[0-9]{1,20}$/.test(value.open) ||
    !/^[0-9]{1,20}$/.test(value.close)
  ) return null;
  return {
    asset: value.asset,
    t: value.t as number,
    open: BigInt(value.open),
    close: BigInt(value.close),
  };
}

function valueAt(qty: bigint, price: bigint): bigint {
  return qty * price / QTY_SCALE;
}

function afterFee(amount: bigint): bigint {
  return amount * FEE_NUMERATOR / FEE_DENOMINATOR;
}

function fillPending(candle: Candle): void {
  const order = pending;
  if (order === null || candle.asset !== 'SOL') return;
  pending = null;
  if (candle.t !== order.decidedAt + STEP_MS) return;

  if (order.side === 'buy') {
    const quantity = afterFee(order.amount) * QTY_SCALE / candle.open;
    if (quantity === 0n || order.amount > btc) return;
    btc -= order.amount;
    solQuantity += quantity;
    return;
  }

  const soldQuantity = order.amount >= solQuantity ? solQuantity : order.amount;
  if (soldQuantity === 0n) return;
  const gross = valueAt(soldQuantity, candle.open);
  btc += afterFee(gross);
  solQuantity -= soldQuantity;
}

function decide(candle: Candle): string {
  if (pending !== null && candle.t > pending.decidedAt + 2 * STEP_MS) pending = null;
  fillPending(candle);
  if (candle.asset !== 'SOL' || candle.open <= 0n || candle.close <= 0n) return HOLD;

  latestSolClose = candle.close;
  const fastLength = 6n;
  const slowLength = 28n;
  fastEma = fastEma === null
    ? candle.close * EMA_SCALE
    : (2n * candle.close * EMA_SCALE + (fastLength - 1n) * fastEma) / (fastLength + 1n);
  slowEma = slowEma === null
    ? candle.close * EMA_SCALE
    : (2n * candle.close * EMA_SCALE + (slowLength - 1n) * slowEma) / (slowLength + 1n);

  const spread = fastEma - slowEma;
  const crossedUp = previousSpread !== null && previousSpread <= 0n && spread > 0n;
  const crossedDown = previousSpread !== null && previousSpread >= 0n && spread < 0n;
  previousSpread = spread;

  const equity = btc + valueAt(solQuantity, latestSolClose);
  if (equity > equityPeak) equityPeak = equity;
  const guardActive =
    (equityPeak - equity) * 1_000_000n >= equityPeak * DRAWDOWN_GUARD_PPM;

  if (solQuantity > 0n) {
    if (candle.close > positionPeak) positionPeak = candle.close;
    const trailingStop =
      candle.close * 1_000_000n <= positionPeak * (1_000_000n - TRAIL_STOP_PPM);
    if (crossedDown || trailingStop) {
      const amount = equity * 100n / 100n * QTY_SCALE / candle.close;
      const sellQuantity = amount >= solQuantity ? solQuantity : amount;
      if (sellQuantity > 0n) {
        pending = { side: 'sell', decidedAt: candle.t, amount: sellQuantity };
        positionPeak = 0n;
        return '{"action":"sell","pct":100}\n';
      }
    }
  } else {
    positionPeak = 0n;
    const strongTrend = spread * 1_000_000n >= slowEma * STRENGTH_PPM;
    const spend = equity * BigInt(BUY_PCT) / 100n;
    if (!guardActive && crossedUp && strongTrend && spend <= btc) {
      pending = { side: 'buy', decidedAt: candle.t, amount: spend };
      return '{"action":"buy","pct":100}\n';
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let newline = rest.indexOf(0x0a); newline !== -1; newline = rest.indexOf(0x0a)) {
      yield rest.subarray(0, newline).toString('utf8');
      rest = rest.subarray(newline + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const candle = parseCandle(line);
  const answer = candle === null ? HOLD : decide(candle);
  if (!process.stdout.write(answer)) {
    await new Promise<void>(resolve => process.stdout.once('drain', resolve));
  }
}
