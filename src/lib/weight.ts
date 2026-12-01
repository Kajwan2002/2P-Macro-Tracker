import { differenceInCalendarDays, parseISO } from 'date-fns'
import type { DateStr } from './dates'

export interface WeightTrend {
  /** average of the weigh-ins in the 7 days up to the latest one */
  avg7: number
  /** kg per week over the last `windowDays` (negative = losing); null with too little data */
  perWeek: number | null
}

/**
 * Smooths out day-to-day water swings: a 7-day average and a least-squares rate over
 * the weigh-ins in the last `windowDays` (needs 3+ spread over 10+ days).
 */
export function weightTrend(weights: { date: DateStr; kg: number }[], windowDays = 28): WeightTrend | null {
  if (weights.length === 0) return null
  const last = parseISO(weights[weights.length - 1].date)
  const ago = (d: DateStr) => differenceInCalendarDays(last, parseISO(d))

  const week = weights.filter((w) => ago(w.date) < 7)
  const avg7 = week.reduce((s, w) => s + w.kg, 0) / week.length

  const recent = weights.filter((w) => ago(w.date) < windowDays)
  let perWeek: number | null = null
  if (recent.length >= 3 && ago(recent[0].date) >= 10) {
    const xs = recent.map((w) => -ago(w.date))
    const mx = xs.reduce((s, x) => s + x, 0) / xs.length
    const my = recent.reduce((s, w) => s + w.kg, 0) / recent.length
    let num = 0
    let den = 0
    recent.forEach((w, i) => {
      num += (xs[i] - mx) * (w.kg - my)
      den += (xs[i] - mx) ** 2
    })
    perWeek = den ? (num / den) * 7 : null
  }
  return { avg7, perWeek }
}

/** ~kcal in 1 kg of body fat */
export const KCAL_PER_KG = 7700

/**
 * Maintenance (TDEE) from your own data: average intake on tracked days over a
 * period, adjusted by how fast weight moved in that same period. Losing 0.5 kg/week
 * on 2,000 kcal/day means you burn ≈ 2,000 + 0.5 × 7,700 / 7 ≈ 2,550.
 */
export function estimateMaintenance(
  weights: { date: DateStr; kg: number }[],
  dailyKcal: number[],
  windowDays = 28,
): number | null {
  const trend = weightTrend(weights, windowDays)
  if (!trend || trend.perWeek === null || dailyKcal.length < 14) return null
  const avg = dailyKcal.reduce((s, k) => s + k, 0) / dailyKcal.length
  return Math.round((avg - (trend.perWeek * KCAL_PER_KG) / 7) / 10) * 10
}
