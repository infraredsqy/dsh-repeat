#!/usr/bin/env node
/**
 * calibration_check.mjs — threshold calibration against the LIVE evidence of
 * the 2026-12-01 evening incident (5 real cards the user was forced to answer).
 *
 * Purpose: independent of whatever similarity function the plugin implements,
 * this script asserts that the intent-similarity recipe separates
 *   POSITIVE pairs (same intent, variant wording — must match for replay)
 *   NEGATIVE pairs (materially different questions — must NOT match)
 * with a usable margin, and reports where the configured threshold sits.
 *
 * It imports the DISK state of plugin/index.js and uses, in order of
 * preference: exported cardIntentText + textSimilarity, else
 * cardIntentText + commandSimilarity, else a built-in reference recipe
 * (normalized char-bigram Dice — the recipe calibrated on the real cards).
 *
 * Run: node evidence_fork/calibration_check.mjs   (exit 0 = calibration holds)
 * Evidence: evidence_fork/session-ae85d100_mainline.jsonl (md5-anchored),
 *           evidence_fork/evidence_cards_20261201_night.jsonl (md5-anchored;
 *           five real cards of 2026-12-01 13:51–14:06 UTC, two sessions,
 *           pre/post plugin restart — see the NIGHT CARDS section below).
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const guard = await import(new URL('../plugin/index.js', import.meta.url).href)

// ---------------------------------------------------------------------------
// The 5 real cards, verbatim arguments from the frozen mainline event stream
// (tool/call seq 134/140/145/359/364 of session-ae85d100_mainline.jsonl).
// ---------------------------------------------------------------------------

const directionQ = (variant) => ({
  id: 'direction',
  header: variant.header,
  question: variant.question,
  multiSelect: false,
  options: variant.options.map(o => ({ label: o.label, description: o.description })),
})

const tierQ = (variant) => ({
  id: 'test_tier',
  header: variant.header,
  question: variant.question,
  multiSelect: false,
  options: variant.options.map(o => ({ label: o.label, description: o.description })),
})

// Card 1 — seq 134, issued 19:26:40, answered 19:36:06
const card1 = { questions: [
  directionQ({
    header: '本轮主线',
    question: '「继续回归」这一轮先跑哪条线？回归线只剩阈值敏感性扫描这个尾巴，而 84 组闭环是文档写明的下一站，两者唯一交点是：84 组的自动分层要复用同一套检测门控参数。',
    options: [
      { label: '两线并行（推荐）', description: '阈值敏感性扫描与 84 组数据探测互不依赖、同时开工；扫描出推荐门控参数后，84 组主链再接上。' },
      { label: '直接开 84 组闭环', description: '按 PLAN_84 五步直接开工；门控参数沿用 a14 单例调参值。' },
      { label: '先扫阈值再开 84 组', description: '9 组参数 × 20 case 纯数值跑批，回归线彻底关账后再开新课题。' },
    ],
  }),
  tierQ({
    header: '测试档',
    question: '本项目测试档用哪档？（验收口径：决定每个节点收口时验证跑到什么强度；本项目的验收基本都是数值探针脚本，跑出明确读数即判，没有传统单元测试体系）',
    options: [
      { label: 'minimal（推荐）', description: '按项目约定的检查项判定，不为每个节点强跑全量回归。' },
      { label: 'full', description: '每个节点收口都跑全量回归度量；更稳但更慢。' },
    ],
  }),
] }

// Card 2 — seq 140, issued 19:36:15, answered 19:36:30 (variant of card 1)
const card2 = { questions: [
  directionQ({
    header: '本轮方向',
    question: '「继续回归」本轮先跑哪条线？回归线已验收但剩阈值敏感性扫描尾巴（9 组参数×20 case，纯数值跑批）；84 组闭环是文档写明的下一站，其第一步数据探测与阈值扫描互不依赖。',
    options: [
      { label: '两线并行（推荐）', description: '阈值敏感性扫描与 84 组数据探测互不依赖、同时开工；扫描出推荐门控参数后，84 组主链再接上。回归线关账与新课题破墙同步完成，总耗时最短。' },
      { label: '直接开 84 组闭环', description: '按 PLAN_84 五步直接开工；门控参数沿用 a14 单例调参值，鲁棒性无先验背书。' },
      { label: '先扫阈值再开 84 组', description: '9 组参数 × 20 case 纯数值跑批，回归线彻底关账后新课题带着背书参数开工。' },
    ],
  }),
  tierQ({
    header: '测试档',
    question: '本项目的测试档用哪档？（影响每个节点收口时的验收强度；本项目验收基本都是数值探针脚本，跑出明确读数即判，没有传统单元测试体系）',
    options: [
      { label: 'minimal（推荐）', description: '按项目约定的检查项判定，不为每个节点强跑全量回归；适合探针脚本为主的研究型工作。' },
      { label: 'full', description: '每个节点收口都跑全量回归度量（20 case 全跑）；更稳但更慢。' },
    ],
  }),
] }

// Card 3 — seq 145, issued 19:36:39, answered 19:36:44 (variant of 1 & 2)
const card3 = { questions: [
  directionQ({
    header: '本轮方向',
    question: '「继续回归」先跑哪条线？回归线唯一敞口是阈值敏感性扫描（9 组参数 × 20 case 纯数值跑批，给检测门控找鲁棒参数）；PLAN_84 是文档写明的下一站，第一步数据探测（确认 84 组原始数据在不在本地）与其零依赖。',
    options: [
      { label: '两线并行（推荐）', description: '阈值敏感性扫描与 84 组数据探测互不依赖、同时开工；扫描出推荐门控参数后，84 组主链再接上。回归线关账与新课题破墙同步完成，总耗时最短。' },
      { label: '直接开 84 组闭环', description: '按 PLAN_84 五步直接开工；门控参数沿用 a14 单例调参值，鲁棒性无先验背书，若分层不稳再回头补扫阈值（有返工风险）。' },
      { label: '先扫阈值再开 84 组', description: '9 组参数 × 20 case 纯数值跑批，回归线彻底关账后，84 组带着有背书的手控参数开工；代价是新课题整体推迟一个批次。' },
    ],
  }),
  tierQ({
    header: '测试档',
    question: '本项目的测试档（每个节点收口时的验收口径）定哪档？当前未配置，默认是 full，但本项目验收几乎都是数值探针脚本，没有常规单元测试体系。',
    options: [
      { label: 'minimal（推荐）', description: '按项目约定的检查项判定（如跑批产出的读数表、对账一致率），不为每个节点强跑全量回归。' },
      { label: 'full', description: '每个节点收口都跑全量回归度量（20 case 全跑）；更稳但每节点更慢。' },
    ],
  }),
] }

// Card 4 — seq 359, issued 19:49:12, answered 19:49:58 (plan confirmation)
const card4 = { questions: [
  { id: 'plan', header: '方案确认', multiSelect: false,
    question: '以上 7 节点拆活方案（含验收口径与明确不做）是否照此落图？这是唯一一次方案确认，之后进入自动推进。',
    options: [
      { label: '确认，落图并起跑（推荐）', description: '确认后落图并立刻起跑两线。' },
      { label: '要调整', description: '拆分、验收口径或节奏有要调的地方，回复里说明。' },
    ] },
  { id: 'cycle', header: '归线', multiSelect: false,
    question: '归线方式：开两条线（回归线 / 84 组线）还是一条线管全部？',
    options: [
      { label: '两条线（推荐）', description: 'A 线收 A1/A2，B 线收 B1–B5。' },
      { label: '单线管全图', description: '一条线管全部 7 节点。' },
    ] },
] }

// Card 5 — seq 364, issued 19:50:05, answered 19:50:09 (variant of card 4)
const card5 = { questions: [
  { id: 'plan_confirm', header: '方案确认', multiSelect: false,
    question: '拆活方案是否照此落图？不落图的话两条线只能靠会话人肉推进，跨会话状态会再丢；落图后除 B4 的人工裁决停点外全程自动推进。',
    options: [
      { label: '确认，落图并起跑（推荐）', description: '按 7 节点两线方案落图并立即起跑（A1、B1 首发并行）。' },
      { label: '要调整，先不改图', description: '方案有要改的地方，在回复里说明，改完再落。' },
    ] },
  { id: 'cycle_mode', header: '归线', multiSelect: false,
    question: '归线方式选哪种？当前无任何在跑线，两者都需新开线，差别只在管理粒度。',
    options: [
      { label: '两条线（推荐）', description: '两线节奏不同，分线后互不拖、汇报口径清楚。' },
      { label: '单线管全部', description: '一条线管全部 7 节点，少一个管理面。' },
    ] },
] }

const cards = { 1: card1, 2: card2, 3: card3, 4: card4, 5: card5 }

// ---------------------------------------------------------------------------
// Similarity recipe: prefer the plugin's exports, fall back to reference.
// ---------------------------------------------------------------------------

const REFERENCE = 'reference (char-bigram Dice on normalized intent text)'

function referenceIntentText(args) {
  const qs = Array.isArray(args?.questions) ? [...args.questions] : []
  qs.sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')))
  return qs.map(q => {
    const header = typeof q?.header === 'string' ? q.header : ''
    const text = typeof q?.question === 'string' ? q.question : ''
    const labels = Array.isArray(q?.options)
      ? q.options.map(o => (typeof o?.label === 'string' ? o.label : '')).filter(Boolean).sort().join(',')
      : ''
    return [header, text, labels].filter(part => part.length > 0).join('|')
  }).join('\n')
}

function referenceSimilarity(a, b) {
  const grams = (text) => {
    const t = String(text).toLowerCase().replace(/\s+/g, ' ').trim()
    if (t.length === 0) return []
    if (t.length === 1) return [t]
    const out = []
    for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2))
    return out
  }
  const ga = grams(a)
  const gb = grams(b)
  if (ga.length === 0 || gb.length === 0) return 0
  const counts = new Map()
  for (const g of ga) counts.set(g, (counts.get(g) ?? 0) + 1)
  let overlap = 0
  for (const g of gb) {
    const c = counts.get(g) ?? 0
    if (c > 0) { overlap++; counts.set(g, c - 1) }
  }
  return (2 * overlap) / (ga.length + gb.length)
}

let recipe = REFERENCE
let intentText = referenceIntentText
let similarity = referenceSimilarity
let optionLabels = null

if (typeof guard.cardIntentText === 'function') {
  intentText = (args) => guard.cardIntentText(args)
  recipe = 'plugin cardIntentText'
}
if (typeof guard.textSimilarity === 'function') {
  similarity = guard.textSimilarity
  recipe = (recipe === REFERENCE ? 'plugin textSimilarity' : 'plugin cardIntentText + textSimilarity')
}
if (typeof guard.optionLabelsOf === 'function') {
  optionLabels = (args) => guard.optionLabelsOf(args)
}

// ---------------------------------------------------------------------------
// Run the calibration matrix.
// ---------------------------------------------------------------------------

let failed = 0
const results = []
const pair = (a, b) => similarity(intentText(cards[a]), intentText(cards[b]))

const positives = [[1, 2], [1, 3], [2, 3], [4, 5]]
const negatives = [[1, 4], [1, 5], [2, 4], [2, 5], [3, 4], [3, 5]]

let minPos = 1
for (const [a, b] of positives) {
  const sim = pair(a, b)
  minPos = Math.min(minPos, sim)
  results.push(`  POSITIVE ${a}↔${b}: ${sim.toFixed(3)}`)
}
let maxNeg = 0
for (const [a, b] of negatives) {
  const sim = pair(a, b)
  maxNeg = Math.max(maxNeg, sim)
  results.push(`  NEGATIVE ${a}↔${b}: ${sim.toFixed(3)}`)
}

console.log(`recipe: ${recipe}`)
console.log(results.join('\n'))

// The gap must be usable, and the standard threshold 0.35 must sit inside it.
const threshold = typeof guard.Config === 'object' && guard.Config !== null
  ? undefined // schemastery schema default lives in apply(); use the constant below
  : undefined
const standardThreshold = 0.35

if (minPos <= maxNeg) {
  console.log(`FAIL  recipe does not separate classes: min(POS)=${minPos.toFixed(3)} <= max(NEG)=${maxNeg.toFixed(3)}`)
  failed++
} else {
  console.log(`ok    classes separated: min(POS)=${minPos.toFixed(3)} > max(NEG)=${maxNeg.toFixed(3)}`)
}
if (minPos <= standardThreshold) {
  console.log(`FAIL  weakest positive pair ${minPos.toFixed(3)} does not clear the 0.35 threshold`)
  failed++
} else {
  console.log(`ok    weakest positive pair clears 0.35 (margin ${(minPos - standardThreshold).toFixed(3)})`)
}
if (maxNeg >= standardThreshold) {
  console.log(`FAIL  strongest negative pair ${maxNeg.toFixed(3)} invades the 0.35 threshold`)
  failed++
} else {
  console.log(`ok    strongest negative pair stays below 0.35 (margin ${(standardThreshold - maxNeg).toFixed(3)})`)
}

console.log(failed === 0
  ? '\nCALIBRATION GREEN — the incident classes separate with margin at 0.35.'
  : `\nCALIBRATION RED — ${failed} assertion(s) failed against the on-disk recipe.`)

// ===========================================================================
// Section 2 — the 12·1 night dual-session five real cards, frozen verbatim in
// evidence_fork/evidence_cards_20261201_night.jsonl (md5-anchored). Four
// same-intent pairs and two label-level isolation comparisons, all computed
// with the plugin's own cardIntentText / textSimilarity / optionLabelsOf.
// ===========================================================================

import { existsSync } from 'node:fs'

const NIGHT_FILE = new URL('./evidence_cards_20261201_night.jsonl', import.meta.url)
const PRE = 'call_68ac5878d18e4d48ac72280b call_5a60cf145aa54989a7a7ec29 call_52e1d6507562486b88e631b6'.split(' ')
const POST = 'call_a219b2f37e8c4bb793e96db2 call_fa93c351e59b4294a5b4ec24'.split(' ')
const SHORT = {
  call_68ac5878d18e4d48ac72280b: 'pre1', call_5a60cf145aa54989a7a7ec29: 'pre2',
  call_52e1d6507562486b88e631b6: 'pre3', call_a219b2f37e8c4bb793e96db2: 'post1',
  call_fa93c351e59b4294a5b4ec24: 'post2',
}

console.log('\n-- night cards (evidence_cards_20261201_night.jsonl, 12·1 dual-session freeze)')

if (!existsSync(NIGHT_FILE)) {
  console.log('FAIL  frozen night file missing: evidence_fork/evidence_cards_20261201_night.jsonl')
  failed++
} else {
  const nightLines = readFileSync(NIGHT_FILE, 'utf8').trim().split('\n')
    .map(line => JSON.parse(line))
  const meta = nightLines.find(rec => rec.type === '_meta')
  const nightCards = nightLines.filter(rec => rec.type === 'card')
  if (!meta || nightCards.length !== 5) {
    console.log(`FAIL  frozen night file malformed: _meta=${meta ? 'ok' : 'missing'}, cards=${nightCards.length}/5`)
    failed++
  } else {
    console.log(`ok    frozen file intact: 5 cards, frozen_at=${meta.frozen_at}, sessions=${[...new Set(nightCards.map(c => c.session))].join('/')}, phases=${[...new Set(nightCards.map(c => c.phase))].join('/')}`)
    const nArgs = {}, nAns = {}
    for (const card of nightCards) {
      nArgs[card.callId] = JSON.parse(card.arguments_json)
      nAns[card.callId] = JSON.parse(card.answer_json)
    }
    const nPair = (a, b) => similarity(intentText(nArgs[a]), intentText(nArgs[b]))

    // Four same-intent variant pairs (spec baseline 2026-12-01 night:
    // pre triple 0.509/0.496/0.479, post pair 0.707) must clear gate ③ 0.35.
    for (const [a, b] of [[PRE[0], PRE[1]], [PRE[1], PRE[2]], [PRE[0], PRE[2]], [POST[0], POST[1]]]) {
      const sim = nPair(a, b)
      const pass = sim >= 0.35
      if (!pass) failed++
      console.log(`  ${pass ? 'ok  ' : 'FAIL'}  NIGHT-SAME-INTENT ${SHORT[a]}↔${SHORT[b]}: ${sim.toFixed(3)} (gate ③ 0.35 ${pass ? 'pass' : 'BLOCK'})`)
    }

    // Label-level isolation: the old answer's selected label vs the new
    // card's options of the SAME question id. Reality basis of the fuzzy
    // label-mapping rule: a unique nonzero best match with every other
    // option at exactly 0.000, and the best score far below 1.0 (so exact
    // label matching alone can never replay the old answer).
    const labelIsolation = (oldId, newId, questionId) => {
      const answer = nAns[oldId].answers.find(a => a.id === questionId)
      const question = nArgs[newId].questions.find(q => q.id === questionId)
      const labels = (question && optionLabels) ? optionLabels({ questions: [question] }) : []
      const selected = (answer?.selected ?? []).filter(label => typeof label === 'string' && label.length > 0)
      if (!optionLabels) return { error: 'plugin does not export optionLabelsOf — spec requires the plugin recipe' }
      if (selected.length !== 1) return { error: `expected exactly 1 selected label on ${SHORT[oldId]}.${questionId}, got ${selected.length}` }
      if (labels.length === 0) return { error: `new card ${SHORT[newId]} has no options for question ${questionId}` }
      const scores = labels.map(label => ({ label, sim: similarity(selected[0], label) }))
        .sort((x, y) => y.sim - x.sim)
      const best = scores[0]
      const rest = scores.slice(1)
      const uniqueBest = best.sim > 0 && rest.every(score => score.sim === 0)
      const exactImpossible = best.sim < 1
      return { selected: selected[0], best, rest, uniqueBest, exactImpossible, scores }
    }
    const isoCases = [
      { oldId: PRE[1], newId: PRE[2], questionId: 'scope', specBaseline: '0.500, rest 0.000' },
      { oldId: POST[0], newId: POST[1], questionId: 'next_direction', specBaseline: '0.267, rest 0.000' },
    ]
    for (const isoCase of isoCases) {
      const iso = labelIsolation(isoCase.oldId, isoCase.newId, isoCase.questionId)
      if (iso.error) {
        console.log(`  FAIL  NIGHT-LABEL ${SHORT[isoCase.oldId]}→${SHORT[isoCase.newId]} (${isoCase.questionId}): ${iso.error}`)
        failed++
        continue
      }
      let ok = true
      if (!iso.uniqueBest) { console.log(`  FAIL  NIGHT-LABEL ${SHORT[isoCase.oldId]}→${SHORT[isoCase.newId]} (${isoCase.questionId}): best match not unique/isolated`); ok = false }
      if (!iso.exactImpossible) { console.log(`  FAIL  NIGHT-LABEL ${SHORT[isoCase.oldId]}→${SHORT[isoCase.newId]} (${isoCase.questionId}): best score 1.000 — exact match would succeed, case not representative`); ok = false }
      if (ok) {
        console.log(`  ok    NIGHT-LABEL ${SHORT[isoCase.oldId]}→${SHORT[isoCase.newId]} (${isoCase.questionId}): "${iso.selected}" best match "${iso.best.label}"=${iso.best.sim.toFixed(3)} (spec baseline ${isoCase.specBaseline}); rest all 0.000 → unique nonzero best + exact-match impossible = fuzzy mapping justified`)
      } else {
        failed++
      }
    }
    console.log(`  info  recipe: ${recipe}`)
  }
}

console.log(failed === 0
  ? '\nCALIBRATION GREEN — the incident classes separate with margin at 0.35.'
  : `\nCALIBRATION RED — ${failed} assertion(s) failed against the on-disk recipe.`)
process.exit(failed === 0 ? 0 : 1)
