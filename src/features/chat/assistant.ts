import { db } from '@/db/db'
import {
  dayTotals,
  loadCoach,
  loadMaintenanceEstimate,
  loadWeekKcal,
  loadWeekTotals,
  resolveMaintenance,
  type CoachState,
} from '@/db/queries'
import {
  addIngredient,
  applyCoachTarget,
  addLogEntry,
  addMeal,
  addMealEvent,
  addQuickMeal,
  deleteIngredient,
  deleteLogEntry,
  deleteMeal,
  deleteQuickMeal,
  getSettings,
  ingredientUsage,
  setCheatDay,
  setWeight,
  updateIngredient,
  updateLogEntry,
  updateMeal,
  updateProfile,
  updateQuickMeal,
} from '@/db/repo'
import type { Ingredient, LogEntry, Profile } from '@/db/types'
import { coachHeadline } from '@/lib/coach'
import { lastNDays, shiftDay, todayStr } from '@/lib/dates'
import { KCAL_PER_KG, weightTrend } from '@/lib/weight'
import type { FunctionDeclaration, Schema, ToolResult } from '@/lib/gemini'
import {
  addMacros,
  fmtKcal,
  macrosForGrams,
  mealTotals,
  round1,
  scaleMacros,
  ZERO_MACROS,
  type Macros,
} from '@/lib/macros'

type Args = Record<string, unknown>

/* --------------------------------- context -------------------------------- */

/** Rebuilt on every message so the assistant always sees today's real numbers. */
/** Week, cheat day, weight and coach lines for one person's context block. */
async function progressLines(p: Profile): Promise<string[]> {
  const today = todayStr()
  const [week, cheat, coach, weights, estimate] = await Promise.all([
    loadWeekKcal(p.id, today),
    db.cheatDays.get(`${p.id}:${today}`),
    loadCoach(p),
    db.weights.where('profileId').equals(p.id).toArray(),
    loadMaintenanceEstimate(p.id),
  ])
  weights.sort((x, y) => x.date.localeCompare(y.date))
  const m = resolveMaintenance(p, estimate)
  const budget = p.kcalTarget * 7
  const eaten = Math.round([...week.byDay.values()].reduce((s, k) => s + k, 0))
  const dayNo = Math.round((Date.parse(today) - Date.parse(week.from)) / 86_400_000) + 1
  const pace = p.kcalTarget * dayNo
  const trend = weightTrend(weights)
  const latest = weights[weights.length - 1]
  return [
    `  Maintenance (burn rate): ${m ? `${m.kcal} kcal/day (${m.source === 'estimate' ? 'auto-estimated from recent food + weight (last 4 weeks, up to 8 when weigh-ins are sparse)' : 'saved fallback — not enough data to estimate'})` : 'unknown — not enough data yet'} · coach goal: ${p.goalKgPerWeek != null ? `lose ${p.goalKgPerWeek} kg/week` : 'off'}`,
    `  This week (${week.from} to ${week.to}, cheat estimates included): ${fmtKcal(eaten)} of ${fmtKcal(budget)} kcal budget; on pace by tonight would be ${fmtKcal(pace)} (${eaten > pace ? `${fmtKcal(eaten - pace)} over` : `${fmtKcal(pace - eaten)} under`})${weekBalance(week, p)}`,
    cheat
      ? `  Today is a CHEAT DAY — current whole-day estimate: ${cheat.kcal ? `${cheat.kcal} kcal` : 'none yet'}`
      : '  Today is a normal day (not a cheat day).',
    latest
      ? `  Weight: latest ${latest.kg} kg on ${latest.date}${trend ? `, 7-day avg ${round1(trend.avg7)} kg` : ''}${trend?.perWeek != null ? `, trend ${trend.perWeek > 0 ? '+' : ''}${trend.perWeek.toFixed(2)} kg/week (last 4 weeks)` : ', not enough weigh-ins for a trend yet'}`
      : '  Weight: no weigh-ins yet.',
    `  Coach: ${coachSummary(p, coach)}`,
  ]
}

/** "; vs burn for the whole week: −6,300" — eaten minus burn × 7, as on the Today card. */
function weekBalance(week: { byDay: Map<string, number>; burn: number | null }, p: Profile): string {
  const burn = week.burn ?? p.maintenanceKcal ?? null
  if (!burn) return ''
  const bal = Math.round([...week.byDay.values()].reduce((s, k) => s + k, 0) - burn * 7)
  return `; vs burn for the whole week (${burn}/day × 7 = ${burn * 7}): ${bal > 0 ? '+' : ''}${fmtKcal(bal)} kcal (${bal <= 0 ? `room to eat ${fmtKcal(-bal)} more this week and still break even` : 'already in a surplus for the week'})`
}

function coachSummary(p: Profile, coach: CoachState): string {
  if (coach.kind === 'off') return 'off (no goal set)'
  if (coach.kind === 'learning')
    return `learning — in the last 8 weeks: ${coach.daysLogged}/14 days with food logged, ${coach.weighIns} weigh-ins over ${coach.weighInSpan} days (needs 3+ over 10+ days)`
  const { advice, maintenance, cooldownDays } = coach
  const head = `${coachHeadline(advice.status, coach.goal)}; losing ${advice.losing.toFixed(2)} kg/week, burning ≈ ${maintenance} kcal/day`
  if (cooldownDays > 0) return `${head}; target changed recently, next check-in in ${cooldownDays} day(s)`
  const avg = `; averaging ${advice.avgIntake} kcal/day incl. cheat days (target ${p.kcalTarget})`
  if (advice.suggested === null)
    return `${head}${avg}; no target change suggested${advice.status !== 'on-track' ? ' — the pace is off because eating differs from the target, not because the target is wrong' : ''}`
  const guess = coach.unguessed.length ? `; cheat days without a guess (counted as ~2× a usual day — ask the user for a rough estimate): ${coach.unguessed.join(', ')}` : ''
  return `${head}${avg}; suggests changing the target ${p.kcalTarget} → ${advice.suggested} kcal (user can apply with apply_coach_target)${guess}`
}

export async function buildSystemPrompt(): Promise<string> {
  const settings = await getSettings()
  const profiles = await db.profiles.orderBy('sortOrder').toArray()
  const profile = profiles.find((p) => p.id === settings.activeProfileId) ?? profiles[0]
  const [ingredients, meals, quickMeals] = await Promise.all([
    db.ingredients.toArray(),
    db.meals.toArray(),
    db.quickMeals.toArray(),
  ])
  const byId = new Map(ingredients.map((i) => [i.id, i]))
  const today = todayStr()

  const other = profiles.find((p) => p.id !== profile?.id)

  // One block per person, with entry ids so a delete/edit doesn't need a lookup first.
  const blocks: string[] = []
  for (const p of profiles) {
    const entries = await db.logEntries.where('[profileId+date]').equals([p.id, today]).toArray()
    const t = dayTotals(entries)
    const progress = await progressLines(p)
    blocks.push(
      [
        `${p.name.toUpperCase()}${p.id === profile?.id ? ' (active — the person chatting)' : ''}`,
        `  Daily targets: ${p.kcalTarget} kcal, ${p.proteinTarget} g protein, ${p.carbsTarget} g carbs, ${p.fatTarget} g fat`,
        `  Eaten so far today: ${fmtKcal(t.kcal)} kcal, ${round1(t.protein)} g protein, ${round1(t.carbs)} g carbs, ${round1(t.fat)} g fat`,
        `  Remaining today: ${fmtKcal(p.kcalTarget - t.kcal)} kcal, ${round1(p.proteinTarget - t.protein)} g protein, ${round1(p.carbsTarget - t.carbs)} g carbs, ${round1(p.fatTarget - t.fat)} g fat`,
        entries.length
          ? `  Logged today: ${entries.map((e) => `“${e.name}” (${e.kcal} kcal, P${e.protein}, id ${e.id})`).join('; ')}`
          : '  Nothing logged yet today.',
        ...progress,
      ].join('\n'),
    )
  }
  const today_ = blocks.join('\n') || 'No profile yet.'

  const ing = ingredients
    .map((i) => `${i.name} [${i.kcal} kcal, P${i.protein} C${i.carbs} F${i.fat} per 100 g${i.pieceGrams ? `; 1 ${i.pieceLabel || 'piece'} = ${i.pieceGrams} g` : ''}]`)
    .join('; ')
  const mealLine = meals
    .map((m) => {
      const t = mealTotals(m, byId).macros
      const parts = m.items.map((it) => `${byId.get(it.ingredientId)?.name ?? '(deleted)'} ${it.grams} g`).join(', ')
      return `${m.name} — whole recipe ${fmtKcal(t.kcal)} kcal, P${round1(t.protein)}, ${m.servings} serving(s): ${parts}`
    })
    .join('\n  ')
  const quickLine = quickMeals
    .map((q) => `${q.name} (${q.kcal} kcal, P${q.protein} C${q.carbs} F${q.fat})`)
    .join('; ')

  return `You are the assistant inside a personal macro-tracking app. You can read AND change the user's data with your tools. Be brief, practical and friendly.
Reply in plain text only — no markdown, no asterisks, no headings. Keep answers under ~120 words unless asked for more.
Today is ${today}.

WHO IS WHO — read carefully:
- This app has two people: ${profiles.map((p) => p.name).join(' and ')}.
- The person chatting with you right now is ${profile?.name ?? 'the active profile'}. "I", "me", "my", "mine" = ${profile?.name ?? 'the active profile'}.
${other ? `- Any reference to someone else (girlfriend, boyfriend, partner, "she", "he", "her", "him", "for her", "for him", "she had") = ${other.name}.` : ''}
- EVERY tool that logs, lists or changes a person's data has a required "profile" argument. Always set it explicitly to the right person's name. Never guess: if it is unclear who ate something, ask.
- If both people ate a saved meal together, call split_meal ONCE (it creates both people's entries). Do not also call log_meal for them.

${today_}

Saved ingredients: ${ing || 'none'}
Saved meals (recipes):
  ${mealLine || 'none'}
Saved quick meals: ${quickLine || 'none'}

How to work:
- Refer to ingredients, meals and quick meals by NAME in tool calls; the app matches names for you. If a tool says several items match, ask the user which one.
- Do what the user asks directly — no need to ask permission for adds, edits or deletes they clearly requested. Do NOT change data they didn't ask you to change, and never log food just because it was discussed.
- Deleting an ingredient that is used in meals needs the user's go-ahead: if the tool reports it, tell the user which meals use it and only retry with force=true after they say yes.
- "Delete/remove the X I logged / from today / from my day" = delete_log_entry (the dashboard log). "Delete my X meal / recipe" = delete_meal (the saved recipe). If it is ambiguous, ask which one.
- delete_log_entry and update_log_entry work by name + profile + date (the ids shown above are optional). For another day, call list_log_entries first.
- NEVER say something was deleted, logged, added or changed unless you called the tool and it returned ok. If a tool fails, say so plainly. A change only counts if a tool ran.
- If the user wants a meal made from ingredients that don't exist yet, add those ingredients first (typical nutrition per 100 g from your own knowledge — no web), then create the meal.
- For "what should I eat" questions, suggest realistic ideas that fit the REMAINING macros, preferring saved ingredients/meals, with rough portions in grams.
- For a photo or a described food, estimate macros for the portion and say it's an estimate.
- After using tools, confirm in one short sentence what changed. The app also shows a ✅ line for each change.
- Dates are YYYY-MM-DD and default to today.

Cheat days, weekly budget and coach (features of this app — explain them if asked):
- A cheat day isn't judged against the daily target, but it still counts toward the week, using a rough estimate of the whole day's calories when one is set (the higher of estimate and logged food counts).
- Brain dump on a cheat day ("I had 2 slices of pizza, a beer, some fries…"): estimate each item with realistic portions (restaurant portions are big — round up rather than down), add anything already logged that day, and call set_cheat_day ONCE with kcal = the whole day's total. Do NOT log the items as separate entries unless the user asks. Reply with a short itemised list (item ≈ kcal) and the total, and say it's an estimate. If they add more food later, call set_cheat_day again with the NEW TOTAL (the current estimate is shown above for today; for other days use get_daily_totals).
- Weekly budget = daily target × 7 (Mon–Sun). Maintenance (burn rate) is estimated automatically from tracked food + the weight trend over the last 4 weeks (widening to 6–8 weeks when weigh-ins are sparse or bunched up); History's weekly balance compares each week to the burn estimated at that time, on tracked days only (negative = fat lost).
- The coach (when a goal is set) estimates maintenance from logged food + the weight trend and suggests a new target at most once a week, max 250 kcal per change. If the user asks to apply it, call apply_coach_target — never set kcal yourself to mimic it.
- For "how am I doing / how was my week / am I on track" use the numbers above, and get_progress for older weeks and weight history. Fat loss ≈ 7,700 kcal per kg; judge weight by the trend, not single weigh-ins.`
}

/* ---------------------------------- schema -------------------------------- */

const str_ = (description: string): Schema => ({ type: 'STRING', description })
const num_ = (description: string): Schema => ({ type: 'NUMBER', description })
const bool_ = (description: string): Schema => ({ type: 'BOOLEAN', description })

const PROFILE = str_('REQUIRED. Which person this is for — the exact profile name.')
const DATE = str_('Date as YYYY-MM-DD. Omit for today.')

const macros = (suffix: string) => ({
  kcal: num_(`Calories ${suffix}`),
  protein: num_(`Protein in grams ${suffix}`),
  carbs: num_(`Carbohydrates in grams ${suffix}`),
  fat: num_(`Fat in grams ${suffix}`),
})

const tool = (
  name: string,
  description: string,
  properties: Record<string, Schema>,
  required: string[] = [],
): FunctionDeclaration => ({ name, description, parameters: { type: 'OBJECT', properties, required } })

const MEAL_ITEMS: Schema = {
  type: 'ARRAY',
  description: 'Ingredients of the recipe',
  items: {
    type: 'OBJECT',
    properties: { ingredient: str_('Saved ingredient name'), grams: num_('Grams used in the whole recipe') },
    required: ['ingredient', 'grams'],
  },
}

export const TOOLS: FunctionDeclaration[] = [
  // ingredients
  tool(
    'add_ingredient',
    'Save a new ingredient to the library. Macros are per 100 g.',
    {
      name: str_('Ingredient name, e.g. "Chicken breast, raw"'),
      ...macros('per 100 g'),
      piece_grams: num_('Optional: grams in one piece (1 egg, 1 slice)'),
      piece_label: str_('Optional: name of the piece, e.g. "egg"'),
    },
    ['name', 'kcal', 'protein', 'carbs', 'fat'],
  ),
  tool(
    'update_ingredient',
    'Change an existing ingredient. Only pass the fields to change. Macros are per 100 g.',
    {
      name: str_('Current ingredient name'),
      new_name: str_('New name'),
      ...macros('per 100 g'),
      piece_grams: num_('Grams per piece (0 removes the piece unit)'),
      piece_label: str_('Piece name'),
    },
    ['name'],
  ),
  tool(
    'delete_ingredient',
    'Delete an ingredient from the library. Past log entries are unaffected; saved meals using it would count it as 0, so the tool asks for confirmation first.',
    { name: str_('Ingredient name'), force: bool_('Set true only after the user confirmed deleting an ingredient used in meals') },
    ['name'],
  ),
  // quick meals
  tool(
    'save_quick_meal',
    'Save a macros-only quick meal (food without ingredients) for one-tap logging later.',
    { name: str_('Short name'), ...macros('for one serving') },
    ['name', 'kcal', 'protein', 'carbs', 'fat'],
  ),
  tool(
    'update_quick_meal',
    'Change a saved quick meal. Only pass the fields to change.',
    { name: str_('Current name'), new_name: str_('New name'), ...macros('for one serving') },
    ['name'],
  ),
  tool('delete_quick_meal', 'Delete a saved quick meal.', { name: str_('Quick meal name') }, ['name']),
  // meals
  tool(
    'create_meal',
    'Create a saved meal (recipe) from existing ingredients.',
    {
      name: str_('Meal name'),
      items: MEAL_ITEMS,
      servings: num_('How many servings the recipe makes (default 1)'),
      recipe: str_('Optional cooking notes'),
    },
    ['name', 'items'],
  ),
  tool(
    'update_meal',
    'Change a saved meal. Only pass the fields to change; items replaces the whole ingredient list.',
    {
      name: str_('Current meal name'),
      new_name: str_('New name'),
      items: MEAL_ITEMS,
      servings: num_('Servings'),
      recipe: str_('Cooking notes'),
    },
    ['name'],
  ),
  tool('delete_meal', 'Delete a saved meal (recipe). Past log entries are unaffected.', { name: str_('Meal name') }, ['name']),
  // logging
  tool(
    'log_entry',
    'Log a food by its macros for the whole portion eaten.',
    { name: str_('Short food name'), ...macros('for the whole portion'), date: DATE, profile: PROFILE },
    ['profile', 'name', 'kcal', 'protein', 'carbs', 'fat'],
  ),
  tool(
    'log_ingredient',
    'Log a saved ingredient by weight.',
    { ingredient: str_('Saved ingredient name'), grams: num_('Grams eaten'), date: DATE, profile: PROFILE },
    ['profile', 'ingredient', 'grams'],
  ),
  tool(
    'log_meal',
    'Log a saved meal (recipe) for ONE person. If two people ate it, use split_meal instead.',
    {
      meal: str_('Saved meal name'),
      portion_percent: num_('Percent of the WHOLE recipe eaten (default 100)'),
      date: DATE,
      profile: PROFILE,
    },
    ['profile', 'meal'],
  ),
  tool(
    'split_meal',
    'Log a saved meal eaten by BOTH people, split by percent of the whole recipe. Creates an entry for each person.',
    {
      meal: str_('Saved meal name'),
      percent: num_('Percent of the whole recipe that the person named in "profile" ate; the other person gets the rest'),
      date: DATE,
      profile: str_('REQUIRED. The person whose share is "percent" — the exact profile name.'),
    },
    ['profile', 'meal', 'percent'],
  ),
  tool(
    'list_log_entries',
    'List what one person logged on a day (with ids).',
    { date: DATE, profile: PROFILE },
    ['profile'],
  ),
  tool(
    'update_log_entry',
    'Edit something in the dashboard log (found by name for a given person and day). Only pass the fields to change.',
    {
      name: str_('Name of the logged entry to edit (as shown in the log)'),
      profile: PROFILE,
      date: DATE,
      id: str_('Optional exact entry id, to disambiguate'),
      new_name: str_('New name'),
      ...macros('for the entry'),
    },
    ['profile', 'name'],
  ),
  tool(
    'delete_log_entry',
    'Delete something from the dashboard log (a food/meal that was LOGGED for a person on a day). Not for deleting saved recipes — use delete_meal for that.',
    {
      name: str_('Name of the logged entry to delete (as shown in the log)'),
      profile: PROFILE,
      date: DATE,
      id: str_('Optional exact entry id, to disambiguate'),
    },
    ['profile', 'name'],
  ),
  // tracking
  tool('log_weight', 'Record body weight.', { kg: num_('Weight in kg'), date: DATE, profile: PROFILE }, ['profile', 'kg']),
  tool(
    'set_cheat_day',
    'Mark or unmark a day as a cheat day. Cheat days still count toward the weekly total, using kcal (a rough estimate of the WHOLE day, everything eaten) when given. Calling again replaces the estimate.',
    {
      date: DATE,
      on: bool_('true to mark (default), false to unmark'),
      kcal: num_('Optional rough estimate of the whole day\'s calories'),
      profile: PROFILE,
    },
    ['profile'],
  ),
  tool(
    'update_targets',
    'Change daily targets and/or maintenance (calories burned per day). Only pass the ones to change.',
    {
      ...macros('per day'),
      maintenance: num_('Fallback maintenance kcal/day, used only when there is not enough data to estimate it automatically; 0 clears it'),
      goal: num_('Coach goal: kg to lose per week (0 = maintain)'),
      profile: PROFILE,
    },
    ['profile'],
  ),
  tool(
    'get_progress',
    'Weekly balances (last 8 weeks), weigh-ins and weight trend, maintenance and the coach status — for questions about progress over weeks.',
    { profile: PROFILE },
    ['profile'],
  ),
  tool(
    'apply_coach_target',
    "Apply the coach's suggested daily calorie target (also rebalances carbs/fat and saves maintenance). Only when the user asks.",
    { profile: PROFILE },
    ['profile'],
  ),
  tool(
    'get_daily_totals',
    'Read per-day eaten totals for recent days (with cheat days and their estimates), to answer questions about progress.',
    { days: num_('How many days back, including today (default 7, max 31)'), profile: PROFILE },
    ['profile'],
  ),
]

/** The tools, with the "profile" argument limited to the real profile names. */
export async function buildTools(): Promise<FunctionDeclaration[]> {
  const names = (await db.profiles.orderBy('sortOrder').toArray()).map((p) => p.name)
  if (names.length === 0) return TOOLS
  return TOOLS.map((t) =>
    t.parameters.properties.profile
      ? {
          ...t,
          parameters: {
            ...t.parameters,
            properties: { ...t.parameters.properties, profile: { ...t.parameters.properties.profile, enum: names } },
          },
        }
      : t,
  )
}

/* --------------------------------- helpers -------------------------------- */

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0)
const has = (a: Args, k: string) => typeof a[k] === 'number' && Number.isFinite(a[k] as number)
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const fail = (error: string): ToolResult => ({ response: { ok: false, error } })
const done = (summary: string, extra: Args = {}): ToolResult => ({ response: { ok: true, ...extra }, summary: `✅ ${summary}` })

function dateArg(a: Args): string {
  const d = str(a.date)
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : todayStr()
}

/** Find one item by name: exact match first, then a unique partial match. */
function find<T extends { name: string }>(items: T[], query: string, kind: string): { item: T } | { error: string } {
  const q = query.trim().toLowerCase()
  if (!q) return { error: `${kind} name is required` }
  const exact = items.filter((i) => i.name.toLowerCase() === q)
  if (exact.length === 1) return { item: exact[0] }
  const partial = items.filter((i) => i.name.toLowerCase().includes(q))
  if (partial.length === 1) return { item: partial[0] }
  if (partial.length === 0) return { error: `No ${kind} named "${query}"` }
  return { error: `Several ${kind}s match "${query}": ${partial.slice(0, 8).map((i) => i.name).join('; ')}. Ask the user which one.` }
}

async function profileFor(a: Args): Promise<Profile | { error: string }> {
  const profiles = await db.profiles.orderBy('sortOrder').toArray()
  const wanted = str(a.profile)
  if (wanted) {
    const f = find(profiles, wanted, 'profile')
    return 'item' in f ? f.item : f
  }
  const s = await getSettings()
  const p = profiles.find((x) => x.id === s.activeProfileId) ?? profiles[0]
  return p ?? { error: 'no profile exists' }
}

/** Find one logged entry: by exact id, or by name for a person + day. */
async function findEntry(a: Args): Promise<{ entry: LogEntry; who: string } | { error: string }> {
  const id = str(a.id)
  if (id) {
    const e = await db.logEntries.get(id)
    if (e) {
      const p = await db.profiles.get(e.profileId)
      return { entry: e, who: p?.name ?? 'someone' }
    }
  }
  const p = await profileFor(a)
  if ('error' in p) return p
  const date = dateArg(a)
  const rows = await db.logEntries.where('[profileId+date]').equals([p.id, date]).toArray()
  if (rows.length === 0) return { error: `${p.name} has nothing logged on ${date}` }
  const f = find(rows, str(a.name), 'logged entry')
  if ('error' in f) return { error: `${f.error} for ${p.name} on ${date}. Logged: ${rows.map((r) => r.name).join('; ')}` }
  return { entry: f.item, who: p.name }
}

const fmtM = (m: Macros) => `${Math.round(m.kcal)} kcal · P ${round1(m.protein)} · C ${round1(m.carbs)} · F ${round1(m.fat)}`

async function resolveItems(raw: unknown): Promise<{ items: { ingredientId: string; grams: number }[] } | { error: string }> {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'items must be a non-empty list' }
  const ingredients = await db.ingredients.toArray()
  const items: { ingredientId: string; grams: number }[] = []
  const problems: string[] = []
  for (const r of raw as Args[]) {
    const f = find(ingredients, str(r?.ingredient), 'ingredient')
    if ('error' in f) problems.push(f.error)
    else items.push({ ingredientId: f.item.id, grams: num(r?.grams) })
  }
  if (problems.length) return { error: `${problems.join(' | ')}. Add missing ingredients first with add_ingredient.` }
  return { items }
}

/* ---------------------------------- run ----------------------------------- */

export async function runTool(name: string, a: Args): Promise<ToolResult> {
  switch (name) {
    /* ingredients */
    case 'add_ingredient': {
      const label = str(a.name)
      if (!label) return fail('name is required')
      const all = await db.ingredients.toArray()
      const dupe = all.find((i) => i.name.toLowerCase() === label.toLowerCase())
      if (dupe) return fail(`"${dupe.name}" already exists`)
      const pg = num(a.piece_grams)
      const m = { kcal: num(a.kcal), protein: num(a.protein), carbs: num(a.carbs), fat: num(a.fat) }
      await addIngredient({ name: label, ...m, pieceGrams: pg > 0 ? pg : null, pieceLabel: str(a.piece_label) })
      return done(`Added ingredient “${label}” (${fmtM(m)} per 100 g)`)
    }
    case 'update_ingredient': {
      const f = find(await db.ingredients.toArray(), str(a.name), 'ingredient')
      if ('error' in f) return fail(f.error)
      const i: Ingredient = f.item
      const pg = has(a, 'piece_grams') ? num(a.piece_grams) : i.pieceGrams ?? 0
      const next = {
        name: str(a.new_name) || i.name,
        kcal: has(a, 'kcal') ? num(a.kcal) : i.kcal,
        protein: has(a, 'protein') ? num(a.protein) : i.protein,
        carbs: has(a, 'carbs') ? num(a.carbs) : i.carbs,
        fat: has(a, 'fat') ? num(a.fat) : i.fat,
        pieceGrams: pg > 0 ? pg : null,
        pieceLabel: str(a.piece_label) || i.pieceLabel,
      }
      await updateIngredient(i.id, next)
      return done(`Updated ingredient “${next.name}” (${fmtM(next)} per 100 g)`)
    }
    case 'delete_ingredient': {
      const f = find(await db.ingredients.toArray(), str(a.name), 'ingredient')
      if ('error' in f) return fail(f.error)
      const used = await ingredientUsage(f.item.id)
      if (used > 0 && a.force !== true) {
        const meals = (await db.meals.toArray()).filter((m) => m.items.some((it) => it.ingredientId === f.item.id))
        return { response: { ok: false, needs_confirmation: true, error: `"${f.item.name}" is used in ${used} saved meal(s): ${meals.map((m) => m.name).join(', ')}. Ask the user; retry with force=true only if they confirm.` } }
      }
      await deleteIngredient(f.item.id)
      return done(`Deleted ingredient “${f.item.name}”`)
    }

    /* quick meals */
    case 'save_quick_meal': {
      const label = str(a.name)
      if (!label) return fail('name is required')
      const m = { kcal: num(a.kcal), protein: num(a.protein), carbs: num(a.carbs), fat: num(a.fat) }
      await addQuickMeal({ name: label, ...m })
      return done(`Saved quick meal “${label}” (${fmtM(m)})`)
    }
    case 'update_quick_meal': {
      const f = find(await db.quickMeals.toArray(), str(a.name), 'quick meal')
      if ('error' in f) return fail(f.error)
      const q = f.item
      const next = {
        name: str(a.new_name) || q.name,
        kcal: has(a, 'kcal') ? num(a.kcal) : q.kcal,
        protein: has(a, 'protein') ? num(a.protein) : q.protein,
        carbs: has(a, 'carbs') ? num(a.carbs) : q.carbs,
        fat: has(a, 'fat') ? num(a.fat) : q.fat,
      }
      await updateQuickMeal(q.id, next)
      return done(`Updated quick meal “${next.name}” (${fmtM(next)})`)
    }
    case 'delete_quick_meal': {
      const f = find(await db.quickMeals.toArray(), str(a.name), 'quick meal')
      if ('error' in f) return fail(f.error)
      await deleteQuickMeal(f.item.id)
      return done(`Deleted quick meal “${f.item.name}”`)
    }

    /* meals */
    case 'create_meal': {
      const label = str(a.name)
      if (!label) return fail('name is required')
      const r = await resolveItems(a.items)
      if ('error' in r) return fail(r.error)
      await addMeal({ name: label, items: r.items, servings: num(a.servings) || 1, recipeText: str(a.recipe) })
      return done(`Created meal “${label}” with ${r.items.length} ingredient(s)`)
    }
    case 'update_meal': {
      const f = find(await db.meals.toArray(), str(a.name), 'meal')
      if ('error' in f) return fail(f.error)
      const m = f.item
      let items = m.items
      if (a.items !== undefined) {
        const r = await resolveItems(a.items)
        if ('error' in r) return fail(r.error)
        items = r.items
      }
      await updateMeal(m.id, {
        name: str(a.new_name) || m.name,
        items,
        servings: has(a, 'servings') ? num(a.servings) || 1 : m.servings,
        recipeText: a.recipe !== undefined ? str(a.recipe) : m.recipeText,
      })
      return done(`Updated meal “${str(a.new_name) || m.name}”`)
    }
    case 'delete_meal': {
      const f = find(await db.meals.toArray(), str(a.name), 'meal')
      if ('error' in f) return fail(f.error)
      await deleteMeal(f.item.id)
      return done(`Deleted meal “${f.item.name}”`)
    }

    /* logging */
    case 'log_entry': {
      const label = str(a.name)
      if (!label) return fail('name is required')
      const p = await profileFor(a)
      if ('error' in p) return fail(p.error)
      const m = { kcal: num(a.kcal), protein: num(a.protein), carbs: num(a.carbs), fat: num(a.fat) }
      await addLogEntry({ profileId: p.id, date: dateArg(a), name: label, macros: m, source: 'quick', sourceId: null, grams: null })
      return done(`Logged “${label}” for ${p.name} — ${fmtM(m)}`)
    }
    case 'log_ingredient': {
      const f = find(await db.ingredients.toArray(), str(a.ingredient), 'ingredient')
      if ('error' in f) return fail(f.error)
      const grams = num(a.grams)
      if (grams <= 0) return fail('grams must be greater than 0')
      const p = await profileFor(a)
      if ('error' in p) return fail(p.error)
      const m = macrosForGrams(f.item, grams)
      await addLogEntry({ profileId: p.id, date: dateArg(a), name: f.item.name, macros: m, source: 'ingredient', sourceId: f.item.id, grams })
      return done(`Logged ${grams} g ${f.item.name} for ${p.name} — ${fmtM(m)}`)
    }
    case 'log_meal':
    case 'split_meal': {
      const [meals, ingredients, profiles] = await Promise.all([
        db.meals.toArray(),
        db.ingredients.toArray(),
        db.profiles.orderBy('sortOrder').toArray(),
      ])
      const f = find(meals, str(a.meal), 'meal')
      if ('error' in f) return fail(f.error)
      const meal = f.item
      const totals = mealTotals(meal, new Map(ingredients.map((i) => [i.id, i])))
      const p = await profileFor(a)
      if ('error' in p) return fail(p.error)
      const date = dateArg(a)
      const warn = totals.missing.length ? ' (some ingredients of this meal no longer exist and count as 0)' : ''

      if (name === 'log_meal') {
        const pct = has(a, 'portion_percent') ? Math.min(1000, num(a.portion_percent)) : 100
        const m = scaleMacros(totals.macros, pct / 100)
        await addLogEntry({ profileId: p.id, date, name: meal.name, macros: m, source: 'meal', sourceId: meal.id, grams: null })
        return done(`Logged ${pct}% of “${meal.name}” for ${p.name} — ${fmtM(m)}${warn}`)
      }

      const other = profiles.find((x) => x.id !== p.id)
      if (profiles.length !== 2 || !other) return fail('Splitting needs exactly two profiles')
      const pct = Math.min(100, num(a.percent))
      const mine = scaleMacros(totals.macros, pct / 100)
      const theirs = scaleMacros(totals.macros, (100 - pct) / 100)
      await addMealEvent({
        date,
        name: meal.name,
        mealId: meal.id,
        total: totals.macros,
        totalGrams: null,
        splits: [
          { profileId: p.id, mode: 'pct', value: pct, macros: mine },
          { profileId: other.id, mode: 'pct', value: 100 - pct, macros: theirs },
        ],
      })
      return done(`Split “${meal.name}”: ${p.name} ${pct}% (${fmtM(mine)}), ${other.name} ${100 - pct}% (${fmtM(theirs)})${warn}`)
    }
    case 'list_log_entries': {
      const p = await profileFor(a)
      if ('error' in p) return fail(p.error)
      const date = dateArg(a)
      const rows = await db.logEntries.where('[profileId+date]').equals([p.id, date]).toArray()
      return {
        response: {
          ok: true,
          profile: p.name,
          date,
          entries: rows.map((e) => ({ id: e.id, name: e.name, kcal: e.kcal, protein: e.protein, carbs: e.carbs, fat: e.fat, shared_split: !!e.mealEventId })),
        },
      }
    }
    case 'update_log_entry': {
      const r = await findEntry(a)
      if ('error' in r) return fail(r.error)
      const e = r.entry
      const m = {
        kcal: has(a, 'kcal') ? num(a.kcal) : e.kcal,
        protein: has(a, 'protein') ? num(a.protein) : e.protein,
        carbs: has(a, 'carbs') ? num(a.carbs) : e.carbs,
        fat: has(a, 'fat') ? num(a.fat) : e.fat,
      }
      const label = str(a.new_name) || e.name
      await updateLogEntry(e.id, { name: label, macros: m })
      return done(`Updated “${label}” for ${r.who} (${fmtM(m)})`)
    }
    case 'delete_log_entry': {
      const r = await findEntry(a)
      if ('error' in r) return fail(r.error)
      await deleteLogEntry(r.entry.id)
      return done(`Deleted “${r.entry.name}” from ${r.who}’s log (${r.entry.date})`)
    }

    /* tracking */
    case 'log_weight': {
      const kg = num(a.kg)
      if (kg <= 0) return fail('kg must be greater than 0')
      const p = await profileFor(a)
      if ('error' in p) return fail(p.error)
      const date = dateArg(a)
      await setWeight(p.id, date, kg)
      return done(`Recorded ${kg} kg for ${p.name} on ${date}`)
    }
    case 'set_cheat_day': {
      const p = await profileFor(a)
      if ('error' in p) return fail(p.error)
      const on = a.on !== false
      const date = dateArg(a)
      const kcal = a.kcal === undefined ? undefined : num(a.kcal)
      await setCheatDay(p.id, date, on, kcal)
      return done(
        `${on ? 'Marked' : 'Unmarked'} ${date} as a cheat day for ${p.name}` +
          (on && kcal ? ` (estimate ${Math.round(kcal)} kcal)` : ''),
      )
    }
    case 'update_targets': {
      const p = await profileFor(a)
      if ('error' in p) return fail(p.error)
      const patch: Partial<Profile> = {}
      if (has(a, 'kcal')) patch.kcalTarget = num(a.kcal)
      if (has(a, 'protein')) patch.proteinTarget = num(a.protein)
      if (has(a, 'carbs')) patch.carbsTarget = num(a.carbs)
      if (has(a, 'fat')) patch.fatTarget = num(a.fat)
      if (has(a, 'maintenance')) patch.maintenanceKcal = num(a.maintenance) || null
      if (has(a, 'goal')) patch.goalKgPerWeek = num(a.goal)
      if (Object.keys(patch).length === 0) return fail('pass at least one target')
      await updateProfile(p.id, patch)
      const n = { ...p, ...patch }
      return done(
        `Targets for ${p.name}: ${n.kcalTarget} kcal · P ${n.proteinTarget} · C ${n.carbsTarget} · F ${n.fatTarget}` +
          (n.maintenanceKcal ? ` · maintenance ${n.maintenanceKcal} kcal` : ''),
      )
    }
    case 'get_progress': {
      const p = await profileFor(a)
      if ('error' in p) return fail(p.error)
      const [weeks, coach, weights] = await Promise.all([
        loadWeekTotals(p.id, 8),
        loadCoach(p),
        db.weights.where('profileId').equals(p.id).toArray(),
      ])
      weights.sort((x, y) => x.date.localeCompare(y.date))
      const trend = weightTrend(weights)
      return {
        response: {
          ok: true,
          profile: p.name,
          note: 'balance = kcal eaten minus that week\'s burn rate × tracked days (negative = fat lost). vs says what it was compared to.',
          weeks: weeks.map((w) => {
            const burn = w.burn ?? p.maintenanceKcal ?? null
            const base = burn ?? p.kcalTarget
            const diff = Math.round(w.kcal - base * w.daysTracked)
            return {
              from: w.from,
              to: w.to,
              kcal: Math.round(w.kcal),
              daysTracked: w.daysTracked,
              vs: w.burn ? `estimated burn ${w.burn}/day` : burn ? `saved maintenance ${burn}/day` : `target ${base}/day`,
              balance: diff,
              approxKg: burn ? round1(diff / KCAL_PER_KG) : null,
            }
          }),
          weighIns: weights.filter((w) => w.date >= shiftDay(todayStr(), -56)).map((w) => ({ date: w.date, kg: w.kg })),
          trend: trend && { avg7: round1(trend.avg7), kgPerWeek: trend.perWeek === null ? null : Math.round(trend.perWeek * 100) / 100 },
          coach: coachSummary(p, coach),
        },
      }
    }
    case 'apply_coach_target': {
      const p = await profileFor(a)
      if ('error' in p) return fail(p.error)
      const coach = await loadCoach(p)
      if (coach.kind === 'off') return fail(`the coach is off for ${p.name} — set a goal first (update_targets goal)`)
      if (coach.kind === 'learning') return fail('the coach needs ~2 weeks of food logs and weigh-ins first')
      if (coach.cooldownDays > 0) return fail(`target was changed recently — next check-in in ${coach.cooldownDays} day(s)`)
      const s = coach.advice.suggested
      if (s === null) return fail(`no change suggested — target ${p.kcalTarget} already fits`)
      await applyCoachTarget(p, s, coach.maintenance)
      return done(`Target for ${p.name}: ${p.kcalTarget} → ${s} kcal (maintenance ${coach.maintenance})`)
    }
    case 'get_daily_totals': {
      const p = await profileFor(a)
      if ('error' in p) return fail(p.error)
      const n = Math.min(31, Math.max(1, Math.round(num(a.days) || 7)))
      const days = lastNDays(n)
      const rows = (await db.logEntries.where('profileId').equals(p.id).toArray()).filter((e) => e.date >= days[0])
      const by = new Map<string, Macros>()
      for (const e of rows) by.set(e.date, addMacros(by.get(e.date) ?? ZERO_MACROS, e))
      const cheats = new Map(
        (await db.cheatDays.where('profileId').equals(p.id).toArray()).map((c) => [c.date, c.kcal ?? null]),
      )
      return {
        response: {
          ok: true,
          profile: p.name,
          targets: { kcal: p.kcalTarget, protein: p.proteinTarget, carbs: p.carbsTarget, fat: p.fatTarget },
          days: days.map((d) => {
            const m = by.get(d) ?? ZERO_MACROS
            const day = { date: d, kcal: Math.round(m.kcal), protein: round1(m.protein), carbs: round1(m.carbs), fat: round1(m.fat) }
            if (!cheats.has(d)) return day
            const estimate = cheats.get(d) ?? null
            return { ...day, cheatDay: true, estimate, countedKcal: Math.round(Math.max(m.kcal, estimate ?? 0)) }
          }),
        },
      }
    }
  }
  return fail(`unknown tool ${name}`)
}
