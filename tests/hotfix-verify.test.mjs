// HOTFIX-VERIFY v2 — 语义统一后的对抗性复核（复用 pairing-safety 的已验证校验器语义）
import { annexReceiptToMessages } from '../plugin/index.js'

const WIRE_IMMEDIATE = 'DeepSeek Messages tool calls need immediate results'

// ===== 已验证的生产校验器语义（pairing-safety.test.mjs 的 v2 版）=====
// 生产语义：tool 消息在 wire 上映射为 user（1749）。每条 assistant 的 pending
// 只由其后【连续的 user 消息窗口】里的 tool_result 消费；窗口结束（遇到非 user
// 消息或历史结束）时 pending 非空 → throw。尾部悬空也 throw。
function originalValidate(messages) {
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    if (m.role !== 'assistant') continue
    const calls = (Array.isArray(m.content) ? m.content : []).filter(b => b.type === 'tool_use')
    const pending = new Set(calls.map(b => b.id))
    let j = i + 1
    while (j < messages.length && messages[j].role === 'user') {
      const blocks = Array.isArray(messages[j].content) ? messages[j].content : []
      for (const block of blocks) {
        if (block.type === 'tool_result' && !pending.delete(block.tool_use_id)) {
          return { ok: false, reason: `${WIRE_IMMEDIATE} (orphan ${block.tool_use_id})` }
        }
      }
      j += 1
    }
    if (pending.size > 0) return { ok: false, reason: `${WIRE_IMMEDIATE} (unconsumed: ${[...pending].join(',')})` }
    i = j - 1
  }
  return { ok: true }
}

// ===== 补丁后装配（E1-E4 + 保留 1762/1765）=====
function patchedAssemble(messages) {
  const out = []
  let pending = new Set()
  let _dshHotfixCalls = []
  const placeholder = (id) => {
    const c = _dshHotfixCalls.find(b => b.id === id)
    return { type: 'tool_result', tool_use_id: id, content: '[dsh-pairing-hotfix] tool result for ' + (c ? c.name : 'tool') + ' (call ' + id + ') was lost in delivery. If you need its output, re-issue the call; otherwise continue.' }
  }
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    if (m.role === 'assistant') {
      const calls = (Array.isArray(m.content) ? m.content : []).filter(b => b.type === 'tool_use')
      const ids = calls.map(b => b.id)
      if (new Set(ids).size !== ids.length) throw new Error('duplicate-id')       // 1762
      _dshHotfixCalls = calls                                                     // E2
      pending = new Set(ids)
      // assistant wire 消息本体
      // 生产语义：assistant wire 消息保留 tool_use 块原样（lib/index.js 1741-1755，
      // 校验器 1759-1761 靠 wire 里的 tool_use 重建 pending）——修复复刻器建模错误
      out.push({ role: 'assistant', content: m.content })
      let j = i + 1
      const winResults = [], winText = []
      while (j < messages.length && messages[j].role === 'tool') {                // 1764-1765
        const blocks = Array.isArray(messages[j].content) ? messages[j].content : []
        for (const b of blocks) {
          if (b.type === 'tool_result') {
            if (!pending.delete(b.tool_use_id)) throw new Error('orphan-result ' + b.tool_use_id)  // 1765
            winResults.push(b)
          } else if (b.type === 'text') {
            winText.push(b)  // 守卫附注的 text block
          }
        }
        j += 1
      }
      // 生产 wire 语义：tool → user（1749）、同角色合并（1750-1751）→ 窗口内结果块+附注进同一条 user 消息
      if (winResults.length > 0 || winText.length > 0) {
        out.push({ role: 'user', content: [...winResults, ...winText] })
      }
      i = j - 1
    } else if (m.role === 'tool') {                                               // 真·孤儿 1765
      const blocks = Array.isArray(m.content) ? m.content : []
      for (const b of blocks) {
        if (b.type === 'tool_result') throw new Error('orphan-result ' + b.tool_use_id)
        if (b.type === 'text') out.push({ role: 'user', content: [{ type: 'text', text: b.text }] })
      }
    } else {
      // user/system/developer 原样过 wire
      // 生产语义：E3 在 user 分支（lib/index.js 1770-1772 补丁后）——遍历到 user 消息时
      // 才检查 pending 并就地注入占位（system 不触发）。此处对齐该语义。
      if (m.role === 'user' && pending.size > 0) {                                // 1766 → E3
        const ph = [...pending].map(id => placeholder(id))
        out.push({ role: 'user', content: [...ph, ...m.content] })                // results-first
        pending = new Set()
      } else {
        out.push({ role: m.role === 'system' ? 'system' : 'user', content: m.content })
      }
    }
  }
  if (pending.size > 0) {                                                         // 1769 → E4
    out.push({ role: 'user', content: [...pending].map(id => placeholder(id)) })
    pending = new Set()
  }
  return out
}

// ===== 校验补丁后的 wire 用原版校验器（占位应全消费 → ok）=====
let pass = 0, fail = 0
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name}`) }
  else { fail += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`) }
}
const user = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] })
const assistant = (blocks) => ({ role: 'assistant', content: blocks })
const toolUse = (id, name = 'read') => ({ type: 'tool_use', id, name, input: {} })
const toolMsg = (pairs) => ({ role: 'tool', toolCallId: pairs[0][0], content: pairs.map(([id, t]) => ({ type: 'tool_result', tool_use_id: id, content: t ?? 'ok' })) })
const systemMsg = { role: 'system', content: [{ type: 'text', text: 'system prompt' }] }

// A. 严格无操作
{
  const h = [user('go'), assistant([toolUse('c1')]), toolMsg([['c1', 'A']]), user('next'), assistant([toolUse('c2')]), toolMsg([['c2', 'B']])]
  // 生产语义注记：原版校验器只见 wire（user 承载结果），不校验内部历史。
  // A1 改测"装配恒等"：结果齐全时，结果内容原样进 wire、零占位符。
  const wA1 = patchedAssemble(h)
  check('A1 结果齐全: 装配恒等（结果原样进 wire）', wA1.some(m => JSON.stringify(m).includes('"A"')) && wA1.some(m => JSON.stringify(m).includes('"B"')))
  const w = patchedAssemble(h)
  check('A2 补丁后零占位符', !JSON.stringify(w).includes('dsh-pairing-hotfix'))
  check('A3 补丁后 wire 用原版校验仍通过', originalValidate(w).ok === true)
}
{
  const h = [user('go'), assistant([toolUse('c1'), toolUse('c2')]), toolMsg([['c1', 'X'], ['c2', 'Y']])]
  const wA4 = patchedAssemble(h)
  check('A4 batch: 装配恒等（两个结果原样进 wire）', wA4.some(m => JSON.stringify(m).includes('"X"')) && wA4.some(m => JSON.stringify(m).includes('"Y"')))
  const w = patchedAssemble(h)
  check('A5 batch: 无占位符 + wire 通过', !JSON.stringify(w).includes('dsh-pairing-hotfix') && originalValidate(w).ok === true)
}

// B. 缺失
{
  const h = [user('go'), assistant([toolUse('lost1', 'read')]), user('continue')]
  check('B1 缺失: 原版 throw', originalValidate(h).ok === false)
  const w = patchedAssemble(h)
  check('B2 补丁后无 throw、占位合成', !w.some(m => JSON.stringify(m).includes('lost in delivery')) === false)
  check('B3 占位含工具名与 id', JSON.stringify(w).includes('read') && JSON.stringify(w).includes('lost1'))
  check('B4 补丁后 wire 校验通过（占位全消费）', originalValidate(w).ok === true)
}
{
  const h = [user('a'), assistant([toolUse('lost2')]), user('b'), assistant([toolUse('ok3')]), toolMsg([['ok3', 'fine']])]
  check('B5 中部缺失: 原版 throw', originalValidate(h).ok === false)
  const w = patchedAssemble(h)
  check('B6 中部缺失: 占位 + 后续真实结果共存', JSON.stringify(w).includes('lost2') && JSON.stringify(w).includes('fine'))
  check('B7 补丁后 wire 校验通过', originalValidate(w).ok === true)
}

// C. 尾部悬空（本轮楔死形状）
{
  const h = [user('go'), assistant([toolUse('tail1', 'pwsh')])]
  check('C1 尾部悬空: 原版 throw', originalValidate(h).ok === false)
  const w = patchedAssemble(h)
  const last = w[w.length - 1]
  check('C2 E4 合成 user 消息承载占位', last.role === 'user' && JSON.stringify(last.content).includes('tail1') && JSON.stringify(last.content).includes('dsh-pairing-hotfix'))
  check('C3 补丁后 wire 校验通过', originalValidate(w).ok === true)
}

// D. 连续多轮缺失
{
  const h = [user('go'), assistant([toolUse('m1')]), user('x'), assistant([toolUse('m2')]), user('y'), assistant([toolUse('m3')])]
  check('D1 原版 throw', originalValidate(h).ok === false)
  const w = patchedAssemble(h)
  const n = (JSON.stringify(w).match(/dsh-pairing-hotfix/g) ?? []).length
  check('D2 三个占位独立合成', n === 3)
  check('D3 wire 校验通过', originalValidate(w).ok === true)
}

// E. 重复 id 迟到 → 1765 fail-loud
{
  const h = [user('go'), assistant([toolUse('dup1')]), toolMsg([['dup1', 'late-real']]), toolMsg([['dup1', 'second']])]
  let threw = false
  try { patchedAssemble(h) } catch (e) { threw = e.message.includes('orphan-result') }
  check('E1 重复 id: 保留的 1765 throw 兜住', threw)
}

// F. 混合历史
{
  const h = [systemMsg, user('a'), user('b'), assistant([toolUse('f1', 'grep')]), user('c'), assistant([toolUse('f2')]), toolMsg([['f2', 'ok']])]
  check('F1 混合历史: f1 缺失原版 throw', originalValidate(h).ok === false)
  const w = patchedAssemble(h)
  check('F2 f1 占位 + f2 真实共存', JSON.stringify(w).includes('f1') && JSON.stringify(w).includes('f2') && JSON.stringify(w).includes('ok'))
  check('F3 wire 校验通过', originalValidate(w).ok === true)
}

// G. 守卫附注组合
{
  const h = [user('go'), assistant([toolUse('g1')]), toolMsg([['g1', 'real']])]
  const annexed = h.map(m => m.role === 'tool' ? { ...m, content: [...m.content, { type: 'text', text: '[tlg-receipt:call:g1] receipt text' }] } : m)
  const wg = patchedAssemble(annexed)
  check('G1 附注后: tool_result 与附注 text 原样保留', JSON.stringify(wg).includes('"g1"') && JSON.stringify(wg).includes('tlg-receipt:call:g1'))
  check('G2 附注后: 结果齐全 → 无占位符', !JSON.stringify(patchedAssemble(annexed)).includes('dsh-pairing-hotfix'))
}

console.log(`\n${pass + fail} checks: ${pass} pass, ${fail} fail`)
process.exit(fail > 0 ? 1 : 0)
