import type { Trade, ManagementEvent } from '../types'

export function calcWeightedR(
  trade: Trade,
  events: ManagementEvent[],
): number | null {
  const risk = Math.abs(trade.entry_price - trade.stop_loss)
  if (risk === 0 || !trade.exit_price) return null
  const isLong = trade.side === 'long'

  const partials = [...events]
    .filter(ev =>
      (ev.event_type === 'tp_hit' || ev.event_type === 'partial_close') &&
      ev.size_percent != null && ev.price != null,
    )
    .sort((a, b) => a.event_time.localeCompare(b.event_time))

  if (partials.length === 0) {
    const pnl = isLong
      ? trade.exit_price - trade.entry_price
      : trade.entry_price - trade.exit_price
    return pnl / risk
  }

  let remaining = 1.0
  let totalR = 0

  for (const ev of partials) {
    const fraction = ev.size_percent! / 100
    const evR = isLong
      ? (ev.price! - trade.entry_price) / risk
      : (trade.entry_price - ev.price!) / risk
    totalR += evR * fraction
    remaining -= fraction
  }
  remaining = Math.max(0, remaining)

  if (remaining > 0.001) {
    const finalR = isLong
      ? (trade.exit_price - trade.entry_price) / risk
      : (trade.entry_price - trade.exit_price) / risk
    totalR += finalR * remaining
  }

  return totalR
}

// calcWeightedR is pure price-distance R: a full stop-out is always -1.0
// regardless of position size, by construction. That is NOT the same thing
// as "how many of my account's normal risk units did this cost me" - a
// deliberately smaller position still shows -1.0 price-R even though it
// risked far less than a normal trade. This scales priceR by how far the
// trade's actual risk_percent departed from that account's own
// default_risk_percent ("1R" convention - NOT the same unit across
// accounts, e.g. 1% for Propr manual vs 0.25% for a tighter prop eval).
// Returns null (never 0 or unscaled priceR) whenever risk_percent wasn't
// recorded - a missing value must never silently read as "sized normally".
export function calcAccountR(
  trade: Trade,
  events: ManagementEvent[],
  accountDefaultRiskPercent: number,
): number | null {
  if (trade.risk_percent == null || !accountDefaultRiskPercent) return null
  const priceR = calcWeightedR(trade, events)
  if (priceR == null) return null
  return priceR * (trade.risk_percent / accountDefaultRiskPercent)
}
