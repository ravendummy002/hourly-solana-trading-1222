// Breadth-Gated Momentum Rotation — hourly Solana bars (agent-fun/bars-replay/v1).
//
// Deterministic, offline, no third-party imports. The bot speaks newline-
// delimited JSON: it reads hello / batch / done lines on stdin and answers
// every batch with one reply line echoing the batch seq, holding buy orders
// (notional in quote units) and sell orders (quantity in asset units).
//
// Strategy sketch (see README for the full description):
//   * Score every asset by multi-horizon momentum (3h to 48h log returns,
//     weighted toward the longer horizons) divided by its realized hourly
//     volatility, so a calm steady climber outranks a jumpy one. New buys
//     must also sit above their 48-bar mean with a positive 24-bar return.
//   * Hold at most five assets, inverse-volatility weighted, majors capped
//     under the 25% per-asset weight cap and thinner meme names lower.
//   * Scale total exposure by market breadth (share of assets above their
//     trailing mean) and the SOL trend: near-full in a broad uptrend, mostly
//     cash in a broad downtrend, where beating buy-and-hold is mostly about
//     not being invested.
//   * Rebalance only on eligibility changes or meaningful weight drift, so
//     the 10 bps fee plus slippage does not eat the edge.
//   * A portfolio drawdown brake halves exposure, then goes to cash, long
//     before the 25% maximum-drawdown guardrail.

import { createInterface } from "node:readline";

// Fixed order used for every tie-break and every iteration that can affect
// output, so two runs over the same bars emit byte-identical replies.
const ORDER = ["SOL", "WETH", "JITOSOL", "RAY", "WIF", "POPCAT", "FARTCOIN"];
const MAJORS = ["SOL", "WETH", "JITOSOL", "RAY"];

const MAX_WEIGHT = 0.225; // stay under the 2500 bps cap with drift headroom
const MAX_HOLDINGS = 5;
const DRIFT_BAND = 0.08; // rebalance a holding only past 8 points of drift
const REVIEW_BAND = 0.04; // tighter band on the periodic 24-bar review
const DECISION_EVERY = 2; // exits must be fast; entries are filtered hard
const MEME_CAP = 0.13; // thinner pools, wilder bars: cap non-majors lower
const MIN_TRADE_FRAC = 0.004; // ignore dust adjustments below 0.4% of equity
const MAX_SLIPPAGE_BPS = 200;

type SymbolInfo = { priceScale: number; qtyScale: number };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const clamp = (x: number, lo: number, hi: number): number =>
  Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : lo;

// Integer decimal string for a non-negative finite number, never exponential.
const intStr = (x: number): string => {
  if (!Number.isFinite(x) || x <= 0) return "0";
  return BigInt(Math.floor(x)).toString();
};

class Bot {
  private info = new Map<string, SymbolInfo>();
  private closes = new Map<string, number[]>();
  private quoteScale = 6;
  private minNotional = 1000000;
  private warmupBars = 0;
  private barCount = 0;
  private peakEquity = 0;
  private cashUntilBar = -1;
  private lastDecisionBar = -999;
  private tradesSeen = 0;
  private lastExitBar = new Map<string, number>();

  onHello(msg: any): void {
    this.quoteScale = Number(msg?.capital?.quote_scale ?? 6);
    this.minNotional = Number(msg?.fees?.min_notional_quote_units ?? 1000000);
    this.warmupBars = Number(msg?.warmup_bars ?? 0);
    const symbols = Array.isArray(msg?.symbols) ? msg.symbols : [];
    for (const s of symbols) {
      if (typeof s?.symbol !== "string") continue;
      this.info.set(s.symbol, {
        priceScale: Number(s.price_scale ?? 6),
        qtyScale: Number(s.qty_scale ?? 6),
      });
      if (!this.closes.has(s.symbol)) this.closes.set(s.symbol, []);
    }
  }

  private recordBars(bars: any[]): void {
    for (const bar of bars) {
      const symbol = bar?.symbol;
      if (typeof symbol !== "string") continue;
      if (!this.info.has(symbol)) {
        this.info.set(symbol, { priceScale: 6, qtyScale: 6 });
      }
      if (!this.closes.has(symbol)) this.closes.set(symbol, []);
      const scale = this.info.get(symbol)!.priceScale;
      const close = Number(bar?.c) / 10 ** scale;
      if (Number.isFinite(close) && close > 0) {
        this.closes.get(symbol)!.push(close);
      }
    }
  }

  // Realized hourly volatility over the last up-to-48 returns, floored so a
  // dead-flat series cannot produce an infinite score.
  private volatility(symbol: string): number {
    const px = this.closes.get(symbol) ?? [];
    const rets: number[] = [];
    for (let i = Math.max(1, px.length - 48); i < px.length; i++) {
      if (px[i] > 0 && px[i - 1] > 0) rets.push(Math.log(px[i] / px[i - 1]));
    }
    if (rets.length < 3) return 0.02;
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
    return clamp(Math.sqrt(variance), 0.002, 0.25);
  }

  // Multi-horizon momentum in volatility units. Horizons that the available
  // history cannot support are dropped and the weights renormalized, so the
  // score is meaningful from the first few bars and sharpens as history grows.
  private score(symbol: string): number {
    const px = this.closes.get(symbol) ?? [];
    const n = px.length;
    if (n < 4) return 0;
    const last = px[n - 1];
    const horizons: Array<[number, number]> = [
      [3, 0.1],
      [6, 0.15],
      [12, 0.25],
      [24, 0.25],
      [48, 0.25],
    ];
    let weighted = 0;
    let weightSum = 0;
    for (const [h, w] of horizons) {
      if (n > h && px[n - 1 - h] > 0) {
        weighted += (w * Math.log(last / px[n - 1 - h])) / Math.sqrt(h);
        weightSum += w;
      }
    }
    if (weightSum === 0) return 0;
    let momentum = weighted / weightSum;
    // Breakout bonus: distance above the trailing mean (up to 24 bars),
    // counted at half weight so it confirms rather than duplicates momentum.
    const window = px.slice(Math.max(0, n - 48));
    const mean = window.reduce((a, b) => a + b, 0) / window.length;
    if (mean > 0) momentum += 0.5 * Math.log(last / mean) / Math.sqrt(Math.min(48, n));
    return clamp(momentum / this.volatility(symbol), -4, 4);
  }

  private breadth(): number {
    let above = 0;
    let counted = 0;
    for (const symbol of ORDER) {
      const px = this.closes.get(symbol) ?? [];
      if (px.length < 6) continue;
      const window = px.slice(Math.max(0, px.length - 48));
      const mean = window.reduce((a, b) => a + b, 0) / window.length;
      counted += 1;
      if (px[px.length - 1] > mean) above += 1;
    }
    return counted === 0 ? 0.5 : above / counted;
  }

  // Target weights (fractions of equity) for this bar.
  private targets(held: Set<string>): Map<string, number> {
    const target = new Map<string, number>();
    const history = Math.max(0, ...ORDER.map((s) => (this.closes.get(s) ?? []).length));

    // Cold start with no warmup history: stage into the liquid majors at
    // half exposure rather than sitting in cash blind, then rotate into
    // momentum once a few bars exist. With warmup history this never fires.
    if (history < 4) {
      for (const symbol of MAJORS) {
        if (this.info.has(symbol)) target.set(symbol, 0.12);
      }
      // Keep any non-major holding the account already shows at the cap
      // rather than churning it before a score can even be computed.
      for (const symbol of held) {
        if (!target.has(symbol)) target.set(symbol, MAX_WEIGHT);
      }
      if (target.size > 0) return target;
    }

    const scored = ORDER.filter((s) => this.info.has(s)).map((symbol) => {
      // Small incumbency bonus: a holding must be clearly beaten before the
      // bot pays fees to swap it for a near-equal rival.
      const bonus = held.has(symbol) ? 0.08 : 0;
      return { symbol, score: this.score(symbol) + bonus, vol: this.volatility(symbol) };
    });
    const ranked = [...scored].sort(
      (a, b) => b.score - a.score || ORDER.indexOf(a.symbol) - ORDER.indexOf(b.symbol),
    );
    const best = ranked.length > 0 ? ranked[0].score : 0;
    if (best <= 0.3 && held.size === 0) return target; // nothing trending: cash

    const picked = ranked
      // Hysteresis: a new name needs a clearly positive score to enter,
      // while a holding is kept until its score turns clearly negative.
      // A new name must also sit above its 48-bar mean with a positive
      // 24-bar return, so the bot never buys a bounce inside a downtrend.
      .filter((r) => {
        if (held.has(r.symbol)) return r.score > -0.05;
        if (r.score <= 0.3) return false;
        const px = this.closes.get(r.symbol) ?? [];
        if (px.length < 13) return true;
        const window = px.slice(Math.max(0, px.length - 48));
        const mean = window.reduce((a, b) => a + b, 0) / window.length;
        const lookback = px[Math.max(0, px.length - 1 - 24)];
        return px[px.length - 1] > mean && px[px.length - 1] > lookback;
      })
      .filter((r) => {
        // Cooldown: do not rebuy a name exited in the last 24 bars unless
        // its score is decisively strong.
        const exitedAt = this.lastExitBar.get(r.symbol);
        if (exitedAt === undefined || held.has(r.symbol)) return true;
        return this.barCount - exitedAt >= 24 || r.score > 1.1;
      })
      .slice(0, MAX_HOLDINGS);
    if (picked.length === 0) return target;

    const solScore = scored.find((r) => r.symbol === "SOL")?.score ?? 0;
    const breadth = this.breadth();
    let exposure = clamp(
      0.02 + 0.9 * breadth ** 1.5 + 0.15 * clamp(solScore, -1, 1) + 0.1 * clamp(best, 0, 1),
      0,
      0.97,
    );
    // A single strong name in a weak tape still earns a real position, but
    // never a full book: breadth is what separates a trend from a spike.
    if (picked.length === 1) exposure = Math.min(exposure, 0.3);
    if (picked.length === 2) exposure = Math.min(exposure, 0.55);

    // Inverse-volatility weights tilted by score strength, then cap-and-
    // redistribute so no name exceeds the weight cap.
    const raw = new Map<string, number>();
    let rawSum = 0;
    for (const r of picked) {
      const w = (0.5 + clamp(r.score, 0, 2)) / r.vol;
      raw.set(r.symbol, w);
      rawSum += w;
    }
    let remaining = exposure;
    let pool = picked.map((r) => r.symbol);
    while (pool.length > 0 && remaining > 0) {
      const poolRaw = pool.reduce((a, s) => a + (raw.get(s) ?? 0), 0);
      if (poolRaw <= 0) break;
      const capFor = (s: string): number => (MAJORS.includes(s) ? MAX_WEIGHT : MEME_CAP);
      const over = pool.filter((s) => (remaining * (raw.get(s) ?? 0)) / poolRaw > capFor(s));
      if (over.length === 0) {
        for (const s of pool) target.set(s, (remaining * (raw.get(s) ?? 0)) / poolRaw);
        break;
      }
      for (const s of over) {
        target.set(s, capFor(s));
        remaining -= capFor(s);
      }
      pool = pool.filter((s) => !over.includes(s));
    }
    return target;
  }

  onBatch(msg: any): Order[] {
    this.barCount += 1;
    const bars = Array.isArray(msg?.bars) ? msg.bars : [];
    this.recordBars(bars);
    for (const fill of Array.isArray(msg?.fills) ? msg.fills : []) {
      if (fill?.status === "filled") this.tradesSeen += 1;
    }

    const account = msg?.account ?? {};
    const equity = Number(account.equity_quote_units ?? 0);
    const cash = Number(account.cash_quote_units ?? 0);
    if (!Number.isFinite(equity) || equity <= 0) return [];
    this.peakEquity = Math.max(this.peakEquity, equity);

    // Orders sent during warmup are rejected by the harness; stay silent
    // until the warmup bars have passed and only collect history.
    if (this.barCount <= this.warmupBars) return [];

    const positions = new Map<string, { qty: number; cost: number }>();
    for (const p of Array.isArray(account.positions) ? account.positions : []) {
      if (typeof p?.symbol === "string" && Number(p.qty) > 0) {
        positions.set(p.symbol, { qty: Number(p.qty), cost: Number(p.cost_quote_units ?? 0) });
      }
    }
    const currentWeight = (symbol: string): number => {
      const pos = positions.get(symbol);
      const px = this.closes.get(symbol) ?? [];
      if (!pos || px.length === 0) return 0;
      const qtyScale = this.info.get(symbol)?.qtyScale ?? 6;
      return ((pos.qty / 10 ** qtyScale) * px[px.length - 1] * 10 ** this.quoteScale) / equity;
    };

    const held = new Set(positions.keys());
    let target = this.targets(held);

    // Guardrail insurance: the final window is 72 bars and needs at least
    // 8 trades. If the book is still short of that late in a window and
    // sitting in cash, take a small majors position (3% each) rather than
    // ranking below every compliant entry for want of trades.
    const tradableBars = this.barCount - this.warmupBars;
    if (tradableBars >= 54 && this.tradesSeen < 8 && target.size === 0 && held.size === 0) {
      for (const symbol of MAJORS) {
        if (this.info.has(symbol)) target.set(symbol, 0.03);
      }
    }

    // Drawdown brake: halve the book past 12% off the peak, go to cash past
    // 18% and stay there for 12 bars. The guardrail allows 25%; this keeps
    // a falling tape from ever getting near it.
    const drawdown = this.peakEquity > 0 ? 1 - equity / this.peakEquity : 0;
    if (drawdown > 0.18) this.cashUntilBar = Math.max(this.cashUntilBar, this.barCount + 12);
    if (this.barCount <= this.cashUntilBar) {
      target = new Map();
    } else if (drawdown > 0.12) {
      for (const [s, w] of target) target.set(s, w * 0.5);
    }

    // Per-name stop: a holding down more than 7% from its average cost with
    // a non-positive score is cut entirely, whatever the rotation says.
    let stopTriggered = false;
    for (const symbol of ORDER) {
      const pos = positions.get(symbol);
      if (!pos || pos.cost <= 0) continue;
      const px = this.closes.get(symbol) ?? [];
      if (px.length === 0) continue;
      const qtyScale = this.info.get(symbol)?.qtyScale ?? 6;
      const value = (pos.qty / 10 ** qtyScale) * px[px.length - 1] * 10 ** this.quoteScale;
      if (value < pos.cost * 0.93 && this.score(symbol) <= 0) {
        target.delete(symbol);
        stopTriggered = true;
      }
    }

    // Decide at most every DECISION_EVERY bars; only a drawdown brake, a
    // stop, or a holding whose score has collapsed may act between reviews.
    const urgent =
      stopTriggered ||
      drawdown > 0.18 ||
      ORDER.some((s) => held.has(s) && this.score(s) < -0.4);
    if (!urgent && this.barCount - this.lastDecisionBar < DECISION_EVERY) return [];
    this.lastDecisionBar = this.barCount;

    const review = this.barCount % 24 === 0;
    // Same guardrail insurance for a held book: tighten the drift band
    // late in the window until the trade count is safely compliant.
    const band =
      tradableBars >= 54 && this.tradesSeen < 8 ? 0.01 : review ? REVIEW_BAND : DRIFT_BAND;
    const sells: Order[] = [];
    const buys: Array<{ symbol: string; notional: number }> = [];
    let estimatedSellProceeds = 0;

    for (const symbol of ORDER) {
      const current = currentWeight(symbol);
      const want = target.get(symbol) ?? 0;
      const pos = positions.get(symbol);
      if (want === 0 && pos && current > 0.001) {
        sells.push({
          side: "sell",
          client_id: `o${msg.seq}-${symbol}-sell`,
          symbol,
          qty: intStr(pos.qty),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        estimatedSellProceeds += current * equity;
        this.lastExitBar.set(symbol, this.barCount);
      } else if (pos && current - want > band) {
        const sellFrac = clamp((current - want) / current, 0, 1);
        const qty = Math.floor(pos.qty * sellFrac);
        if (qty > 0 && (current - want) * equity >= this.minNotional) {
          sells.push({
            side: "sell",
            client_id: `o${msg.seq}-${symbol}-sell`,
            symbol,
            qty: intStr(qty),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          estimatedSellProceeds += (current - want) * equity;
        }
      } else if (want - current > band || (current === 0 && want > 0)) {
        const notional = (want - current) * equity;
        if (notional >= Math.max(this.minNotional, MIN_TRADE_FRAC * equity)) {
          buys.push({ symbol, notional });
        }
      }
    }

    // Cap buys at cash plus most of the expected sell proceeds, so a
    // rotation never bounces off insufficient_cash; scale down pro rata.
    const spendable = Math.max(0, cash * 0.99 + estimatedSellProceeds * 0.9);
    const totalBuys = buys.reduce((a, b) => a + b.notional, 0);
    const scale = totalBuys > spendable && totalBuys > 0 ? spendable / totalBuys : 1;
    const buyOrders: Order[] = [];
    for (const buy of buys) {
      const notional = Math.floor(buy.notional * scale);
      if (notional >= this.minNotional) {
        buyOrders.push({
          side: "buy",
          client_id: `o${msg.seq}-${buy.symbol}-buy`,
          symbol: buy.symbol,
          notional_quote_units: intStr(notional),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    // Sells first, so proceeds are available to the buys that follow.
    return [...sells, ...buyOrders].slice(0, 16);
  }
}

const bot = new Bot();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg?.type === "hello") {
    bot.onHello(msg);
  } else if (msg?.type === "batch") {
    let orders: Order[] = [];
    try {
      orders = bot.onBatch(msg);
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
  // "done" needs no reply; the harness closes the book itself.
});
