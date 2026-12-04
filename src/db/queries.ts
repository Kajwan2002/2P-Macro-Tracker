import { useLiveQuery } from 'dexie-react-hooks'
import { lastNDays, shiftDay, todayStr, weekRange, type DateStr } from '@/lib/dates'
import { addMacros, ZERO_MACROS, type Macros } from '@/lib/macros'
import { COACH_COOLDOWN_DAYS, coachAdvice, type CoachAdvice } from '@/lib/coach'
import { estimateMaintenance, median, weightTrend } from '@/lib/weight'
import { db } from './db'
import { getSettings } from './repo'
import type {
  ChatMessage,
  Ingredient,
  LogEntry,
  Meal,
  MealEvent,
  Profile,
  QuickMeal,
  Settings,
  WeightEntry,
} from './types'

/* ------------------------------- settings ------------------------------- */

export function useSettings(): Settings | undefined {
  return useLiveQuery(() => getSettings(), [])
}

/* ------------------------------- profiles ------------------------------- */

export function useProfiles(): Profile[] | undefined {
  return useLiveQuery(() => db.profiles.orderBy('sortOrder').toArray(), [])
}

export function useProfile(id: string | null | undefined): Profile | undefined {
  return useLiveQuery(() => (id ? db.profiles.get(id) : undefined), [id])
}

/** The active profile, falling back to the first one if the setting is stale. */
export function useActiveProfile(): Profile | undefined {
  return useLiveQuery(async () => {
    const s = await getSettings()
    if (s.activeProfileId) {
      const p = await db.profiles.get(s.activeProfileId)
      if (p) return p
    }
    return db.profiles.orderBy('sortOrder').first()
  }, [])
}

/* ------------------------------ ingredients ----------------------------- */

export function useIngredients(): Ingredient[] | undefined {
  return useLiveQuery(async () => {
    const all = await db.ingredients.toArray()
    return all.sort((a, b) => a.name.localeCompare(b.name))
  }, [])
}

export function useIngredientMap(): Map<string, Ingredient> | undefined {
  return useLiveQuery(async () => {
    const all = await db.ingredients.toArray()
    return new Map(all.map((i) => [i.id, i]))
  }, [])
}

/* --------------------------------- meals -------------------------------- */

export function useMeals(): Meal[] | undefined {
  return useLiveQuery(async () => {
    const all = await db.meals.toArray()
    return all.sort((a, b) => b.updatedAt - a.updatedAt)
  }, [])
}

export function useMeal(id: string | null | undefined): Meal | undefined {
  return useLiveQuery(() => (id ? db.meals.get(id) : undefined), [id])
}

/* ----------------------------- quick meals ---------------------------- */

export function useQuickMeals(): QuickMeal[] | undefined {
  return useLiveQuery(async () => {
    const all = await db.quickMeals.toArray()
    return all.sort((a, b) => b.updatedAt - a.updatedAt)
  }, [])
}

/* ------------------------------ log entries ----------------------------- */

export function useLogEntry(id: string | null): LogEntry | undefined {
  return useLiveQuery(() => (id ? db.logEntries.get(id) : undefined), [id])
}

export function useMealEvent(id: string | null | undefined): MealEvent | undefined {
  return useLiveQuery(() => (id ? db.mealEvents.get(id) : undefined), [id])
}

export function useDayEntries(profileId: string | undefined, date: DateStr): LogEntry[] | undefined {
  return useLiveQuery(async () => {
    if (!profileId) return []
    const rows = await db.logEntries.where('[profileId+date]').equals([profileId, date]).toArray()
    return rows.sort((a, b) => a.createdAt - b.createdAt)
  }, [profileId, date])
}

export function dayTotals(entries: LogEntry[]): Macros {
  return entries.reduce(
    (acc, e) => addMacros(acc, { kcal: e.kcal, protein: e.protein, carbs: e.carbs, fat: e.fat }),
    ZERO_MACROS,
  )
}

export interface DayTotal {
  date: DateStr
  macros: Macros
}

/** Per-day totals for the last `n` days for one profile (oldest first). */
export function useRecentDays(
  profileId: string | undefined,
  n: number,
): DayTotal[] | undefined {
  return useLiveQuery(async () => {
    if (!profileId) return []
    const days = lastNDays(n)
    const from = days[0]
    const all = await db.logEntries.where('profileId').equals(profileId).toArray()
    const rows = all.filter((e) => e.date >= from)
    const byDay = new Map<string, Macros>()
    for (const e of rows) {
      const cur = byDay.get(e.date) ?? ZERO_MACROS
      byDay.set(e.date, addMacros(cur, { kcal: e.kcal, protein: e.protein, carbs: e.carbs, fat: e.fat }))
    }
    return days.map((date) => ({ date, macros: byDay.get(date) ?? ZERO_MACROS }))
  }, [profileId, n])
}

/** Distinct logged days for a profile, newest first (for the History list). */
export function useLoggedDays(profileId: string | undefined): DayTotal[] | undefined {
  return useLiveQuery(async () => {
    if (!profileId) return []
    const rows = await db.logEntries.where('profileId').equals(profileId).toArray()
    const byDay = new Map<string, Macros>()
    for (const e of rows) {
      const cur = byDay.get(e.date) ?? ZERO_MACROS
      byDay.set(e.date, addMacros(cur, { kcal: e.kcal, protein: e.protein, carbs: e.carbs, fat: e.fat }))
    }
    return [...byDay.entries()]
      .map(([date, macros]) => ({ date, macros }))
      .sort((a, b) => b.date.localeCompare(a.date))
  }, [profileId])
}

/* ------------------------------ cheat days ------------------------------ */

/** A profile's cheat days: date → rough kcal estimate (null when none was given). */
export type CheatMap = Map<DateStr, number | null>

export function useCheatDays(profileId: string | undefined): CheatMap | undefined {
  return useLiveQuery(async () => {
    if (!profileId) return new Map() as CheatMap
    const rows = await db.cheatDays.where('profileId').equals(profileId).toArray()
    return new Map(rows.map((r) => [r.date, r.kcal ?? null])) as CheatMap
  }, [profileId])
}

/** Calories a day counts for: on a cheat day, the estimate if it's higher than what was logged. */
export function countedKcal(date: DateStr, loggedKcal: number, cheat: CheatMap | undefined): number {
  return Math.max(loggedKcal, cheat?.get(date) ?? 0)
}

interface Days {
  /** logged kcal per day, cheat-day guesses applied (see countedKcal) */
  counted: Map<DateStr, number>
  cheat: CheatMap
}

async function loadDays(profileId: string, from: DateStr, to = '9999-12-31'): Promise<Days> {
  const [rows, cheats] = await Promise.all([
    db.logEntries.where('[profileId+date]').between([profileId, from], [profileId, to], true, true).toArray(),
    db.cheatDays.where('profileId').equals(profileId).toArray(),
  ])
  const counted = new Map<DateStr, number>()
  for (const e of rows) counted.set(e.date, (counted.get(e.date) ?? 0) + e.kcal)
  const cheat: CheatMap = new Map(cheats.filter((c) => c.date >= from && c.date <= to).map((c) => [c.date, c.kcal ?? null]))
  for (const [d, est] of cheat) if (est) counted.set(d, countedKcal(d, counted.get(d) ?? 0, cheat))
  return { counted, cheat }
}


export interface WeekKcal {
  from: DateStr
  to: DateStr
  byDay: Map<DateStr, number>
  /** burn rate estimated for this week (see WeekTotal.burn) */
  burn: number | null
}

/** Counted kcal per day for the Mon–Sun week containing `date`, plus that week's burn rate. */
export async function loadWeekKcal(profileId: string, date: DateStr): Promise<WeekKcal> {
  const [from, to] = weekRange(date)
  const yesterday = shiftDay(todayStr(), -1)
  const [all, weights] = await Promise.all([
    loadDays(profileId, shiftDay(from, -(MAX_FIT_DAYS - 1)), to),
    sortedWeights(profileId),
  ])
  const byDay = new Map([...all.counted].filter(([d]) => d >= from))
  return { from, to, byDay, burn: estimateAt(all, weights, to < yesterday ? to : yesterday) }
}

export function useWeekKcal(profileId: string | undefined, date: DateStr): WeekKcal | undefined {
  return useLiveQuery(async () => {
    if (!profileId) return { from: weekRange(date)[0], to: weekRange(date)[1], byDay: new Map(), burn: null }
    return loadWeekKcal(profileId, date)
  }, [profileId, date])
}

export interface WeekTotal {
  /** Monday */
  from: DateStr
  /** Sunday */
  to: DateStr
  /** counted kcal (cheat-day estimates included) */
  kcal: number
  /** days with something logged or a cheat estimate */
  daysTracked: number
  /** burn rate estimated from the weeks up to this week's end (null with too little data) */
  burn: number | null
}

async function sortedWeights(profileId: string): Promise<WeightEntry[]> {
  const rows = await db.weights.where('profileId').equals(profileId).toArray()
  return rows.sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * Periods tried for the burn-rate estimate, newest data first: the last 4 weeks, then
 * wider when weigh-ins there are too few or too bunched up to show a trend. Food and
 * weight always come from the same period.
 */
const FIT_WINDOWS = [42, 56]
const MAX_FIT_DAYS = FIT_WINDOWS[FIT_WINDOWS.length - 1]

interface Fit {
  maintenance: number
  /** kg/week over the period used */
  perWeek: number
  /** cheat days in the period with no guess (counted as twice a usual day) */
  unguessed: DateStr[]
  /** average intake per tracked day over the period */
  avgIntake: number
}

/**
 * The data the estimate uses for `start`..`end`, with cheat days handled:
 * - intake per tracked day; a cheat day without a guess counts as at least twice a
 *   usual day (counting it as the little that was logged would make the body look
 *   like it burns far less than it does);
 * - weigh-ins, minus the 3 days after a big day (a cheat day, or 1.6× a usual day),
 *   which carry water and food weight rather than fat.
 */
function prepare({ counted, cheat }: Days, weights: WeightEntry[], start: DateStr, end: DateStr) {
  const inRange = (d: DateStr) => d >= start && d <= end
  const usual = median([...counted].filter(([d, k]) => inRange(d) && k > 0 && !cheat.has(d)).map(([, k]) => k))
  const intake = new Map<DateStr, number>()
  for (const [d, k] of counted) if (inRange(d) && k > 0 && !cheat.has(d)) intake.set(d, k)
  const unguessed: DateStr[] = []
  for (const [d, est] of cheat) {
    if (!inRange(d)) continue
    const logged = counted.get(d) ?? 0
    if (est) intake.set(d, logged)
    else {
      unguessed.push(d)
      intake.set(d, Math.max(logged, usual * 2))
    }
  }
  const bloated = new Set<DateStr>()
  for (const [d, k] of intake) {
    if (cheat.has(d) || (usual > 0 && k > usual * 1.6)) for (const n of [1, 2, 3]) bloated.add(shiftDay(d, n))
  }
  const ws = weights.filter((w) => inRange(w.date) && !bloated.has(w.date))
  return { intake, ws, unguessed: unguessed.sort() }
}

/** Burn rate and weight trend for the period ending `end` (null with too little data). */
function fitAt(days: Days, weights: WeightEntry[], end: DateStr): Fit | null {
  for (const n of FIT_WINDOWS) {
    const { intake, ws, unguessed } = prepare(days, weights, shiftDay(end, -(n - 1)), end)
    const perWeek = weightTrend(ws, n)?.perWeek ?? null
    const maintenance = estimateMaintenance(ws, [...intake.values()], n)
    if (perWeek !== null && maintenance !== null) {
      const kcals = [...intake.values()]
      return { maintenance, perWeek, unguessed, avgIntake: kcals.reduce((s, k) => s + k, 0) / kcals.length }
    }
  }
  return null
}

function estimateAt(days: Days, weights: WeightEntry[], end: DateStr): number | null {
  return fitAt(days, weights, end)?.maintenance ?? null
}

/** The last `n` Mon–Sun weeks (newest first), skipping weeks with nothing tracked. */
export async function loadWeekTotals(profileId: string, n: number): Promise<WeekTotal[]> {
  const [thisMonday] = weekRange(todayStr())
  // today is usually only half-logged, so burn estimates stop at yesterday
  const yesterday = shiftDay(todayStr(), -1)
  const [days, weights] = await Promise.all([
    loadDays(profileId, shiftDay(thisMonday, -7 * (n - 1) - (MAX_FIT_DAYS - 1))),
    sortedWeights(profileId),
  ])
  const byDay = days.counted
  const weeks: WeekTotal[] = []
  for (let i = 0; i < n; i++) {
    const mon = shiftDay(thisMonday, -7 * i)
    const sun = shiftDay(mon, 6)
    let kcal = 0
    let daysTracked = 0
    for (const [d, k] of byDay) {
      if (d >= mon && d <= sun && k > 0) {
        kcal += k
        daysTracked++
      }
    }
    const burn = estimateAt(days, weights, sun < yesterday ? sun : yesterday)
    if (daysTracked) weeks.push({ from: mon, to: sun, kcal, daysTracked, burn })
  }
  return weeks
}

export function useWeekTotals(profileId: string | undefined, n: number): WeekTotal[] | undefined {
  return useLiveQuery(async () => (profileId ? loadWeekTotals(profileId, n) : []), [profileId, n])
}

/** Maintenance estimated from recent food + weight (null with too little data). */
export async function loadMaintenanceEstimate(profileId: string): Promise<number | null> {
  const yesterday = shiftDay(todayStr(), -1)
  const [days, weights] = await Promise.all([
    loadDays(profileId, shiftDay(yesterday, -(MAX_FIT_DAYS - 1))),
    sortedWeights(profileId),
  ])
  return estimateAt(days, weights, yesterday)
}

export function useMaintenanceEstimate(profileId: string | undefined): number | null | undefined {
  return useLiveQuery(async () => (profileId ? loadMaintenanceEstimate(profileId) : null), [profileId])
}

/**
 * The maintenance to use: the live estimate whenever there's enough data, else the
 * number saved on the profile (typed in, or left by the coach), else none.
 */
export function resolveMaintenance(
  profile: Profile,
  estimate: number | null | undefined,
): { kcal: number; source: 'estimate' | 'saved' } | null {
  if (estimate) return { kcal: estimate, source: 'estimate' }
  if (profile.maintenanceKcal) return { kcal: profile.maintenanceKcal, source: 'saved' }
  return null
}

/* --------------------------------- coach -------------------------------- */

export type CoachState =
  | { kind: 'off' }
  | {
      kind: 'learning'
      /** in the last 8 weeks (up to yesterday): days with food logged — 14 needed */
      daysLogged: number
      /** weigh-ins in the same window — 3 needed, spread over 10+ days */
      weighIns: number
      /** days between the first and last of those weigh-ins */
      weighInSpan: number
      /** first weigh-in in the window (a weigh-in 10+ days after it completes the spread) */
      firstWeighIn: DateStr | null
    }
  | {
      kind: 'ready'
      goal: number
      maintenance: number
      advice: CoachAdvice
      /** days left before the next suggestion, after a recent change (0 = can suggest now) */
      cooldownDays: number
      /** cheat days in the period without a guess — the advice gets better with one */
      unguessed: DateStr[]
    }

/** Everything the coach knows about a profile right now (same for the Today card and the assistant). */
export async function loadCoach(profile: Profile): Promise<CoachState> {
  const goal = profile.goalKgPerWeek
  if (goal == null) return { kind: 'off' }
  const end = shiftDay(todayStr(), -1)
  const [days, weights] = await Promise.all([
    loadDays(profile.id, shiftDay(end, -(MAX_FIT_DAYS - 1)), end),
    sortedWeights(profile.id),
  ])
  const fit = fitAt(days, weights, end)
  if (!fit) {
    // say exactly what's missing, over the widest period the estimate can use
    // (weigh-ins right after a big day don't count, so they aren't counted here either)
    const { intake, ws: inWindow } = prepare(days, weights, shiftDay(end, -(MAX_FIT_DAYS - 1)), end)
    return {
      kind: 'learning',
      daysLogged: intake.size,
      weighIns: inWindow.length,
      weighInSpan: inWindow.length
        ? Math.round((Date.parse(inWindow[inWindow.length - 1].date) - Date.parse(inWindow[0].date)) / 86_400_000)
        : 0,
      firstWeighIn: inWindow[0]?.date ?? null,
    }
  }
  const { maintenance, perWeek, unguessed, avgIntake } = fit
  const since = profile.coachUpdatedAt
    ? Math.floor((Date.now() - profile.coachUpdatedAt) / 86_400_000)
    : Infinity
  return {
    kind: 'ready',
    goal,
    maintenance,
    advice: coachAdvice(profile, goal, maintenance, perWeek, avgIntake),
    cooldownDays: Math.max(0, COACH_COOLDOWN_DAYS - since),
    unguessed,
  }
}

export function useCoach(profile: Profile): CoachState | undefined {
  return useLiveQuery(() => loadCoach(profile), [profile])
}

/* -------------------------------- weight -------------------------------- */

export function useChat(): ChatMessage[] | undefined {
  return useLiveQuery(() => db.chatMessages.orderBy('createdAt').toArray(), [])
}

export function useWeights(profileId: string | undefined): WeightEntry[] | undefined {
  return useLiveQuery(async () => (profileId ? sortedWeights(profileId) : []), [profileId])
}
