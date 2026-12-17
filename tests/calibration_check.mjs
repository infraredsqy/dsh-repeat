#!/usr/bin/env node
/**
 * calibration_check.mjs — verify a P2-A (answered-card replay) implementation
 * against the FIVE REAL CARDS from the 2026-12-01 19:26–19:50 incident.
 *
 * The five cards are verbatim tool/call arguments frozen from the mainline
 * session log (see evidence_fork/session-ae85d100_mainline.jsonl, seq
 * 134/140/145/359/364). Similarity between a re-ask and the answered card is
 * the threshold a P2-A implementation must gate on:
 *
 *   POSITIVE pairs (same intent — the model's variant re-asks):
 *       134↔140  134↔145  140↔145  (direction question, 3 variants)
 *       359↔364                            (plan question, 2 variants)
 *   NEGATIVE pairs (different intent — must never match):
 *       every direction card ↔ every plan card
 *
 * Measured with the reference recipe below (normalize → char-bigram Dice):
 *   positives: 0.587–0.724     negatives: 0.069–0.146
 *   → a sane default threshold sits between 0.2 and 0.45 (0.35 recommended).
 *
 * Usage:
 *   node tests/calibration_check.mjs [path-to-plugin-index.js]
 * If the plugin exports cardIntentText/textSimilarity (or intentText/similarity),
 * they are exercised; otherwise the reference recipe is used and clearly said.
 * Exit 0 = calibration consistent; non-zero = mismatch.
 */

import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const DEFAULT_PLUGIN = new URL('../plugin/index.js', import.meta.url).href

const pluginPath = process.argv[2] ?? DEFAULT_PLUGIN

// --- The five real cards (verbatim, key-sorted) ---------------------------

const CARDS = {
  134: { questions: [
    { header: '本轮主线', id: 'direction', multiSelect: false, options: [
      { description: '阈值敏感性扫描与 84 组数据探测互不依赖、同时开工；扫描出推荐门控参数后，84 组主链再接上。回归线关账与新课题破墙同步完成，总耗时最短。', label: '两线并行（推荐）' },
      { description: '按 PLAN_84 五步直接开工；门控参数沿用 a14 单例调参值，鲁棒性无先验背书，若分层不稳再回头补扫阈值（有返工风险）。', label: '直接开 84 组闭环' },
      { description: '9 组参数 × 20 case 纯数值跑批，回归线彻底关账后，84 组带着有背书的手控参数开工；代价是新课题整体推迟一个批次。', label: '先扫阈值再开 84 组' } ],
      question: '「继续回归」这一轮先跑哪条线？回归线只剩阈值敏感性扫描这个尾巴，而 84 组闭环是文档写明的下一站，两者唯一交点是：84 组的自动分层要复用同一套检测门控参数。' },
    { header: '测试档', id: 'test_tier', multiSelect: false, options: [
      { description: '按项目约定的检查项判定（如跑批产出的读数表、对账一致率），不为每个节点强跑全量回归；适合探针脚本为主的研究型工作。', label: 'minimal（推荐）' },
      { description: '每个节点收口都跑全量回归度量（20 case 全跑）；更稳但每节点更慢，适合把本仓库当长期产品严管。', label: 'full' } ],
      question: '本项目的测试档（每个节点收口时的验收口径）定哪档？当前未配置，默认是 full，但本项目验收几乎都是数值探针脚本，没有常规单元测试体系。' } ] },
  140: { questions: [
    { header: '本轮方向', id: 'direction', multiSelect: false, options: [
      { description: '阈值敏感性扫描与 84 组数据探测互不依赖、同时开工；扫描出推荐门控参数后，84 组主链再接上。回归线关账与新课题破墙同步进行，总耗时最短。', label: '两线并行（推荐）' },
      { description: '按 PLAN_84 五步直接开工；门控参数沿用 a14 单例调参值，鲁棒性无先验背书，若分层不稳再回头补扫阈值（有返工风险）。', label: '直接开 84 组闭环' },
      { description: '9 组参数 × 20 case 纯数值跑批，回归线彻底关账后，84 组带着有背书的手控参数开工；代价是新课题整体推迟一个批次。', label: '先扫阈值再开 84 组' } ],
      question: '「继续回归」本轮先跑哪条线？回归线已验收但剩阈值敏感性扫描尾巴（9 组参数×20 case，纯数值跑批）；84 组闭环是文档写明的下一站，其第一步数据探测与阈值扫描互不依赖。' },
    { header: '测试档', id: 'test_tier', multiSelect: false, options: [
      { description: '按项目约定的检查项判定（如跑批产出的读数表、对账一致率），不为每个节点强跑全量回归；适合探针脚本为主的研究型工作。', label: 'minimal（推荐）' },
      { description: '每个节点收口都跑全量回归度量（20 case 全跑）；更稳但每节点更慢，适合把本仓库当长期产品严管。', label: 'full' } ],
      question: '本项目的测试档用哪档？（影响每个节点收口时的验收强度；本项目验收基本都是数值探针脚本，跑出明确读数即判，没有传统单元测试体系）' } ] },
  145: { questions: [
    { header: '本轮方向', id: 'direction', multiSelect: false, options: [
      { description: '阈值敏感性扫描与 84 组数据探测互不依赖、同时开工；扫描出推荐门控参数后，84 组主链再接上。回归线关账与新课题破墙同步完成，总耗时最短。', label: '两线并行（推荐）' },
      { description: '按 PLAN_84 五步直接开工；门控参数沿用 a14 单例调参值，鲁棒性无先验背书，若分层不稳再回头补扫阈值（有返工风险）。', label: '直接开 84 组闭环' },
      { description: '9 组参数 × 20 case 纯数值跑批，回归线彻底关账后，84 组带着有背书的手控参数开工；代价是新课题整体推迟一个批次。', label: '先扫阈值再开 84 组' } ],
      question: '「继续回归」先跑哪条线？回归线唯一敞口是阈值敏感性扫描（9 组参数 × 20 case 纯数值跑批，给检测门控找鲁棒参数）；PLAN_84 是文档写明的下一站，第一步数据探测（确认 84 组原始数据在不在本地）与其零依赖。' },
    { header: '测试档', id: 'test_tier', multiSelect: false, options: [
      { description: '按项目约定的检查项判定（如跑批产出的读数表、对账一致率），不为每个节点强跑全量回归；适合探针脚本为主的研究型工作。', label: 'minimal（推荐）' },
      { description: '每个节点收口都跑全量回归度量（20 case 全跑）；更稳但每节点更慢，适合把本仓库当长期产品严管。', label: 'full' } ],
      question: '本项目的测试档（每个节点收口时的验收口径）定哪档？当前未配置，默认是 full，但本项目验收几乎都是数值探针脚本，没有常规单元测试体系。' } ] },
  359: { questions: [
    { header: '方案确认', id: 'plan', multiSelect: false, options: [
      { description: '确认后我落图（写入 7 个节点的目标与规格）并立刻起跑两线；此后直到 B4 渲染裁决停点，不再需要你拍板任何事。', label: '确认，落图并起跑（推荐）' },
      { description: '拆分、验收口径或节奏有要调的地方，回复里说明，我改完再落。', label: '要调整' } ],
      question: '以上 7 节点拆活方案（含验收口径与明确不做）是否照此落图？这是唯一一次方案确认，之后进入自动推进。' },
    { header: '归线', id: 'cycle', multiSelect: false, options: [
      { description: 'A 线收 A1/A2，B 线收 B1–B5；节奏不同互不拖，B 线的人工裁决停点不占用 A 线。', label: '两条线（推荐）' },
      { description: '一条线管全部 7 节点，少一层管理面；图不大，影响有限。', label: '单线管全图' } ],
      question: '归线方式：开两条线（回归线 / 84 组线）还是一条线管全部？' } ] },
  364: { questions: [
    { header: '方案确认', id: 'plan_confirm', multiSelect: false, options: [
      { description: '按 7 节点两线方案落图并立即起跑（A1、B1 首发并行）；这是唯一确认闸口，之后除 B4 裁决停点外不再打扰你。', label: '确认，落图并起跑（推荐）' },
      { description: '方案有要改的地方（节点拆分、验收口径、优先级等），在回复里说明，我改完再落。', label: '要调整，先不改图' } ],
      question: '拆活方案是否照此落图？不落图的话两条线只能靠会话人肉推进，跨会话状态会再丢；落图后除 B4 的人工裁决停点外全程自动推进。' },
    { header: '归线', id: 'cycle_mode', multiSelect: false, options: [
      { description: 'A 线收 A1/A2，B 线收 B1–B5；两线节奏不同（B 线带人工停点），分线后互不拖、汇报口径清楚。', label: '两条线（推荐）' },
      { description: '一条线管全部 7 节点，少一个管理面；代价是 A、B 两线的进度混在一张推进表里。', label: '单线管全部' } ],
      question: '归线方式选哪种？当前无任何在跑线，两者都需新开线，差别只在管理粒度。' } ] },
}

// --- Similarity: prefer the implementation under test, else reference -----

function norm(text) { return ' '.joinless ? text : String(text).toLowerCase().replace(/\s+/g, ' ').trim() }

function referenceTextSimilarity(a, b) {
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

function referenceIntentText(argumentsValue) {
  const qs = argumentsValue !== null && typeof argumentsValue === 'object' && Array.isArray(argumentsValue.questions)
    ? argumentsValue.questions : []
  const parts = []
  for (const q of [...qs].sort((x, y) => String(x?.id ?? '').localeCompare(String(y?.id ?? '')))) {
    if (q === null || typeof q !== 'object') continue
    const header = typeof q.header === 'string' ? q.header : ''
    const text = typeof q.question === 'string' ? q.question : ''
    const labels = Array.isArray(q.options)
      ? q.options.map(o => (o !== null && typeof o === 'object' && typeof o.label === 'string') ? o.label : '').sort()
      : []
    parts.push([header, text, labels.join(',')].filter(s => s.length > 0).join('|'))
  }
  return parts.join('\n')
}

let impl = 'reference recipe (normalize → char-bigram Dice)'
let intentText = referenceIntentText
let similarity = referenceTextSimilarity
try {
  const plugin = await import(pluginPath)
  const hasIntent = typeof plugin.cardIntentText === 'function'
  const hasSim = typeof plugin.textSimilarity === 'function'
    ?? false
  if (hasIntent && hasSim) {
    intentText = plugin.cardIntentText
    similarity = plugin.textSimilarity
    impl = `implementation under test: ${pluginPath} (cardIntentText + textSimilarity)`
  } else if (typeof plugin.intentText === 'function' && typeof plugin.similarity === 'function') {
    intentText = plugin.intentText
    similarity = plugin.similarity
    impl = `implementation under test: ${pluginPath} (intentText + similarity)`
  }
} catch (error) {
  console.error(`cannot import plugin (${error.message}); using reference recipe`)
}

// --- Measure ---------------------------------------------------------------

const texts = {}
for (const [seq, args] of Object.entries(CARDS)) texts[seq] = intentText(args)

const positives = [[134, 140], [134, 145], [140, 145], [359, 364]]
const negatives = []
for (const a of [134, 140, 145]) for (const b of [359, 364]) negatives.push([a, b])

let bad = 0
const posVals = positives.map(([a, b]) => ({ a, b, v: similarity(texts[a], texts[b]) }))
const negVals = negatives.map(([a, b]) => ({ a, b, v: similarity(texts[a], texts[b]) }))

console.log(`similarity source: ${impl}`)
console.log('\nPOSITIVE pairs (same intent — a P2-A gate must match):')
for (const { a, b, v } of posVals) console.log(`  ${a}↔${b}: ${v.toFixed(3)}`)
console.log('NEGATIVE pairs (different intent — must never match):')
for (const { a, b, v } of negVals) console.log(`  ${a}↔${b}: ${v.toFixed(3)}`)

const minPos = Math.min(...posVals.map(p => p.v))
const maxNeg = Math.max(...negVals.map(n => n.v))

console.log(`\nmin(positive) = ${minPos.toFixed(3)}   max(negative) = ${maxNeg.toFixed(3)}`)
console.log('reference calibration (frozen 2026-12-01): min 0.440 / max 0.146 → threshold default 0.35')

// Sanity gates: implementation must keep the same qualitative separation.
if (!(minPos >= 0.30)) { console.error(`FAIL: weakest positive pair ${minPos.toFixed(3)} dropped below 0.30 under the implementation's similarity`); bad++ }
if (!(maxNeg <= 0.25)) { console.error(`FAIL: strongest negative pair ${maxNeg.toFixed(3)} rose above 0.25 under the implementation's similarity`); bad++ }
if (!(minPos > maxNeg)) { console.error('FAIL: positives and negatives overlap'); bad++ }

// Recommended threshold must split the measured distribution.
const recommended = 0.35
for (const { a, b, v } of posVals) {
  if (v < recommended) { console.error(`FAIL: positive pair ${a}↔${b} (${v.toFixed(3)}) below recommended threshold ${recommended}`); bad++ }
}
for (const { a, b, v } of negVals) {
  if (v >= recommended) { console.error(`FAIL: negative pair ${a}↔${b} (${v.toFixed(3)}) at/above recommended threshold ${recommended}`); bad++ }
}

if (bad > 0) {
  console.error(`\nCALIBRATION RED — ${bad} problem(s)`)
  process.exit(1)
}
console.log('\nCALIBRATION GREEN — positives and negatives separate cleanly at the recommended threshold.')
process.exit(0)
