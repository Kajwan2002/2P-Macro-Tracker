import type { Profile } from '@/db/types'
import { KCAL_PER_KG } from './weight'

/** Never suggest less than this, whatever the maths says. */
const MIN_TARGET = 1200
/** Largest deficit as a share of maintenance. */
const MAX_DEFICIT = 0.25
/** Largest change to the target in one check-in, so one noisy month can't swing it wildly. */
const MAX_STEP = 250
/** Days a new target gets before the coach judges it. */
export const COACH_COOLDOWN_DAYS = 7
/** Smaller differences aren't worth changing the target for. */
export const COACH_MIN_CHANGE = 100

export type CoachStatus = 'on-track' | 'slow' | 'fast'

export interface CoachAdvice {
  /** kg lost per week right now (negative = gaining) */
  losing: number
  status: CoachStatus
  /** what eating actually averaged over the period (cheat days included) */
  avgIntake: number
  /**
   * a new daily target, rounded to 10 — only when the target itself is what's off.
   * null when on track, or when the pace is off because eating isn't matching the
   * target (e.g. cheat days pushing the average above it): changing the target
   * wouldn't fix that.
   */
  suggested: number | null
}

/**
 * Compares the real rate of loss with the goal. Suggests a target only in the
 * direction that helps: lower when losing too slowly, higher when too fast — and only
 * when the target from the burn rate differs enough, within the safety limits above.
 */
export function coachAdvice(
  profile: Profile,
  goalKgPerWeek: number,
  maintenance: number,
  perWeek: number,
  avgIntake: number,
): CoachAdvice {
  const losing = -perWeek
  // a fairly wide "on track" band: weekly pace wobbles with water and cheat days
  const margin = Math.max(0.15, goalKgPerWeek * 0.3)
  const status: CoachStatus =
    losing < goalKgPerWeek - margin ? 'slow' : losing > goalKgPerWeek + margin ? 'fast' : 'on-track'

  const ideal = maintenance - (goalKgPerWeek * KCAL_PER_KG) / 7
  const floor = Math.max(MIN_TARGET, maintenance * (1 - MAX_DEFICIT))
  const cur = profile.kcalTarget
  const want = Math.round(Math.max(floor, ideal) / 10) * 10
  const helps =
    (status === 'slow' && want <= cur - COACH_MIN_CHANGE) || (status === 'fast' && want >= cur + COACH_MIN_CHANGE)
  const stepped = Math.min(cur + MAX_STEP, Math.max(cur - MAX_STEP, want))
  return { losing, status, avgIntake: Math.round(avgIntake), suggested: helps ? stepped : null }
}

/** New carb / fat targets for a new calorie target: protein stays, the rest keeps its split. */
export function rebalanceMacros(profile: Profile, kcal: number): { carbsTarget: number; fatTarget: number } {
  const rest = Math.max(0, kcal - profile.proteinTarget * 4)
  const carbKcal = profile.carbsTarget * 4
  const fatKcal = profile.fatTarget * 9
  const carbShare = carbKcal + fatKcal > 0 ? carbKcal / (carbKcal + fatKcal) : 0.5
  return {
    carbsTarget: Math.round((rest * carbShare) / 4),
    fatTarget: Math.round((rest * (1 - carbShare)) / 9),
  }
}

export function coachHeadline(status: CoachStatus, goal: number): string {
  if (status === 'on-track') return 'On track'
  if (status === 'slow') return goal > 0 ? 'Slower than your goal' : 'Losing — eat a bit more to maintain'
  return goal > 0 ? 'Faster than your goal' : 'Gaining — eat a bit less to maintain'
}
