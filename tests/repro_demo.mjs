#!/usr/bin/env node
/**
 * 复现演示：PHENOMENON.md 核心场景的 A/B 对比。
 *
 * 场景：模型对同一文件连发两次完全相同的 write（上游抖动导致模型对第一次
 * 调用"失忆"后重发——PHENOMENON.md §2/§3 的行为模式）。
 *
 *   A（无守卫）：工具本体执行 2 次 → 双重写入。这就是报告描述的事故本身：
 *               若命令是 rm/mv 类破坏性操作，即为直接事故。
 *   B（有守卫）：工具本体执行 1 次；第二次由 tool-ledger-guard 从台账回放，
 *               带横幅（first_executed_at / original_call_id）+ 文件指纹。
 *
 * 运行：node tests/repro_demo.mjs   （无网络依赖，纯本地，<1 秒）
 * 该脚本只做"复现演示"；升级后的在位验证请跑 tests/regression.mjs（58 断言）。
 */

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const guard = await import(new URL('../plugin/index.js', import.meta.url).href)

// ---- 迷你管线（与 regression.mjs 同一套忠实折叠；此处压缩为演示用） ----

function ctxFor(cwd, listeners = new Map(), logs = []) {
  return {
    listeners,
    logs,
    on(event, callback) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(callback)
    },
    logger: { info: m => logs.push(m), warn: m => logs.push(m) },
    workingDirectory: { get: () => cwd },
  }
}

async function waterfall(ctx, event, args, defaultHandler) {
  const ls = ctx.listeners.get(event) ?? []
  const call = async i => (i >= ls.length ? defaultHandler() : ls[i](...args, async () => call(i + 1)))
  return call(0)
}

/** 一个有真实副作用的 write 工具：每次本体执行都追加一行 side-effect log。 */
function makeWriteTool(tmp, sideEffects) {
  return {
    name: 'write',
    output: { render: args => [{ type: 'text', text: `File created successfully at: ${args.file_path}` }] },
    async execute(args) {
      sideEffects.push(`write(${args.file_path}, ${JSON.stringify(args.content)})`)
      writeFileSync(join(tmp, args.file_path), args.content)
      return { ok: true }
    },
  }
}

async function runCall(ctx, tool, callId, args, agent) {
  const exec = { callId, rootCallId: callId, name: tool.name, arguments: structuredClone(args), agent, signal: new AbortController().signal }
  await waterfall(ctx, 'tools/pre-execute', [exec], async () => ({ kind: 'allow' }))
  const raw = await waterfall(ctx, 'tools/execute', [exec], async () => ({ isError: false, value: await tool.execute(exec.arguments, exec) }))
  const normalized = { isError: false, value: raw.value, content: tool.output.render(exec.arguments, raw.value) }
  const decision = await waterfall(ctx, 'tools/post-execute', [exec, normalized], async () => ({ kind: 'accept' }))
  for (const cb of ctx.listeners.get('tools/result') ?? []) cb(exec, decision)
  return {
    isError: normalized.isError,
    content: decision.content !== undefined ? decision.content : normalized.content,
    contexts: decision.additionalContexts ?? [],
  }
}

// ---- A/B 演示 ----

const args = { file_path: 'report.txt', content: 'final version' }
const agent = { id: 'demo-agent', session: { id: 'demo-session' } }
const tmpA = mkdtempSync(join(tmpdir(), 'repro-A-'))
const tmpB = mkdtempSync(join(tmpdir(), 'repro-B-'))

// A：无守卫（等价于 report 描述的修复前行为）
const sideEffectsA = []
{
  const ctx = ctxFor(tmpA)
  const tool = makeWriteTool(tmpA, sideEffectsA)
  const c1 = { callId: 'call_A1', name: 'write', arguments: args, agent }
  const c2 = { callId: 'call_A2', name: 'write', arguments: args, agent }
  await runCall(ctx, tool, c1.callId, c1.arguments, agent)
  const r2 = await runCall(ctx, tool, c2.callId, c2.arguments, agent)
  console.log('A（无守卫，修复前行为）')
  console.log(`  工具本体执行次数: ${sideEffectsA.length}  ${sideEffectsA.length === 2 ? '← 双重执行（病灶）' : ''}`)
  console.log(`  第二次结果: ${r2.content[0].text}  （无任何"这是重复"的标识）`)
}

// B：有守卫（tool-ledger-guard）
const sideEffectsB = []
let r2
{
  const ctx = ctxFor(tmpB)
  guard.apply(ctx, {})
  const tool = makeWriteTool(tmpB, sideEffectsB)
  await runCall(ctx, tool, 'call_B1', args, agent)
  r2 = await runCall(ctx, tool, 'call_B2', args, agent)
  console.log('\nB（tool-ledger-guard，修复后行为）')
  console.log(`  工具本体执行次数: ${sideEffectsB.length}  ${sideEffectsB.length === 1 ? '← 第二次被台账回放，未重执行' : '← 异常'}`)
}

const banner = r2.content[0]?.text ?? ''
const fingerprint = r2.content.find(b => b.type === 'text' && b.text.startsWith('[fingerprint]'))?.text ?? '(无)'
console.log(`  第二次结果首块: ${banner.slice(0, 72)}…`)
console.log(`  横幅要素: first_executed_at=${banner.includes('first_executed_at:')} original_call_id=${banner.includes('original_call_id: call_B1')}`)
console.log(`  文件指纹: ${fingerprint}`)
console.log(`  两次写入后磁盘内容一致: ${readFileSync(join(tmpA, 'report.txt'), 'utf8') === readFileSync(join(tmpB, 'report.txt'), 'utf8')}（本例写入幂等；破坏性命令的差异见 runbook §3.5）`)

rmSync(tmpA, { recursive: true, force: true })
rmSync(tmpB, { recursive: true, force: true })

console.log('\n结论：A=病灶复现（同签名重复 → 本体执行 2 次）；B=修复生效（1 次执行 + 可见回放横幅 + 指纹）。')
console.log('注：本演示复现的是"重复调用"这一行为模式；上游 socket 抖动本身不可本地重放（见 FIX_RUNBOOK §2.1）。')
