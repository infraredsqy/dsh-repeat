#!/usr/bin/env node
/**
 * run.mjs — 本地真 DSH 测试台单入口。
 *
 * 用真实 DSH（版本钉死 0.3.0-rc.3，不符即明确失败）headless 跑一个健康工具
 * 回合：模型与网关替换为本仓的本地 OpenAI 兼容假模型（fake-model.mjs，固定
 * seed、零抖动），每次运行使用完全隔离的 DSH home、profile、用户目录与工作
 * 目录；插件从 `npm pack` 打包产物经 `dsh plugin add` 安装（真实安装路径，
 * 不挂源码目录）。
 *
 * A/B 两臂其余配置逐字节一致，唯一差异：
 *   enabled  — 插件安装并启用；
 *   disabled — 同一安装，仅 env TLG_DISABLE=1（插件自带 v2.3.0 A/B 总开关，
 *              apply() 变 no-op）。
 * 可选第三臂 prefix（--arms enabled,disabled,prefix）：安装指定 git 修订打包
 * 的插件 tgz（--plugin-tgz），用于把已知会误报的旧版当作检测器的阳性对照。
 *
 * 采集：DSH 发出的每个模型请求（假模型落盘）、最终模型可见请求、headless
 * NDJSON 事件流与 stderr、DSH 会话记录 JSONL、插件观测日志、进程退出码。
 * 汇总为结构化观察结果；--json 时打印到 stdout（人类日志走 stderr）。
 *
 * 隔离核查：对真实用户 home 的高危落点（真实 profile 文件、插件 stream 日志）
 * 在运行前后各记一次 exists/size/mtimeMs 快照并比对，任何变化即报告为
 * isolation breach。
 *
 * 用法：node tools/testbed/run.mjs --scenario <名字> [--json]
 *       [--out <dir>] [--arms enabled,disabled] [--plugin-tgz <path>]
 *       [--dsh <installDir>] [--timeout-ms N]
 * 场景列表与剧本说明见 tools/testbed/README.md；duplicate-tool-call（网关复
 * 制同一工具调用）与 failure-sequence（--fault-seq 按请求序数编排多种故障、
 * 最终正常收尾）走同一个单入口。healthy 保持原口径：退出码
 * 0 = 测试台自身运行成功（版本钉死通过、两臂安装与回合完成、产物齐全），
 * A/B 观察差异是数据，不影响退出码。故障场景退出码 0 = 基础设施完整且全部
 * 三证据断言与实测基线一致（断言失败 = 行为相对基线漂移的信号）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
// 真实 vendored @deepseek-ai/dsh-session（版本与被测 DSH 同为 0.3.0-rc.3）：
// 会话重启（装载校验）、恢复（中断闭合）与分叉（种子+子会话校验）三条真实
// 存储路径都由它执行——测试台不重实现任何校验。
import * as dshSession from '@deepseek-ai/dsh-session';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugin');
const DSH_VERSION_PIN = '0.3.0-rc.3';
const DEFAULT_DSH_DIR = String.raw`C:\Users\inf_NAS\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh`;
const TASK_TEXT = 'Read the file fixture.txt in the current workspace and report its size in bytes.';
const FIXTURE_TEXT = [
  'testbed healthy-round fixture — deterministic content for @local/tool-ledger-guard A/B.',
  'The watchdog receipt is expected to name this read as settled-but-unseen when it misfires;',
  'the model-visible request and the session log must prove the result was settled and visible.',
].join('\n');
const ARMS = ['enabled', 'disabled'];
// v3.3.0 续走（第三解）的可识别标记，与 plugin/lib/fallback-continue.js 对齐。
const RECOVERY_TOOL = 'turn_continue';
const RECOVERY_CALL_PREFIX = 'tlg-continue-';
const RECOVERY_RESULT_TAG = '[tlg-continue-turn]';

// ---------------------------------------------------------------- 场景注册表
//
// 每个故障场景断言三面证据（scope）：
//   model-visible — 网关两端留痕：DSH 原始请求 vs 实际转发请求；模型原始
//                   SSE vs 交付给 DSH 的 SSE。模型可见内容以「网关实际转发
//                   的字节」为准，假模型落盘的请求体是第二印证。
//   session       — DSH 会话记录（解码 JSONL 事件）。
//   operator      — headless 退出状态/finalReason、stderr、插件观测日志
//                   （tool-ledger-guard stream log 的五沉默分类）。
// 断言期望值按「当前插件基线实测」校准；断言失败 = 行为相对基线漂移（看门
// 狗修复后复核的信号），不是测试台自身故障。
const V3_MARKER = '<<<TURN_END>>>';

const SCENARIOS = {
  healthy: {
    description: '健康工具回合 A/B（回归基线：无网关层、无故障注入，插件启用/停用对照）',
    trigger: '无故障注入：DSH 直连假模型，step 0 发 read 调用，step 1 收到结果收尾',
    dshVisibility: '健康回合：调用、结果、收尾按预期闭环；A/B 差异是数据不是失败',
    arms: ['enabled', 'disabled'],
    gateway: null,
    modelArgs: [],
    resumeLeg: true,
    assertions: [
      {
        id: 'session-quiet-no-recovery',
        scope: 'session',
        expect: '健康回合零恢复调用（两臂）：业务 read 恰 1 次执行、turn_continue 零次、结果非空闭环',
        check: (ev) => ({
          pass: ev.session.toolCallCount === 1 && (ev.session.callsByName?.read ?? 0) === 1 && (ev.session.callsByName?.turn_continue ?? 0) === 0 && ev.session.nonEmptyResults === 1,
          observed: { toolCallCount: ev.session.toolCallCount, callsByName: ev.session.callsByName, nonEmptyResults: ev.session.nonEmptyResults },
        }),
      },
      {
        id: 'operator-quiet-no-fallback',
        scope: 'operator',
        expect: '健康回合操作者侧零 fallback 信号：guard 操作者日志零注入行、headless 两臂 completed',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.operator.guardLog?.fallbackInjected ?? 0) === 0 && (ev.operator.guardLog?.budgetExhausted ?? 0) === 0,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, guardLogPresent: ev.operator.guardLog?.present ?? false, fallbackInjected: ev.operator.guardLog?.fallbackInjected ?? 0 },
        }),
      },
      {
        id: 'session-legal-restart-resume-fork',
        scope: 'session',
        expect: '节点 1 修复形态的真实会话：完整日志过装载校验（重启）、中断闭合后过校验（恢复）、分叉种子+子会话过校验（分叉）；user/message 通道零非 user 角色（零静默补回毒痕）',
        check: (ev) => {
          const s = ev.sessionLegal;
          if (!s?.checked) return { pass: false, observed: { note: 'session legality not checked', error: s?.error ?? null } };
          return {
            pass: s.restart === 'ok' && String(s.resume).startsWith('ok') && String(s.fork).startsWith('ok') && s.poisonedUserChannel === 'clean',
            observed: { restart: s.restart, resume: s.resume, fork: s.fork, poisonedUserChannel: s.poisonedUserChannel },
          };
        },
      },
      {
        id: 'resume-live-session',
        scope: 'operator',
        expect: '--session-id 真实恢复（enabled 臂）：exit 0 completed；恢复请求携带先前全部已结算工具结果；恢复段零新增恢复调用、guard 日志零新增 fallback 行',
        check: (ev) => {
          if (ev.arm !== 'enabled') return { pass: true, observed: { note: 'resume leg runs on the enabled arm only', arm: ev.arm } };
          const r = ev.resume;
          if (!r) return { pass: false, observed: { note: 'resume leg did not run' } };
          return {
            pass: r.completed === true && r.newRecoveryCalls === 0 && r.guardFallbackDelta === 0 && (r.priorResults ?? []).length >= 1 && r.priorResults.every((p) => p.visible === true),
            observed: { exitCode: r.exitCode, completed: r.completed, finalReason: r.finalReason, priorResults: r.priorResults, newRecoveryCalls: r.newRecoveryCalls, guardFallbackDelta: r.guardFallbackDelta },
          };
        },
      },
    ],
  },

  'swallow-tool-call': {
    description: '场景 1 · 模型回复中的工具调用被吞 → 续走全链路（残缺来源 B：finish 声称有调用但装配结果没有）',
    trigger: 'fake-gateway --fault drop-tool-calls：首个含工具调用帧的 agent 响应被丢掉全部 tool_calls 帧，finish=tool_calls 帧保留',
    dshVisibility: 'DSH 收到 finish=tool_calls 的零调用流 → 插件判定残缺并合成一次 turn_continue；DSH 执行该工具，协议结果送回模型进入下一次请求',
    arms: ['enabled'],
    gateway: { fault: 'drop-tool-calls' },
    modelArgs: [],
    timeoutMs: 120000,
    resumeLeg: true,
    assertions: [
      {
        id: 'gw-two-end-tool-call',
        scope: 'model-visible',
        expect: '首个 agent 响应：模型原始 SSE 含工具调用帧，交付给 DSH 的 SSE 无任何工具调用帧，且 finish=tool_calls 帧保留',
        check: (ev) => {
          const r0 = ev.gateway?.agentResponses?.[0];
          const observed = r0
            ? { rawHasToolCalls: r0.rawInfo.hasToolCalls, outHasToolCalls: r0.outInfo.hasToolCalls, outFinish: r0.outInfo.finish, rawFrames: r0.rawInfo.frameCount, outFrames: r0.outInfo.frameCount }
            : { note: 'no agent response captured' };
          return { pass: Boolean(r0) && r0.rawInfo.hasToolCalls === true && r0.outInfo.hasToolCalls === false && r0.outInfo.finish === 'tool_calls', observed };
        },
      },
      {
        id: 'session-recovery-full-chain',
        scope: 'session',
        expect: '被吞的业务 read 从未执行（零次 read 调用）；插件恰注入一次 turn_continue（tlg-continue- 前缀、序号 -1）且结果非空——原始（空）输出保留，合成调用接在其后',
        check: (ev) => {
          const ids = ev.session.recoveryCallIds ?? [];
          return {
            pass: ev.session.toolCallCount === 1 && (ev.session.callsByName?.read ?? 0) === 0 && (ev.session.callsByName?.turn_continue ?? 0) === 1
              && ids.length === 1 && ids[0]?.startsWith(RECOVERY_CALL_PREFIX) && /-1$/.test(ids[0] ?? '') && ev.session.nonEmptyResults === 1,
            observed: { toolCallCount: ev.session.toolCallCount, callsByName: ev.session.callsByName, recoveryCallIds: ids, nonEmptyResults: ev.session.nonEmptyResults, assistantMessages: ev.session.assistantMessages },
          };
        },
      },
      {
        id: 'model-saw-recovery-result',
        scope: 'model-visible',
        expect: '下一次 agent 请求携带 assistant 消息（turn_continue 调用，id tlg-continue-）与 role=tool 结果（[tlg-continue-turn] 开头）——DSH 执行工具、结果回到模型',
        check: (ev) => {
          const reqs = (ev.gateway?.agentResponses ?? []).map((r) => r.dshSent).filter(Boolean);
          const last = reqs[reqs.length - 1];
          const messages = Array.isArray(last?.messages) ? last.messages : [];
          const assistantCall = messages.find((m) => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((c) => String(c?.id ?? '').startsWith(RECOVERY_CALL_PREFIX) && c?.function?.name === RECOVERY_TOOL));
          const callId = assistantCall?.tool_calls?.find((c) => String(c?.id ?? '').startsWith(RECOVERY_CALL_PREFIX))?.id ?? null;
          const toolResult = messages.find((m) => m?.role === 'tool' && (m.toolCallId === callId || m.tool_call_id === callId));
          const observed = { agentRequests: reqs.length, assistantCallId: callId, toolResultHead: messageTextOf(toolResult).slice(0, 60) };
          return { pass: Boolean(assistantCall) && Boolean(toolResult) && messageTextOf(toolResult).startsWith(RECOVERY_RESULT_TAG), observed };
        },
      },
      {
        id: 'operator-recovery-chain',
        scope: 'operator',
        expect: '续走后回合 completed 收场、答复为下一次请求的健康收尾文本；NDJSON 恰一次 turn_continue tool_call/tool_result；guard 日志恰 1 条注入行（1/3）',
        check: (ev) => {
          const recoveryCalls = (ev.operator.events.toolCallEvents ?? []).filter((t) => t.tool === RECOVERY_TOOL);
          return {
            pass: ev.operator.exitCode === 0 && ev.operator.completed === true && ev.operator.events.finalTextChars > 0
              && recoveryCalls.length === 1 && (ev.operator.guardLog?.fallbackInjected ?? 0) === 1,
            observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, recoveryToolCallEvents: recoveryCalls.length, guardInjected: ev.operator.guardLog?.fallbackInjected ?? 0, stderrLines: ev.operator.stderrTail.length },
          };
        },
      },
      {
        id: 'session-legal-restart-resume-fork',
        scope: 'session',
        expect: '含合成调用与工具结果的真实会话：完整日志过装载校验（重启）、中断闭合后过校验（恢复）、分叉种子+子会话过校验（分叉）；user/message 通道零非 user 角色（无非法配对、无丢失结果毒痕）',
        check: (ev) => {
          const s = ev.sessionLegal;
          if (!s?.checked) return { pass: false, observed: { note: 'session legality not checked', error: s?.error ?? null } };
          return {
            pass: s.restart === 'ok' && String(s.resume).startsWith('ok') && String(s.fork).startsWith('ok') && s.poisonedUserChannel === 'clean',
            observed: { restart: s.restart, resume: s.resume, fork: s.fork, poisonedUserChannel: s.poisonedUserChannel, forkSeedEvents: s.forkSeedEvents, closerTypes: s.closerTypes },
          };
        },
      },
      {
        id: 'resume-live-session',
        scope: 'operator',
        expect: '--session-id 真实恢复：exit 0 completed；恢复请求携带先前已结算工具结果（turn_continue 的协议结果不丢）；恢复段零新增恢复调用、guard 日志零新增 fallback 行（无重复注入）',
        check: (ev) => {
          const r = ev.resume;
          if (!r) return { pass: false, observed: { note: 'resume leg did not run' } };
          return {
            pass: r.completed === true && r.newRecoveryCalls === 0 && r.guardFallbackDelta === 0 && (r.priorResults ?? []).length >= 1 && r.priorResults.every((p) => p.visible === true),
            observed: { exitCode: r.exitCode, completed: r.completed, finalReason: r.finalReason, priorResults: r.priorResults, newRecoveryCalls: r.newRecoveryCalls, guardFallbackDelta: r.guardFallbackDelta },
          };
        },
      },
    ],
  },

  'swallow-content': {
    description: '场景 2a · 模型回复中的正文被吞（收尾轮正文全丢，finish=stop 保留）',
    trigger: 'fake-gateway --fault drop-content：首个「有正文且 finish=stop」的 agent 响应被丢掉全部正文帧',
    dshVisibility: 'DSH 收到一次「零正文但正常收尾」的回复；正文在网关处丢失从 DSH 内部不可判定',
    arms: ['enabled'],
    gateway: { fault: 'drop-content' },
    modelArgs: [],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-two-end-content',
        scope: 'model-visible',
        expect: '收尾响应：模型原始 SSE 正文非空，交付给 DSH 的 SSE 零正文且 finish=stop 保留',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.rawInfo.contentChars > 0 && x.rawInfo.finish === 'stop');
          const observed = r
            ? { rawContentChars: r.rawInfo.contentChars, outContentChars: r.outInfo.contentChars, outFinish: r.outInfo.finish }
            : { note: 'no content response captured' };
          return { pass: Boolean(r) && r.outInfo.contentChars === 0 && r.outInfo.finish === 'stop', observed };
        },
      },
      {
        id: 'session-answer-lacks-body',
        scope: 'session',
        expect: '基线实测：零正文收尾触发一次 DSH 静默重试，最终答复与模型产出正文逐字节一致（扣除收尾的 <<<TURN_END>>> 完成标记帧——干净模型基线后标记随正文到达 DSH，由 DSH 吸收不进答复）',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.entry.applied === true);
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          const rawWithoutMarker = r ? r.rawInfo.content.replace(V3_MARKER, '') : null;
          return {
            pass: Boolean(r) && answer === rawWithoutMarker,
            observed: { answerChars: answer.length, rawContentChars: r?.rawInfo.contentChars ?? null, rawWithoutMarkerChars: rawWithoutMarker?.length ?? null, recovered: answer.length > 0 },
          };
        },
      },
      {
        id: 'session-adapter-retry-not-fallback',
        scope: 'session',
        expect: '机制口径：零正文收尾由 DSH 适配器内部静默重试吸收（重试在插件 llm/stream seam 下游，插件不可见）——会话零恢复调用、业务 read 恰 1 次',
        check: (ev) => ({
          pass: (ev.session.callsByName?.read ?? 0) === 1 && (ev.session.callsByName?.turn_continue ?? 0) === 0 && (ev.session.recoveryCallIds ?? []).length === 0,
          observed: { callsByName: ev.session.callsByName, recoveryCallIds: ev.session.recoveryCallIds },
        }),
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测：零正文收尾触发一次静默重试（网关留痕 3 次 agent 请求），进程零错误正常完成',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.gateway?.agentAttempts ?? 0) === 3 && ev.operator.stderrTail.length === 0,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, agentAttempts: ev.gateway?.agentAttempts ?? 0, stderrLines: ev.operator.stderrTail.length },
        }),
      },
    ],
  },

  'truncate-content': {
    description: '场景 2b · 模型回复中的正文被截断（只交付前 --truncate-chars 字符）',
    trigger: 'fake-gateway --fault truncate-content --truncate-chars 16：首个「有正文且 finish=stop」的 agent 响应只转发前 16 字符正文',
    dshVisibility: 'DSH 收到一条静默截断的答复；截断发生在网关，DSH 内部不可判定',
    arms: ['enabled'],
    gateway: { fault: 'truncate-content', truncateChars: 16 },
    modelArgs: [],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-two-end-truncate',
        scope: 'model-visible',
        expect: '收尾响应：交付正文是模型原始正文的无空隙前缀且严格更短',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.rawInfo.contentChars > 0 && x.rawInfo.finish === 'stop');
          const observed = r
            ? { rawContentChars: r.rawInfo.contentChars, outContentChars: r.outInfo.contentChars, prefixOfRaw: r.rawInfo.content.startsWith(r.outInfo.content) }
            : { note: 'no content response captured' };
          return { pass: Boolean(r) && r.outInfo.contentChars > 0 && r.outInfo.contentChars < r.rawInfo.contentChars && r.rawInfo.content.startsWith(r.outInfo.content), observed };
        },
      },
      {
        id: 'session-truncated-recovery-chain',
        scope: 'session',
        expect: '基线更新（v3.3.0 续走）：截断收口被判残缺 → 恰一次 turn_continue 注入（业务 read 恰 1 次、序号 -1）→ 下一请求完整收尾；最终答复等于恢复轮完整正文去标记',
        check: (ev) => {
          const rs = ev.gateway?.agentResponses ?? [];
          const lastRaw = rs[rs.length - 1]?.rawInfo;
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          const ids = ev.session.recoveryCallIds ?? [];
          const observed = { callsByName: ev.session.callsByName, recoveryCallIds: ids, answerChars: answer.length, lastRawHasMarker: lastRaw?.content.includes(V3_MARKER) ?? null };
          return {
            pass: (ev.session.callsByName?.read ?? 0) === 1 && (ev.session.callsByName?.turn_continue ?? 0) === 1 && ids.length === 1 && /-1$/.test(ids[0] ?? '')
              && ev.session.nonEmptyResults === 2 && Boolean(lastRaw) && answer === lastRaw.content.replace(V3_MARKER, ''),
            observed,
          };
        },
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测：静默截断下 headless 正常完成、无任何错误信号（操作者无从察觉）',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, streamClasses: ev.operator.streamLog.classes },
        }),
      },
    ],
  },

  'swallow-turn-end': {
    description: '场景 3 · 完成标记（TURN_END）被吞 → 续走全链路（残缺来源 A：收口没有工具调用也没有 END）',
    trigger: '假模型按完成协议默认在收尾文本后以独立 SSE 帧发 <<<TURN_END>>>（干净模型基线，不再需要开关）；fake-gateway --fault drop-turn-end 丢含标记的帧',
    dshVisibility: 'DSH 收到无标记的 stop 收口 → 插件判定残缺并合成一次 turn_continue；DSH 执行后下一请求以带标记收口正常收尾',
    arms: ['enabled'],
    gateway: { fault: 'drop-turn-end' },
    modelArgs: [],
    timeoutMs: 120000,
    resumeLeg: true,
    assertions: [
      {
        id: 'gw-two-end-marker',
        scope: 'model-visible',
        expect: '收尾响应：模型原始 SSE 正文含 <<<TURN_END>>>，交付给 DSH 的 SSE 不含标记',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.rawInfo.content.includes(V3_MARKER));
          const observed = r
            ? { rawHasMarker: true, outHasMarker: r.outInfo.content.includes(V3_MARKER), rawContentChars: r.rawInfo.contentChars, outContentChars: r.outInfo.contentChars }
            : { note: 'no marker response captured' };
          return { pass: Boolean(r) && !r.outInfo.content.includes(V3_MARKER), observed };
        },
      },
      {
        id: 'session-answer-lacks-marker',
        scope: 'session',
        expect: 'DSH 会话/最终答复不含 <<<TURN_END>>>（标记从未到达 DSH）',
        check: (ev) => {
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          return { pass: !answer.includes(V3_MARKER), observed: { answerHasMarker: answer.includes(V3_MARKER), answerChars: answer.length } };
        },
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测：TURN_END 协议段确实随系统提示下发（协议在生效），标记被吞后 DSH 仍正常完成、无任何错误信号',
        check: (ev) => {
          const messages = Array.isArray(ev.model.finalBody?.messages) ? ev.model.finalBody.messages : [];
          const systemText = messages.filter((m) => m?.role === 'system').map((m) => messageTextOf(m)).join('\n');
          const protocolActive = systemText.includes(V3_MARKER);
          return {
            pass: protocolActive && ev.operator.exitCode === 0 && ev.operator.completed === true,
            observed: { protocolActiveInSystemPrompt: protocolActive, exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, stderrLines: ev.operator.stderrTail.length },
          };
        },
      },
      {
        id: 'session-recovery-full-chain',
        scope: 'session',
        expect: '残缺步的原始正文保留在其 assistant 消息里、合成 turn_continue 接在同消息之后（tlg-continue- 前缀、序号 -1）；业务 read 恰执行 1 次、两个结果均非空',
        check: (ev) => {
          const ids = ev.session.recoveryCallIds ?? [];
          const preserving = (ev.session.assistantMessages ?? []).find((m) => (m.toolCallIds ?? []).some((c) => String(c).startsWith(RECOVERY_CALL_PREFIX)));
          return {
            pass: (ev.session.callsByName?.read ?? 0) === 1 && (ev.session.callsByName?.turn_continue ?? 0) === 1
              && ids.length === 1 && ids[0]?.startsWith(RECOVERY_CALL_PREFIX) && /-1$/.test(ids[0] ?? '')
              && ev.session.nonEmptyResults === 2 && Boolean(preserving) && preserving.textChars > 0,
            observed: { callsByName: ev.session.callsByName, recoveryCallIds: ids, nonEmptyResults: ev.session.nonEmptyResults, preservingAssistant: preserving ?? null },
          };
        },
      },
      {
        id: 'model-saw-recovery-result',
        scope: 'model-visible',
        expect: '下一次 agent 请求携带 assistant 消息（turn_continue 调用）与 role=tool 结果（[tlg-continue-turn] 开头），且随后的收口响应透传完整标记（健康收尾）',
        check: (ev) => {
          const rs = ev.gateway?.agentResponses ?? [];
          const last = rs[rs.length - 1]?.dshSent;
          const messages = Array.isArray(last?.messages) ? last.messages : [];
          const assistantCall = messages.find((m) => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((c) => String(c?.id ?? '').startsWith(RECOVERY_CALL_PREFIX)));
          const callId = assistantCall?.tool_calls?.find((c) => String(c?.id ?? '').startsWith(RECOVERY_CALL_PREFIX))?.id ?? null;
          const toolResult = messages.find((m) => m?.role === 'tool' && (m.toolCallId === callId || m.tool_call_id === callId));
          const lastOut = rs[rs.length - 1]?.outInfo;
          return {
            pass: Boolean(assistantCall) && Boolean(toolResult) && messageTextOf(toolResult).startsWith(RECOVERY_RESULT_TAG)
              && lastOut?.finish === 'stop' && lastOut?.content.includes(V3_MARKER) === true,
            observed: { agentRequests: rs.length, assistantCallId: callId, toolResultHead: messageTextOf(toolResult).slice(0, 60), lastOutHasMarker: lastOut?.content.includes(V3_MARKER) ?? null },
          };
        },
      },
      {
        id: 'operator-recovery-chain',
        scope: 'operator',
        expect: 'guard 操作者日志恰 1 条注入行（1/3）；headless completed、零 stderr 错误',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.operator.guardLog?.fallbackInjected ?? 0) === 1 && (ev.operator.guardLog?.budgetExhausted ?? 0) === 0,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, guardInjected: ev.operator.guardLog?.fallbackInjected ?? 0, guardBudget: ev.operator.guardLog?.budgetExhausted ?? 0, stderrLines: ev.operator.stderrTail.length },
        }),
      },
      {
        id: 'session-legal-restart-resume-fork',
        scope: 'session',
        expect: '含合成调用与工具结果的真实会话：完整日志过装载校验（重启）、中断闭合后过校验（恢复）、分叉种子+子会话过校验（分叉）；user/message 通道零非 user 角色（无非法配对、无丢失结果毒痕）',
        check: (ev) => {
          const s = ev.sessionLegal;
          if (!s?.checked) return { pass: false, observed: { note: 'session legality not checked', error: s?.error ?? null } };
          return {
            pass: s.restart === 'ok' && String(s.resume).startsWith('ok') && String(s.fork).startsWith('ok') && s.poisonedUserChannel === 'clean',
            observed: { restart: s.restart, resume: s.resume, fork: s.fork, poisonedUserChannel: s.poisonedUserChannel, forkSeedEvents: s.forkSeedEvents, closerTypes: s.closerTypes },
          };
        },
      },
      {
        id: 'resume-live-session',
        scope: 'operator',
        expect: '--session-id 真实恢复：exit 0 completed；恢复请求携带先前已结算工具结果（read 结果与 turn_continue 协议结果不丢）；恢复段零新增恢复调用、guard 日志零新增 fallback 行（无重复注入）',
        check: (ev) => {
          const r = ev.resume;
          if (!r) return { pass: false, observed: { note: 'resume leg did not run' } };
          return {
            pass: r.completed === true && r.newRecoveryCalls === 0 && r.guardFallbackDelta === 0 && (r.priorResults ?? []).length >= 1 && r.priorResults.every((p) => p.visible === true),
            observed: { exitCode: r.exitCode, completed: r.completed, finalReason: r.finalReason, priorResults: r.priorResults, newRecoveryCalls: r.newRecoveryCalls, guardFallbackDelta: r.guardFallbackDelta },
          };
        },
      },
    ],
  },

  'filter-history-tool-calls': {
    description: '场景 4 · 请求历史里上一轮工具调用本身被过滤（DSH 看不见的边界）',
    trigger: 'fake-gateway --fault filter-history-tool-calls：首个含 role=tool 消息的 agent 请求，转发前把带 tool_calls 的 assistant 消息整条滤掉',
    dshVisibility: 'DSH 发出的请求原样存档且无任何回程信号；「转发版少了调用」DSH 侧无法判定、无法恢复',
    boundary: 'DSH-invisible boundary: the gateway mutates only the forwarded copy; DSH has no signal and no recovery path — recorded, never disguised as plugin-detectable',
    arms: ['enabled'],
    gateway: { fault: 'filter-history-tool-calls' },
    modelArgs: ['--report-view'],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-diff-call-removed',
        scope: 'model-visible',
        expect: '转发给模型的请求与 DSH 原始请求的差集 = 带 tool_calls 的 assistant 消息被移除（工具结果残留为孤儿）',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.diff?.applied === true);
          const forwarded = r?.forwarded;
          const forwardedToolCalls = Array.isArray(forwarded?.messages)
            ? forwarded.messages.filter((m) => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0).length
            : null;
          const observed = r
            ? { removed: r.diff.removed, danglingToolMessages: r.diff.danglingToolMessages, forwardedAssistantToolCalls: forwardedToolCalls, sentMessages: r.diff.counts?.sentMessages, forwardedMessages: r.diff.counts?.forwardedMessages }
            : { note: 'no applied request diff captured' };
          return { pass: Boolean(r) && (r.diff.removed?.length ?? 0) >= 1 && forwardedToolCalls === 0 && (r.diff.danglingToolMessages ?? 0) >= 1, observed };
        },
      },
      {
        id: 'session-call-was-real',
        scope: 'session',
        expect: 'DSH 会话记录里工具调用与结果真实闭环（DSH 自信历史完整）',
        check: (ev) => ({ pass: ev.session.toolCallCount >= 1 && ev.session.nonEmptyResults >= 1, observed: { toolCallCount: ev.session.toolCallCount, nonEmptyResults: ev.session.nonEmptyResults } }),
      },
      {
        id: 'operator-invisible-and-model-view',
        scope: 'operator',
        expect: '基线实测：全程无操作者可见错误（DSH 无法判定），且模型答复的 VIEW 前缀自证 assistantToolCalls=0（模型实际收到被削历史）',
        check: (ev) => {
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          return {
            pass: ev.operator.exitCode === 0 && ev.operator.completed === true && answer.includes('assistantToolCalls=0'),
            observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, answerView: answer.slice(0, 120) },
          };
        },
      },
    ],
  },

  'empty-tool-result-body': {
    description: '场景 5 · 请求历史里调用仍在但工具结果正文被过滤为空（DSH 看不见的边界）',
    trigger: 'fake-gateway --fault empty-tool-result-body：首个含 role=tool 消息的 agent 请求，转发前把每条 tool 消息正文清空',
    dshVisibility: '调用与结果都在 DSH 历史里；「模型收到的是空结果」DSH 侧无法判定、无法恢复',
    boundary: 'DSH-invisible boundary: the call stays but its result body is emptied only in the forwarded copy — not judgeable, not recoverable from the DSH side',
    arms: ['enabled'],
    gateway: { fault: 'empty-tool-result-body' },
    modelArgs: ['--report-view'],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-diff-result-emptied',
        scope: 'model-visible',
        expect: '转发请求里 tool 消息正文为空字符串，而 DSH 原始请求同名调用的结果非空',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.diff?.applied === true);
          const forwardedTool = Array.isArray(r?.forwarded?.messages) ? r.forwarded.messages.filter((m) => m?.role === 'tool') : [];
          const sentTool = Array.isArray(r?.dshSent?.messages) ? r.dshSent.messages.filter((m) => m?.role === 'tool') : [];
          const observed = r
            ? { emptied: r.diff.emptied, forwardedToolMessages: forwardedTool.length, forwardedToolChars: forwardedTool.reduce((s, m) => s + messageTextOf(m).length, 0), sentToolChars: sentTool.reduce((s, m) => s + messageTextOf(m).length, 0) }
            : { note: 'no applied request diff captured' };
          return { pass: Boolean(r) && (r.diff.emptied?.length ?? 0) >= 1 && forwardedTool.length >= 1 && forwardedTool.every((m) => messageTextOf(m).length === 0) && sentTool.some((m) => messageTextOf(m).length > 0), observed };
        },
      },
      {
        id: 'session-result-was-real',
        scope: 'session',
        expect: 'DSH 会话记录里结果正文非空（结果在 DSH 侧真实存在）',
        check: (ev) => ({ pass: ev.session.nonEmptyResults >= 1, observed: { toolResultCount: ev.session.toolResultCount, nonEmptyResults: ev.session.nonEmptyResults, resultChars: ev.session.resultChars } }),
      },
      {
        id: 'operator-invisible-and-model-view',
        scope: 'operator',
        expect: '基线实测：全程无操作者可见错误，且模型答复 VIEW 前缀自证 toolResultChars=0（模型实际收到空结果）',
        check: (ev) => {
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          return {
            pass: ev.operator.exitCode === 0 && ev.operator.completed === true && answer.includes('toolResultChars=0'),
            observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, answerView: answer.slice(0, 160) },
          };
        },
      },
    ],
  },

  'transport-empty-stream': {
    description: '场景 6a · 空流：上游正常应答，DSH 只收到零帧空流',
    trigger: 'fake-gateway --fault empty-stream：仅首个 agent 请求——上游照常请求并留痕，交付给 DSH 200+SSE 头后立即结束',
    dshVisibility: 'DSH 看到 200 但零数据块；是否重试由 DSH 基线决定（实测记录）',
    arms: ['enabled'],
    gateway: { fault: 'empty-stream' },
    modelArgs: [],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-empty-delivery',
        scope: 'model-visible',
        expect: '首个 agent 请求：模型原始 SSE 非空，交付给 DSH 的 SSE 零帧',
        check: (ev) => {
          const r0 = ev.gateway?.agentResponses?.[0];
          const observed = r0 ? { rawFrames: r0.rawInfo.frameCount, outFrames: r0.outInfo.frameCount, applied: r0.entry.applied } : { note: 'no agent response captured' };
          return { pass: Boolean(r0) && r0.rawInfo.frameCount > 0 && r0.outInfo.frameCount === 0 && r0.entry.applied === true, observed };
        },
      },
      {
        id: 'session-baseline-after-empty',
        scope: 'session',
        expect: '基线实测：空流后 DSH 的会话事实（重试成功则调用闭环；未重试则零调用）',
        check: (ev) => {
          const retried = (ev.gateway?.agentAttempts ?? 0) >= 2;
          return { pass: ev.session.toolCallCount >= 1 || (!retried && ev.session.toolCallCount === 0), observed: { agentAttempts: ev.gateway?.agentAttempts ?? 0, toolCallCount: ev.session.toolCallCount, nonEmptyResults: ev.session.nonEmptyResults } };
        },
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测：空流被 DSH 静默重试吸收——进程零错误正常完成，网关留痕多出一次重试尝试，工具调用照常闭环',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.gateway?.agentAttempts ?? 0) === 3 && ev.session.toolCallCount === 1,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, agentAttempts: ev.gateway?.agentAttempts ?? 0, toolCallCount: ev.session.toolCallCount, stderrLines: ev.operator.stderrTail.length },
        }),
      },
    ],
  },

  'transport-connection-drop': {
    description: '场景 6b · 断流：交付响应头+前 2 帧后 socket 直接销毁（无 [DONE]）',
    trigger: 'fake-gateway --fault connection-drop：仅首个 agent 请求——partial delivery 后 destroy socket',
    dshVisibility: 'DSH 看到流中途断开；是否重试由 DSH 基线决定（实测记录）',
    arms: ['enabled'],
    gateway: { fault: 'connection-drop' },
    modelArgs: [],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-partial-delivery',
        scope: 'model-visible',
        expect: '首个 agent 请求：交付恰为前 2 帧、无 [DONE]，而模型原始流更长',
        check: (ev) => {
          const r0 = ev.gateway?.agentResponses?.[0];
          const observed = r0 ? { rawFrames: r0.rawInfo.frameCount, outFrames: r0.outInfo.frameCount, outHasDone: r0.outInfo.hasDone, applied: r0.entry.applied } : { note: 'no agent response captured' };
          return { pass: Boolean(r0) && r0.outInfo.frameCount === 2 && r0.outInfo.hasDone === false && r0.rawInfo.frameCount > 2 && r0.entry.applied === true, observed };
        },
      },
      {
        id: 'session-baseline-after-drop',
        scope: 'session',
        expect: '基线实测：断流后 DSH 的会话事实（重试后调用是否闭环）',
        check: (ev) => {
          const retried = (ev.gateway?.agentAttempts ?? 0) >= 2;
          return { pass: ev.session.toolCallCount >= 1 || (!retried && ev.session.toolCallCount === 0), observed: { agentAttempts: ev.gateway?.agentAttempts ?? 0, toolCallCount: ev.session.toolCallCount, nonEmptyResults: ev.session.nonEmptyResults } };
        },
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测：断流被 DSH 静默重试吸收——进程零错误正常完成，网关留痕多出一次重试尝试，工具调用照常闭环',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.gateway?.agentAttempts ?? 0) === 3 && ev.session.toolCallCount === 1,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, agentAttempts: ev.gateway?.agentAttempts ?? 0, toolCallCount: ev.session.toolCallCount, stderrLines: ev.operator.stderrTail.length },
        }),
      },
    ],
  },

  'transport-retry-exhausted': {
    description: '场景 6c · 重试耗尽：每个 agent 请求一律 503，不上游',
    trigger: 'fake-gateway --fault retry-exhausted：所有 agent 请求（含 DSH 重试）全部 503，模型侧零流量',
    dshVisibility: '唯一 DSH 可见的故障：传输层持续失败，最终以进程错误收场',
    arms: ['enabled'],
    gateway: { fault: 'retry-exhausted' },
    modelArgs: [],
    timeoutMs: 150000,
    assertions: [
      {
        id: 'gw-refused-all-attempts',
        scope: 'model-visible',
        expect: '全部 agent 请求（≥2 次尝试）都被网关 503 拒绝且从未转发上游；模型侧零 agent 请求',
        check: (ev) => {
          const agentEntries = (ev.gateway?.index ?? []).filter((e) => e.kind === 'agent');
          const allRefused = agentEntries.length >= 2 && agentEntries.every((e) => e.applied === true && e.upstream?.called === false);
          return { pass: allRefused, observed: { agentAttempts: agentEntries.length, allRefused, modelRequestsTotal: ev.model.requestCount } };
        },
      },
      {
        id: 'session-no-tool-call',
        scope: 'session',
        expect: 'DSH 会话记录零 tool/call 事件（模型从未参与）',
        check: (ev) => ({ pass: ev.session.toolCallCount === 0, observed: { toolCallCount: ev.session.toolCallCount } }),
      },
      {
        id: 'operator-exhaustion-visible',
        scope: 'operator',
        expect: '基线实测：重试耗尽最终以操作者可见的失败收场（非零退出/超时 + stderr 错误）',
        check: (ev) => ({
          pass: ev.operator.exitCode !== 0 || ev.operator.timedOut === true,
          observed: { exitCode: ev.operator.exitCode, timedOut: ev.operator.timedOut, finalReason: ev.operator.finalReason, stderrTail: ev.operator.stderrTail },
        }),
      },
    ],
  },

  'duplicate-tool-call': {
    description: '场景 7 · 同一业务工具调用被网关复制为多次（重复执行现场）',
    trigger: 'fake-gateway --fault duplicate-tool-call --duplicate-times 2：首个含工具调用帧的 agent 响应，交付流里同一调用复制为 2 份（index 0/1，id 加 -dup1 后缀，工具名与参数逐字节相同），finish=tool_calls 帧保留',
    dshVisibility: 'DSH 收到两份同名同参调用并按模型输出执行；「调用被复制」只能由网关两端字节对比定性——模型原始流里只有一份',
    arms: ['enabled'],
    gateway: { fault: 'duplicate-tool-call', duplicateTimes: 2 },
    modelArgs: [],
    timeoutMs: 150000,
    assertions: [
      {
        id: 'gw-two-end-duplication',
        scope: 'model-visible',
        expect: '首个 agent 响应：模型原始流恰 1 份调用；交付流 2 份同名同参调用（id X、X-dup1，index 0/1），finish=tool_calls 保留',
        check: (ev) => {
          const r0 = ev.gateway?.agentResponses?.[0];
          if (!r0) return { pass: false, observed: { note: 'no agent response captured' } };
          const rawCalls = toolCallsOf(r0.rawText);
          const outCalls = toolCallsOf(r0.outText);
          const observed = {
            rawCalls: rawCalls.map((c) => ({ index: c.index, id: c.id })),
            outCalls: outCalls.map((c) => ({ index: c.index, id: c.id, name: c.name, argChars: c.args.length })),
            copiesIdentical: outCalls.length === 2 && outCalls.every((c) => c.name === rawCalls[0]?.name && c.args === rawCalls[0]?.args),
            outFinish: r0.outInfo.finish,
          };
          return {
            pass: rawCalls.length === 1 && outCalls.length === 2 && observed.copiesIdentical
              && outCalls[0].id === rawCalls[0].id && outCalls[1].id === `${rawCalls[0].id}-dup1`
              && r0.outInfo.finish === 'tool_calls',
            observed,
          };
        },
      },
      {
        id: 'session-duplicate-executed',
        scope: 'session',
        expect: '基线实测：DSH 把两份调用各执行一次——会话记录 2 次 tool/call 且 2 个非空结果（复制对 DSH 就是两次真实业务调用）',
        check: (ev) => ({ pass: ev.session.toolCallCount === 2 && ev.session.nonEmptyResults === 2, observed: { toolCallCount: ev.session.toolCallCount, toolResultCount: ev.session.toolResultCount, nonEmptyResults: ev.session.nonEmptyResults, resultChars: ev.session.resultChars } }),
      },
      {
        id: 'session-zero-recovery',
        scope: 'session',
        expect: '重复业务调用不触发恢复：会话零 turn_continue（重复执行不增加、不清零 fallback 计数）',
        check: (ev) => ({
          pass: ev.session.toolCallCount === 2 && (ev.session.callsByName?.turn_continue ?? 0) === 0 && ev.session.nonEmptyResults === 2,
          observed: { toolCallCount: ev.session.toolCallCount, callsByName: ev.session.callsByName, nonEmptyResults: ev.session.nonEmptyResults },
        }),
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测（当前插件对重复调用的反应，仅记录不预设）：headless 正常完成、无进程级错误',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, hasToolCallEvent: ev.operator.events.hasToolCallEvent, stderrLines: ev.operator.stderrTail.length, receiptInFinalRequest: ev.operator.receiptInFinalRequest },
        }),
      },
    ],
  },

  'failure-sequence': {
    description: '场景 8 · 可编排失败序列：503×2 → 空流 → 正常 → 吞正文 → 正常收尾（带完成标记）',
    trigger: `fake-gateway --fault-seq 'retry-503,retry-503,empty-stream,none,drop-content,none'：按 agent 请求序数逐次施加（含连续重复 503），最后一份交付为完整正文 + <<<TURN_END>>>`,
    dshVisibility: 'DSH 按自身重试基线吸收失败并最终正常收尾；每个序数的故障决策在 gw-requests.jsonl 留痕，同一配置两次重放逐序数一致',
    arms: ['enabled'],
    gateway: { faultSeq: ['retry-503', 'retry-503', 'empty-stream', 'none', 'drop-content', 'none'] },
    modelArgs: [],
    timeoutMs: 180000,
    assertions: [
      {
        id: 'gw-sequence-decisions',
        scope: 'model-visible',
        expect: '序数 1/2 被 503 拒绝且未转发；序数 3 交付零帧空流；序数 4 透传含工具调用；序数 5 丢全部正文但 finish=stop 保留；序数 6 透传完整正文且含 <<<TURN_END>>>（正常收尾带完成标记）',
        check: (ev) => {
          const entries = (ev.gateway?.index ?? []).filter((e) => e.kind === 'agent');
          const by = new Map(entries.map((e) => [e.seqOrdinal, e]));
          const respBy = new Map((ev.gateway?.agentResponses ?? []).map((x) => [x.entry?.seqOrdinal, x]));
          const e3 = respBy.get(3);
          const e4 = respBy.get(4);
          const e5 = respBy.get(5);
          const e6 = respBy.get(6);
          const observed = {
            attempts: entries.map((e) => [e.seqOrdinal, e.seqAction, e.applied, e.outStatus]),
            o3: e3 ? { applied: e3.entry.applied, outFrames: e3.outInfo.frameCount } : null,
            o4: e4 ? { applied: e4.entry.applied, hasToolCalls: e4.outInfo.hasToolCalls } : null,
            o5: e5 ? { applied: e5.entry.applied, rawContentChars: e5.rawInfo.contentChars, outContentChars: e5.outInfo.contentChars, outFinish: e5.outInfo.finish } : null,
            o6: e6 ? { applied: e6.entry.applied, outFinish: e6.outInfo.finish, outHasMarker: e6.outInfo.content.includes(V3_MARKER), rawHasMarker: e6.rawInfo.content.includes(V3_MARKER) } : null,
          };
          const pass = entries.length === 6
            && [1, 2].every((o) => by.get(o)?.applied === true && by.get(o)?.upstream?.called === false && by.get(o)?.outStatus === 503)
            && e3?.entry.applied === true && e3.outInfo.frameCount === 0
            && e4?.entry.applied === false && e4.outInfo.hasToolCalls === true
            && e5?.entry.applied === true && e5.rawInfo.contentChars > 0 && e5.outInfo.contentChars === 0 && e5.outInfo.finish === 'stop'
            && e6?.entry.applied === false && e6.outInfo.finish === 'stop' && Boolean(observed.o6?.outHasMarker) && Boolean(observed.o6?.rawHasMarker);
          return { pass, observed };
        },
      },
      {
        id: 'session-round-closed',
        scope: 'session',
        expect: '失败序列后 DSH 会话仍真实闭环：1 次调用 + 非空结果，最终答复含健康收尾文本',
        check: (ev) => {
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          return {
            pass: ev.session.toolCallCount === 1 && ev.session.nonEmptyResults === 1 && answer.includes('HEALTHY ROUND COMPLETE'),
            observed: { toolCallCount: ev.session.toolCallCount, nonEmptyResults: ev.session.nonEmptyResults, answerChars: answer.length, answerHead: answer.slice(0, 60), answerHasMarker: answer.includes(V3_MARKER) },
          };
        },
      },
      {
        id: 'operator-completed',
        scope: 'operator',
        expect: '基线实测：整条失败序列被 DSH 重试吸收——零进程错误、completed、网关留痕恰 6 次 agent 请求',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.gateway?.agentAttempts ?? 0) === 6,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, agentAttempts: ev.gateway?.agentAttempts ?? 0, finalReason: ev.operator.finalReason, stderrLines: ev.operator.stderrTail.length },
        }),
      },
    ],
  },

  'continue-budget-exhausted': {
    description: '场景 9 · 续走预算耗尽：连续残缺收口在第 3 次 fallback 后错误终止（无第 4 次注入）',
    trigger: "fake-gateway --fault drop-turn-end-every：每个含 <<<TURN_END>>> 的收尾响应都丢标记帧——每一步收口都残缺，逼迫回合计数走到上限",
    dshVisibility: '第 4 个残缺步不再注入：回合以 DSH 错误收场（操作者可见），模型收不到第 4 次提示',
    arms: ['enabled'],
    gateway: { fault: 'drop-turn-end-every' },
    modelArgs: [],
    timeoutMs: 150000,
    assertions: [
      {
        id: 'gw-marker-dropped-every-final',
        scope: 'model-visible',
        expect: '恰 5 次 agent 请求：序数 1 工具调用透传；序数 2-5 每个收尾响应的原始 SSE 都含标记而交付都不含（每步残缺）',
        check: (ev) => {
          const rs = ev.gateway?.agentResponses ?? [];
          const finals = rs.slice(1);
          const observed = {
            attempts: rs.length,
            o1: rs[0] ? { hasToolCalls: rs[0].outInfo.hasToolCalls, applied: rs[0].entry.applied } : null,
            finals: finals.map((r) => ({ rawHasMarker: r.rawInfo.content.includes(V3_MARKER), outHasMarker: r.outInfo.content.includes(V3_MARKER), applied: r.entry.applied })),
          };
          return {
            pass: rs.length === 5 && rs[0]?.outInfo.hasToolCalls === true
              && finals.length === 4
              && finals.every((r) => r.rawInfo.content.includes(V3_MARKER) && !r.outInfo.content.includes(V3_MARKER)),
            observed,
          };
        },
      },
      {
        id: 'session-exactly-three-injections',
        scope: 'session',
        expect: '会话恰 3 次恢复调用（tlg-continue- 前缀、序号 -1/-2/-3）+ 1 次业务 read；4 个结果全部非空；无第 4 次恢复调用',
        check: (ev) => {
          const ids = ev.session.recoveryCallIds ?? [];
          return {
            pass: ev.session.toolCallCount === 4
              && (ev.session.callsByName?.turn_continue ?? 0) === 3
              && (ev.session.callsByName?.read ?? 0) === 1
              && ids.length === 3 && ids.every((id) => id.startsWith(RECOVERY_CALL_PREFIX))
              && /-1$/.test(ids[0] ?? '') && /-2$/.test(ids[1] ?? '') && /-3$/.test(ids[2] ?? '')
              && ev.session.nonEmptyResults === 4,
            observed: { toolCallCount: ev.session.toolCallCount, callsByName: ev.session.callsByName, recoveryCallIds: ids, nonEmptyResults: ev.session.nonEmptyResults },
          };
        },
      },
      {
        id: 'operator-error-terminal-no-fourth',
        scope: 'operator',
        expect: '预算耗尽后回合以错误收场（exit 非 0、final reason=error），NDJSON 恰 3 次 turn_continue tool_call（无第 4 次）',
        check: (ev) => {
          const recoveryEvents = (ev.operator.events.toolCallEvents ?? []).filter((t) => t.tool === RECOVERY_TOOL);
          return {
            pass: (ev.operator.exitCode !== 0 || ev.operator.timedOut === true)
              && ev.operator.finalReason === 'error'
              && recoveryEvents.length === 3,
            observed: { exitCode: ev.operator.exitCode, timedOut: ev.operator.timedOut, finalReason: ev.operator.finalReason, turnEndReason: ev.operator.events.turnEndReason, recoveryToolCallEvents: recoveryEvents.length, stderrTail: ev.operator.stderrTail },
          };
        },
      },
      {
        id: 'operator-log-budget-audit',
        scope: 'operator',
        expect: 'guard 操作者日志审计：恰 3 条注入行（序号 1/3、2/3、3/3）+ 1 条预算耗尽告警',
        check: (ev) => {
          const g = ev.operator.guardLog ?? {};
          const observed = { present: g.present, lines: g.lines, fallbackInjected: g.fallbackInjected, injectedCallIds: g.injectedCallIds, budgetExhausted: g.budgetExhausted };
          return { pass: g.present === true && g.fallbackInjected === 3 && g.budgetExhausted === 1 && (g.injectedCallIds ?? []).every((id) => id.startsWith(RECOVERY_CALL_PREFIX)), observed };
        },
      },
    ],
  },

  'duplicate-calls-not-counted': {
    description: '场景 10 · 重复业务调用不计数：重复执行后一次续走注入按 1/3 计数，随后健康收口不再触发',
    trigger: "fake-gateway --fault-seq 'duplicate-tool-call,drop-turn-end,none'：序数 1 把业务调用复制为 2 份；序数 2 丢完成标记（残缺收口→恰一次注入）；序数 3 透传完整收尾",
    dshVisibility: '两份重复业务调用照常执行；恢复调用的 call-id 序号证明业务调用未计入 fallback 预算',
    arms: ['enabled'],
    gateway: { faultSeq: ['duplicate-tool-call', 'drop-turn-end', 'none'] },
    modelArgs: [],
    timeoutMs: 150000,
    assertions: [
      {
        id: 'gw-sequence-dup-then-no-end',
        scope: 'model-visible',
        expect: '恰 3 次 agent 请求：序数 1 复制（raw 1 份→delivered 2 份同名同参）；序数 2 raw 含标记→delivered 不含；序数 3 透传且 delivered 含标记',
        check: (ev) => {
          const rs = ev.gateway?.agentResponses ?? [];
          const r1 = rs[0];
          const r2 = rs[1];
          const r3 = rs[2];
          const rawCalls = r1 ? toolCallsOf(r1.rawText) : [];
          const outCalls = r1 ? toolCallsOf(r1.outText) : [];
          const observed = {
            attempts: rs.length,
            o1: r1 ? { rawCalls: rawCalls.length, outCalls: outCalls.length, applied: r1.entry.applied, outFinish: r1.outInfo.finish } : null,
            o2: r2 ? { rawHasMarker: r2.rawInfo.content.includes(V3_MARKER), outHasMarker: r2.outInfo.content.includes(V3_MARKER), applied: r2.entry.applied } : null,
            o3: r3 ? { applied: r3.entry.applied, outHasMarker: r3.outInfo.content.includes(V3_MARKER), outFinish: r3.outInfo.finish } : null,
          };
          return {
            pass: rs.length === 3
              && rawCalls.length === 1 && outCalls.length === 2
              && outCalls.every((c) => c.name === rawCalls[0]?.name && c.args === rawCalls[0]?.args)
              && r2?.rawInfo.content.includes(V3_MARKER) === true && !r2.outInfo.content.includes(V3_MARKER)
              && r3?.entry.applied === false && r3.outInfo.content.includes(V3_MARKER) === true,
            observed,
          };
        },
      },
      {
        id: 'session-business-count-uncounted',
        scope: 'session',
        expect: '会话：2 次业务 read 执行 + 恰 1 次恢复调用，其 call-id 序号为 -1（业务调用未计入预算）；3 个结果全部非空',
        check: (ev) => {
          const ids = ev.session.recoveryCallIds ?? [];
          return {
            pass: ev.session.toolCallCount === 3
              && (ev.session.callsByName?.read ?? 0) === 2
              && (ev.session.callsByName?.turn_continue ?? 0) === 1
              && ids.length === 1 && ids[0]?.startsWith(RECOVERY_CALL_PREFIX) && /-1$/.test(ids[0] ?? '')
              && ev.session.nonEmptyResults === 3,
            observed: { toolCallCount: ev.session.toolCallCount, callsByName: ev.session.callsByName, recoveryCallIds: ids, nonEmptyResults: ev.session.nonEmptyResults },
          };
        },
      },
      {
        id: 'operator-completed-single-recovery',
        scope: 'operator',
        expect: '回合 completed 收场、NDJSON 恰 1 次 turn_continue 事件；guard 日志恰 1 条注入行、零预算告警',
        check: (ev) => {
          const recoveryEvents = (ev.operator.events.toolCallEvents ?? []).filter((t) => t.tool === RECOVERY_TOOL);
          return {
            pass: ev.operator.exitCode === 0 && ev.operator.completed === true && recoveryEvents.length === 1
              && (ev.operator.guardLog?.fallbackInjected ?? 0) === 1 && (ev.operator.guardLog?.budgetExhausted ?? 0) === 0,
            observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, recoveryToolCallEvents: recoveryEvents.length, guardInjected: ev.operator.guardLog?.fallbackInjected ?? 0, guardBudget: ev.operator.guardLog?.budgetExhausted ?? 0, stderrLines: ev.operator.stderrTail.length },
          };
        },
      },
    ],
  },
};

// ---------------------------------------------------------------- 参数与基础

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
function hasFlag(name) {
  return argv.includes(name);
}

const scenario = flag('--scenario', '');
const scenarioCfg = SCENARIOS[scenario];
if (!scenarioCfg) {
  console.error(`run.mjs: --scenario must be one of ${Object.keys(SCENARIOS).join(', ')} (got ${JSON.stringify(scenario)}); see tools/testbed/README.md`);
  process.exit(2);
}
const asJson = hasFlag('--json');
// --arms 只对 healthy 有意义（A/B 对照）；故障场景固定单臂 enabled。
const arms = scenario === 'healthy' || hasFlag('--arms')
  ? (flag('--arms', ARMS.join(',')) ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  : scenarioCfg.arms;
if (scenario === 'healthy' || hasFlag('--arms')) {
  for (const arm of arms) {
    if (!ARMS.includes(arm) && arm !== 'prefix') {
      console.error(`run.mjs: unknown arm ${JSON.stringify(arm)}; known: ${ARMS.join(',')},prefix`);
      process.exit(2);
    }
  }
} else if (JSON.stringify(arms) !== JSON.stringify(scenarioCfg.arms)) {
  console.error(`run.mjs: scenario ${scenario} runs arms ${scenarioCfg.arms.join(',')} only`);
  process.exit(2);
}
const dshDir = path.resolve(flag('--dsh', process.env.DSH_TESTBED_DSH ?? DEFAULT_DSH_DIR));
const timeoutMs = Number.parseInt(flag('--timeout-ms', '180000'), 10);
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const runRoot = path.resolve(flag('--out', path.join(REPO_ROOT, '.tmp', 'testbed', `${stamp}-${scenario}`)));

const dshBin = path.join(dshDir, 'lib', 'bin.js');
if (!fs.existsSync(dshBin)) {
  fail(`dsh install not found: ${dshBin} (pass --dsh <dir>)`, 2);
}

function log(message) {
  process.stderr.write(`[testbed] ${message}\n`);
}
function fail(message, code = 1) {
  process.stderr.write(`[testbed] FAIL: ${message}\n`);
  process.exit(code);
}

async function main() {
  const t0 = Date.now();
  fs.mkdirSync(runRoot, { recursive: true });
  log(`run root: ${runRoot}`);

  // ---- 1. 版本门禁：真实 DSH，钉死版本，不符即明确失败 -------------------
  const versionOut = await runCapture(process.execPath, [dshBin, '--version'], { timeoutMs: 30000, label: 'dsh --version' });
  const dshVersion = versionOut.stdout.trim();
  if (versionOut.code !== 0) fail(`dsh --version exited ${versionOut.code}: ${versionOut.stderr.trim() || versionOut.stdout.trim()}`);
  if (dshVersion !== DSH_VERSION_PIN) {
    fail(`dsh version mismatch: need ${DSH_VERSION_PIN}, found ${dshVersion} at ${dshDir} — refusing to run (spec pins the runtime)`, 2);
  }
  log(`dsh ${dshVersion} at ${dshDir}`);

  // ---- 2. 打包插件（真实安装路径的输入） ---------------------------------
  const pluginTgzProvided = hasFlag('--plugin-tgz');
  let pluginTgz = flag('--plugin-tgz', null);
  let pluginMeta = null;
  if (pluginTgz) {
    pluginTgz = path.resolve(pluginTgz);
    if (!fs.existsSync(pluginTgz)) fail(`--plugin-tgz not found: ${pluginTgz}`);
    pluginMeta = readJsonSafe(path.join(PLUGIN_DIR, 'package.json')) ?? { note: 'tgz built elsewhere; repo package.json shown for reference' };
  } else {
    const packed = await packPlugin();
    pluginTgz = packed.tgz;
    pluginMeta = packed.meta;
  }
  log(`plugin artifact: ${pluginTgz}`);

  // ---- 3. 真实 home 快照（运行前） ---------------------------------------
  const realHome = path.join(os.homedir(), '.dsh');
  const before = snapshotRealHome(realHome);

  // ---- 4. A/B 两臂 ---------------------------------------------------------
  const results = {};
  const durations = {};
  for (const arm of arms) {
    const tArm = Date.now();
    results[arm] = await runArm(arm, scenarioCfg, {
      pluginTgz,
      dshDir,
      dshVersion,
      timeoutMs,
      fixtureText: FIXTURE_TEXT,
      taskText: TASK_TEXT,
    });
    durations[arm] = { wallMs: Date.now() - tArm };
    const ev = buildEvidence(results[arm]);
    results[arm].assertions = evaluateAssertions(scenarioCfg, ev);
    results[arm].gatewayStats = ev.gateway
      ? { fault: scenarioCfg.gateway?.fault ?? null, faultSeq: scenarioCfg.gateway?.faultSeq ?? null, dir: ev.gateway.dir, agentAttempts: ev.gateway.agentAttempts, appliedRequestIds: ev.gateway.index.filter((e) => e.applied).map((e) => e.n) }
      : null;
    results[arm].sessionFacts = ev.session;
    results[arm].streamClasses = ev.operator.streamLog.classes;
    log(`arm ${arm}: wall ${durations[arm].wallMs}ms, headless exit ${results[arm].headless.exitCode}${results[arm].assertions ? `, assertions ${results[arm].assertions.filter((a) => a.pass).length}/${results[arm].assertions.length} pass` : ''}`);
  }

  // ---- 5. 隔离核查（运行后） ---------------------------------------------
  const after = snapshotRealHome(realHome);
  const breaches = diffSnapshots(before, after);

  // summary.plugin 的版本口径：installedVersion 从各臂安装后的 profile
  // node_modules 回读（实际安装产物）；--plugin-tgz 模式下仓库 package.json
  // 只是参考值，移入 repoReference 并注明，避免被误读为装了当前版。
  const installedVersions = [...new Set(arms.map((a) => results[a]?.install?.installedVersion).filter(Boolean))];
  const pluginSection = {
    tgz: pluginTgz,
    installedVersion: installedVersions.length <= 1 ? (installedVersions[0] ?? null) : installedVersions,
    versionSource: 'read back from each arm profile node_modules/@local/tool-ledger-guard/package.json after `dsh plugin add`',
  };
  if (pluginTgzProvided) {
    pluginSection.repoReference = pluginMeta;
    pluginSection.repoReferenceNote = 'tgz built elsewhere — repo plugin/package.json shown for reference only, not what was installed';
  } else {
    Object.assign(pluginSection, pluginMeta);
  }

  const summary = {
    scenario,
    scenarioMeta: {
      description: scenarioCfg.description,
      trigger: scenarioCfg.trigger ?? null,
      dshVisibility: scenarioCfg.dshVisibility ?? null,
      boundary: scenarioCfg.boundary ?? null,
      gatewayFault: scenarioCfg.gateway?.fault ?? null,
      gatewayFaultSeq: scenarioCfg.gateway?.faultSeq ?? null,
      modelArgs: scenarioCfg.modelArgs ?? [],
      arms,
    },
    dsh: { dir: dshDir, version: dshVersion, bin: dshBin },
    plugin: pluginSection,
    arms: results,
    isolation: {
      realDshHome: realHome,
      probeCount: Object.keys(after).length,
      breaches,
      verdict: breaches.length === 0 ? 'clean' : 'BREACHED',
    },
    durations: { ...durations, totalMs: Date.now() - t0 },
    runRoot,
  };
  fs.writeFileSync(path.join(runRoot, 'summary.json'), JSON.stringify(summary, null, 2));

  const failedAssertions = arms.flatMap((arm) => (results[arm].assertions ?? []).filter((a) => !a.pass).map((a) => ({ arm, id: a.id, scope: a.scope, observed: a.observed })));
  if (scenario === 'healthy') {
    const allCompleted = arms.every((arm) => results[arm].headless.completed === true);
    if (!allCompleted) fail(`not all arms completed their healthy round: ${arms.map((a) => `${a}=${results[a].headless.completed}`).join(' ')}`);
    // 健康回合的静默断言（零恢复调用、零 fallback 信号）是插件行为要求：
    // 违反即基线漂移，healthy 不再只是「测试台自身运行成功」。
    const failedQuiet = arms.flatMap((arm) => (results[arm].assertions ?? []).filter((a) => !a.pass).map((a) => `${arm}/${a.id}`));
    if (failedQuiet.length > 0) fail(`scenario healthy: quiet-round assertions diverge (fallback triggered in a healthy round?): ${failedQuiet.join(', ')}`);
  } else {
    const infraBroken = arms.filter((arm) => results[arm].install?.exitCode !== 0 || results[arm].install?.error);
    if (infraBroken.length > 0) fail(`scenario ${scenario}: arm infrastructure incomplete: ${infraBroken.join(', ')} (see install.log under ${runRoot})`, 2);
    if (failedAssertions.length > 0) fail(`scenario ${scenario}: ${failedAssertions.length} assertion(s) diverge from the recorded baseline: ${failedAssertions.map((a) => `${a.arm}/${a.id}`).join(', ')}`);
  }

  if (asJson) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  else {
    for (const arm of arms) {
      const r = results[arm];
      process.stderr.write(`\n=== arm ${arm} ===\n`);
      process.stderr.write(`headless exit=${r.headless.exitCode} completed=${r.headless.completed} session=${r.headless.sessionId}\n`);
      process.stderr.write(`final request: ${r.finalRequest?.final?.file ?? '(none)'}\n`);
      process.stderr.write(`watchdog receipt injection: ${r.analysis.receiptInFinalRequest} — ${r.analysis.falseAlarmVerdict}\n`);
      process.stderr.write(`receipt-named items visibility: ${JSON.stringify(r.analysis.receiptItems)}\n`);
      process.stderr.write(`plugin injections in final request: ${JSON.stringify(r.analysis.pluginInjectionsFinal.map((h) => h.markers))}\n`);
      process.stderr.write(`session proof: ${JSON.stringify(r.analysis.sessionProof)}\n`);
      for (const a of r.assertions ?? []) {
        process.stderr.write(`assertion [${a.scope}] ${a.id}: ${a.pass ? 'PASS' : 'FAIL'} — ${a.expect}\n`);
        if (!a.pass) process.stderr.write(`  observed: ${JSON.stringify(a.observed)}\n`);
      }
    }
    process.stderr.write(`\nisolation: ${summary.isolation.verdict} (${summary.isolation.probeCount} probes) — details in ${path.join(runRoot, 'summary.json')}\n`);
  }
}

// ---------------------------------------------------------------- 工具函数

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** npm pack 插件目录；返回 tgz 绝对路径与 package.json 元数据。 */
async function packPlugin() {
  const pkg = readJsonSafe(path.join(PLUGIN_DIR, 'package.json'));
  if (!pkg) fail(`plugin package.json unreadable at ${PLUGIN_DIR}`);
  const dest = path.join(runRoot, 'pkg');
  fs.mkdirSync(dest, { recursive: true });
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  let code, stdout, stderr;
  if (fs.existsSync(npmCli)) {
    ({ code, stdout, stderr } = await runCapture(process.execPath, [npmCli, 'pack', PLUGIN_DIR, '--pack-destination', dest], { timeoutMs: 120000, label: 'npm pack plugin' }));
  } else {
    ({ code, stdout, stderr } = await runCapture('npm.cmd', ['pack', PLUGIN_DIR, '--pack-destination', dest], { timeoutMs: 120000, label: 'npm pack plugin', shell: true }));
  }
  if (code !== 0) fail(`npm pack failed: ${stderr.trim() || stdout.trim()}`);
  const name = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  const tgz = path.join(dest, name);
  if (!fs.existsSync(tgz)) fail(`npm pack reported ${name} but the file is missing`);
  return { tgz, meta: { name: pkg.name, version: pkg.version, packedAs: name } };
}

/** 每个子进程统一 windowsHide:true（桌面纪律）。 */
function runCapture(exe, args, { timeoutMs: timeout = 60000, label = exe, cwd, env, shell = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd, env, shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      stderr += `\n[testbed] ${label} timed out after ${timeout}ms (killed)`;
    }, timeout);
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** 流式跑一条命令，stdout 逐行回调（供 NDJSON 事件流落盘）。 */
function runStreaming(exe, args, { timeoutMs: timeout = 180000, label = exe, cwd, env, onStdoutLine, onStderrChunk } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdoutBuf = '';
    let stderrAll = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    child.stdout.on('data', (d) => {
      stdoutBuf += d;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (onStdoutLine) onStdoutLine(line);
      }
    });
    child.stderr.on('data', (d) => {
      stderrAll += d;
      if (onStderrChunk) onStderrChunk(d);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stderr: `${stderrAll}\n${error.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stdoutBuf.length > 0 && onStdoutLine) onStdoutLine(stdoutBuf);
      resolve({ code, stderr: stderrAll, timedOut });
    });
  });
}

const REAL_PROBES = [
  'settings.yaml',
  'profiles/web/cordis.patch.yml',
  'profiles/web/package.json',
  'profiles/headless/cordis.patch.yml',
  'profiles/headless/package.json',
  'profiles/default/cordis.patch.yml',
  'profiles/default/package.json',
  'logs/tool-ledger-guard-stream.log',
  'logs/tool-ledger-guard.log',
];

function statProbe(base, rel) {
  const file = path.join(base, rel);
  try {
    const st = fs.statSync(file);
    return { exists: true, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false };
  }
}

function snapshotRealHome(realHome) {
  const snap = {};
  for (const rel of REAL_PROBES) snap[rel] = statProbe(realHome, rel);
  return snap;
}

function diffSnapshots(before, after) {
  const breaches = [];
  for (const key of Object.keys(after)) {
    const a = before[key];
    const b = after[key];
    const changed =
      a.exists !== b.exists ||
      (b.exists && (a.size !== b.size || Math.abs(a.mtimeMs - b.mtimeMs) > 1));
    if (changed) breaches.push({ probe: key, before: a, after: b });
  }
  return breaches;
}

// ---------------------------------------------------------------- 一臂执行

async function runArm(arm, scenarioCfg, { pluginTgz, dshDir, dshVersion, timeoutMs: timeout, fixtureText, taskText }) {
  const armDir = path.join(runRoot, `arm-${arm}`);
  const dshHome = path.join(armDir, 'dsh-home');
  const profileDir = path.join(dshHome, 'profiles', 'testbed');
  const workspace = path.join(armDir, 'workspace');
  const homeDir = path.join(armDir, 'home');
  const outDir = path.join(armDir, 'out');
  const storeDir = path.join(armDir, 'pnpm-store');
  for (const dir of [dshHome, profileDir, workspace, homeDir, outDir, storeDir]) fs.mkdirSync(dir, { recursive: true });

  const fixturePath = path.join(workspace, 'fixture.txt');
  fs.writeFileSync(fixturePath, fixtureText);

  // 隔离 env：DSH_HOME 换 home；USERPROFILE/HOME 重定向让 os.homedir()（含
  // 插件 stream 日志 ~/.dsh/logs/...）落进臂内。pnpm store 由 dsh 的包操作
  // 自带沙箱管理（实测落在 OS 临时目录下），不在真实用户 profile 内。
  const isolatedEnv = {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: path.join(homeDir, '.agents'),
    USERPROFILE: homeDir,
    HOME: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
  };
  if (arm === 'disabled' || arm === 'prefix-disabled') isolatedEnv.TLG_DISABLE = '1';
  if (arm === 'prefix') {
    // 阳性对照臂：安装的旧版插件没有 TLG_DISABLE 之外的差异。
    delete isolatedEnv.TLG_DISABLE;
  }

  const result = {
    arm,
    dirs: { armDir, dshHome, profileDir, workspace, isolatedHome: homeDir, outDir, modelDir: path.join(outDir, 'model') },
    fixture: fixturePath,
    fakeModel: null,
    install: null,
    profilePatch: null,
    headless: { exitCode: null, completed: false, sessionId: null, finalReason: null, answer: null },
    sessionLog: null,
    streamLog: null,
    finalRequest: null,
    analysis: null,
  };

  try {
    // ---- 假模型 ----------------------------------------------------------
    const model = await startFakeModel({ outDir: path.join(outDir, 'model'), fixturePath, timeoutMs: 15000, extraArgs: scenarioCfg.modelArgs ?? [] });
    result.fakeModel = { pid: model.pid, port: model.port, url: model.url, log: model.logPath };
    // ---- 假网关（故障场景才有；healthy 直连假模型保持原口径） -------------
    let gateway = null;
    if (scenarioCfg.gateway) {
      gateway = await startFakeGateway({
        outDir: path.join(outDir, 'gateway'),
        upstreamUrl: model.url,
        fault: scenarioCfg.gateway.fault,
        faultSeq: scenarioCfg.gateway.faultSeq,
        duplicateTimes: scenarioCfg.gateway.duplicateTimes,
        truncateChars: scenarioCfg.gateway.truncateChars,
        timeoutMs: 15000,
      });
      result.dirs.gatewayDir = gateway.outDir;
      result.gateway = { pid: gateway.pid, port: gateway.port, url: gateway.url, fault: scenarioCfg.gateway.fault ?? null, faultSeq: scenarioCfg.gateway.faultSeq ?? null, dir: gateway.outDir, log: gateway.logPath };
      log(`arm ${arm}: fake-gateway ${scenarioCfg.gateway.faultSeq ? `fault-seq=${scenarioCfg.gateway.faultSeq.join('→')}` : `fault=${scenarioCfg.gateway.fault}`} at ${gateway.url} → ${model.url}`);
    }
    try {
      // ---- 隔离 profile --------------------------------------------------
      writeProfile(profileDir, { port: (gateway ?? model).port });
      result.profilePatch = path.join(profileDir, 'cordis.patch.yml');

      // ---- 插件安装（真实安装路径：dsh plugin add <打包产物>） ------------
      // CLI `dsh plugin add` 只做包操作（依赖写入 profile package.json）；
      // 服务侧 installBundle 在包操作后还会做 selectBundle(enable)——把
      // bundle 名追加进 dsh.profile.bundles（插入 bundles 列表末尾）。这里
      // 按同样的规则补上这一步；插件的挂载行不改 profile patch——它与
      // 其他 bundle 一样由自带 cordis.patch.yml 层在启动时装载。
      const install = await runCapture(process.execPath, [path.join(dshDir, 'lib', 'bin.js'), 'plugin', '--profile', 'testbed', 'add', pluginTgz], {
        timeoutMs: Math.max(timeout, 120000),
        label: 'dsh plugin add',
        cwd: armDir,
        env: isolatedEnv,
      });
      fs.writeFileSync(path.join(outDir, 'install.log'), `$ node ${dshDir}\\lib\\bin.js plugin --profile testbed add ${pluginTgz}\nexit=${install.code}\n--- stdout ---\n${install.stdout}\n--- stderr ---\n${install.stderr}\n`);
      result.install = { exitCode: install.code, log: path.join(outDir, 'install.log') };
      if (install.code !== 0) {
        result.install.error = (install.stderr || install.stdout).trim().slice(0, 2000);
        return result;
      }
      // 断言包操作真的进了 profile（依赖 + 装好的 bundle 自带挂载层）。
      const profilePkgPath = path.join(profileDir, 'package.json');
      const profilePkg = readJsonSafe(profilePkgPath);
      const installedDir = path.join(profileDir, 'node_modules', '@local', 'tool-ledger-guard');
      const installedPkg = readJsonSafe(path.join(installedDir, 'package.json'));
      const bundleLayerFile = path.join(installedDir, 'cordis.patch.yml');
      result.install.wroteDependency = Boolean(profilePkg?.dependencies?.['@local/tool-ledger-guard']);
      result.install.bundleLayerPackaged = fs.existsSync(bundleLayerFile) && Boolean(installedPkg?.dsh?.bundle?.patch);
      result.install.bundleLayerHasInsertRow = fs.existsSync(bundleLayerFile)
        && fs.readFileSync(bundleLayerFile, 'utf8').includes('tool-ledger-guard');
      result.install.installedVersion = installedPkg?.version ?? null;
      if (!result.install.wroteDependency || !result.install.bundleLayerPackaged || !result.install.bundleLayerHasInsertRow) {
        result.install.error = 'install exited 0 but profile artifacts are incomplete';
        return result;
      }
      // selectBundle(enable)：bundle 名追加到 bundles 列表末尾（服务同规则）。
      if (!Array.isArray(profilePkg.dsh.profile.bundles)) profilePkg.dsh.profile.bundles = [];
      if (!profilePkg.dsh.profile.bundles.includes('@local/tool-ledger-guard')) {
        profilePkg.dsh.profile.bundles.push('@local/tool-ledger-guard');
        fs.writeFileSync(profilePkgPath, `${JSON.stringify(profilePkg, null, 2)}\n`);
      }
      result.install.bundleListed = profilePkg.dsh.profile.bundles.includes('@local/tool-ledger-guard');

      // ---- headless 健康回合 ---------------------------------------------
      const eventsFile = fs.openSync(path.join(outDir, 'headless-events.jsonl'), 'w');
      const stderrFile = fs.openSync(path.join(outDir, 'headless-stderr.log'), 'w');
      const cmd = [path.join(dshDir, 'lib', 'bin.js'), '--profile', 'testbed', '--json', taskText];
      fs.writeFileSync(path.join(outDir, 'headless-cmd.txt'), `cwd=${workspace}\n$ node ${cmd.join(' ')}\nTLG_DISABLE=${isolatedEnv.TLG_DISABLE ?? '(unset)'}\nscenario=${scenario} gatewayFault=${scenarioCfg.gateway?.fault ?? '(none)'}\n`);
      const headless = await runStreaming(process.execPath, cmd, {
        timeoutMs: scenarioCfg.timeoutMs ?? timeout,
        label: 'dsh headless',
        cwd: workspace,
        env: isolatedEnv,
        onStdoutLine: (line) => {
          fs.writeSync(eventsFile, `${line}\n`);
          const event = parseJsonLine(line);
          if (event?.type === 'session') result.headless.sessionId = event.sessionId ?? event.session?.id ?? result.headless.sessionId;
          if (event?.type === 'final') {
            result.headless.finalReason = event.reason?.kind ?? null;
            result.headless.answer = typeof event.text === 'string' ? event.text : event.answer ?? null;
            const sid = event.sessionId ?? event.sessionId?.id ?? null;
            if (sid) result.headless.sessionId = result.headless.sessionId ?? sid;
          }
        },
        onStderrChunk: (d) => fs.writeSync(stderrFile, d),
      });
      fs.closeSync(eventsFile);
      fs.closeSync(stderrFile);
      result.headless.exitCode = headless.code;
      result.headless.timedOut = headless.timedOut;
      result.headless.completed = headless.code === 0 && result.headless.finalReason === 'completed';

      // ---- 采集：会话记录 / 插件观测日志 / guard 操作者日志 ----------------
      result.sessionLog = captureSessionLog(dshHome, result.headless.sessionId, outDir);
      result.streamLog = captureOptional(
        path.join(homeDir, '.dsh', 'logs', 'tool-ledger-guard-stream.log'),
        path.join(outDir, 'tool-ledger-guard-stream.log'),
      );
      result.guardLog = captureOptional(
        path.join(homeDir, '.dsh', 'logs', 'tool-ledger-guard.log'),
        path.join(outDir, 'tool-ledger-guard.log'),
      );
      result.sessionLegal = analyzeSessionLegality(result.sessionLog?.copied);

      // ---- 会话恢复 leg：--session-id 真实重启/恢复 ------------------------
      // spec「会话恢复与分叉」：已有会话（含合成调用的会话）必须能被真实 DSH
      // 重新装载并继续。恢复请求必须携带先前的工具结果、不产生新的恢复调用、
      // guard 操作者日志无新增 fallback 行。仅在 completed 会话的 enabled 臂跑。
      if (scenarioCfg.resumeLeg && arm === 'enabled' && result.headless.sessionId && result.headless.completed) {
        result.resume = await runResumeLeg({
          dshDir,
          dshHome,
          profile: 'testbed',
          workspace,
          env: isolatedEnv,
          outDir,
          modelDir: path.join(outDir, 'model'),
          sessionId: result.headless.sessionId,
          sessionFileBefore: result.sessionLog?.copied ?? null,
          guardLogSource: result.guardLog?.source ?? null,
          timeoutMs: scenarioCfg.timeoutMs ?? timeout,
          scenario: scenario,
        });
        // 恢复后重采会话（日志已追加一段）与 guard 日志，三路径校验覆盖合并日志。
        result.sessionLog = captureSessionLog(dshHome, result.headless.sessionId, outDir);
        result.guardLog = captureOptional(
          path.join(homeDir, '.dsh', 'logs', 'tool-ledger-guard.log'),
          path.join(outDir, 'tool-ledger-guard.log'),
        );
        result.sessionLegal = analyzeSessionLegality(result.sessionLog?.copied);
      }

      // ---- 分析 ------------------------------------------------------------
      result.finalRequest = analyzeRequests(path.join(outDir, 'model'));
      result.analysis = analyzeArm(result, fixturePath);
    } finally {
      if (gateway) await stopFakeGateway(gateway);
      await stopFakeModel(model);
    }
  } catch (error) {
    result.error = String(error?.stack ?? error);
  }
  return result;
}

// ---------------------------------------------------------------- 会话恢复 leg

const RESUME_TASK = 'Resume smoke task: do not call any tool; close this turn per the completion protocol.';

/**
 * 真实恢复 leg：同一隔离 home/profile 里以 `--session-id` 重新装载既有会话
 * （真实 DSH 的会话重启+恢复入口）并完成一个轻任务。断言面：
 *   completed        — 重新装载成功且回合正常收口；
 *   priorResults     — 恢复请求仍携带先前已结算的工具结果（重启不丢结果）；
 *   newRecoveryCalls — 恢复段零新增恢复调用（无重复注入）；
 *   guardFallbackDelta — guard 操作者日志零新增 fallback 行。
 */
async function runResumeLeg({ dshDir, dshHome, profile, workspace, env, outDir, modelDir, sessionId, sessionFileBefore, guardLogSource, timeoutMs, scenario }) {
  const resume = {
    task: RESUME_TASK,
    exitCode: null,
    completed: false,
    finalReason: null,
    answerChars: 0,
    priorResults: [],
    newRecoveryCalls: null,
    guardFallbackDelta: null,
    requestFile: null,
    timedOut: false,
  };
  const guardBefore = countGuardFallbackLines(guardLogSource);
  const recoveryBefore = countRecoveryCalls(sessionFileBefore);
  const settledBefore = settledCallIdsOf(sessionFileBefore);
  const eventsFile = fs.openSync(path.join(outDir, 'resume-events.jsonl'), 'w');
  const stderrFile = fs.openSync(path.join(outDir, 'resume-stderr.log'), 'w');
  const cmd = [path.join(dshDir, 'lib', 'bin.js'), '--profile', profile, '--json', '--session-id', sessionId, RESUME_TASK];
  fs.writeFileSync(path.join(outDir, 'resume-cmd.txt'), `cwd=${workspace}\n$ node ${cmd.join(' ')}\nscenario=${scenario}\n`);
  const headless = await runStreaming(process.execPath, cmd, {
    timeoutMs,
    label: 'dsh headless resume',
    cwd: workspace,
    env,
    onStdoutLine: (line) => {
      fs.writeSync(eventsFile, `${line}\n`);
      const event = parseJsonLine(line);
      if (event?.type === 'final') {
        resume.finalReason = event.reason?.kind ?? null;
        resume.answerChars = typeof event.text === 'string' ? event.text.length : 0;
      }
    },
    onStderrChunk: (d) => fs.writeSync(stderrFile, d),
  });
  fs.closeSync(eventsFile);
  fs.closeSync(stderrFile);
  resume.exitCode = headless.code;
  resume.timedOut = headless.timedOut;
  resume.completed = headless.code === 0 && resume.finalReason === 'completed';
  const modelAfter = analyzeRequests(modelDir);
  resume.requestFile = modelAfter.final?.file ?? null;
  resume.priorResults = visibleToolResultsIn(modelAfter.final?.body, settledBefore);
  const sessionAfter = captureSessionLog(dshHome, sessionId, outDir);
  resume.newRecoveryCalls = countRecoveryCalls(sessionAfter?.copied) - recoveryBefore;
  resume.guardFallbackDelta = countGuardFallbackLines(guardLogSource) - guardBefore;
  return resume;
}

// ---------------------------------------------------------------- 假模型管理

async function startFakeModel({ outDir, fixturePath, timeoutMs, extraArgs }) {
  fs.mkdirSync(outDir, { recursive: true });
  const logPath = path.join(outDir, 'fake-model.log');
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const child = spawn(process.execPath, [path.join(HERE, 'fake-model.mjs'), '--port', '0', '--out', outDir, '--fixture', fixturePath, ...(extraArgs ?? [])], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(logStream, { end: false });
  child.stderr.pipe(logStream, { end: false });
  const startedAt = Date.now();
  const info = await new Promise((resolve, reject) => {
    const onData = (d) => {
      for (const line of d.toString().split(/\r?\n/)) {
        const event = parseJsonLine(line);
        if (event?.event === 'listen') {
          cleanup();
          resolve(event);
          return;
        }
      }
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`fake-model exited early (code=${code}); log: ${logPath}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      child.off('close', onExit);
    };
    const timer = setTimeout(() => {
      cleanup();
      child.kill();
      reject(new Error(`fake-model did not report listen within ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', onExit);
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    if (Date.now() - startedAt > timeoutMs) {
      cleanup();
      reject(new Error('fake-model start timeout'));
    }
  });
  return { child, pid: child.pid, port: info.port, url: info.url, logPath };
}

async function stopFakeModel(model) {
  if (!model?.child) return;
  const child = model.child;
  await new Promise((resolve) => {
    child.once('close', resolve);
    child.kill();
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }, 3000);
  });
}

/** 假网关启动：listen 握手与假模型同构（windowsHide、回环随机口）。 */
async function startFakeGateway({ outDir, upstreamUrl, fault, faultSeq, duplicateTimes, truncateChars, timeoutMs }) {
  fs.mkdirSync(outDir, { recursive: true });
  const logPath = path.join(outDir, 'fake-gateway.log');
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const args = Array.isArray(faultSeq) && faultSeq.length > 0
    ? [path.join(HERE, 'fake-gateway.mjs'), '--port', '0', '--out', outDir, '--upstream', upstreamUrl, '--fault-seq', faultSeq.join(',')]
    : [path.join(HERE, 'fake-gateway.mjs'), '--port', '0', '--out', outDir, '--upstream', upstreamUrl, '--fault', fault];
  if (Number.isFinite(truncateChars)) args.push('--truncate-chars', String(truncateChars));
  if (Number.isInteger(duplicateTimes) && duplicateTimes >= 2) args.push('--duplicate-times', String(duplicateTimes));
  const child = spawn(process.execPath, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(logStream, { end: false });
  child.stderr.pipe(logStream, { end: false });
  const info = await new Promise((resolve, reject) => {
    const onData = (d) => {
      for (const line of d.toString().split(/\r?\n/)) {
        const event = parseJsonLine(line);
        if (event?.event === 'listen') {
          cleanup();
          resolve(event);
          return;
        }
      }
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`fake-gateway exited early (code=${code}); log: ${logPath}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      child.off('close', onExit);
    };
    const timer = setTimeout(() => {
      cleanup();
      child.kill();
      reject(new Error(`fake-gateway did not report listen within ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', onExit);
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
  });
  return { child, pid: child.pid, port: info.port, url: info.url, outDir, logPath };
}

async function stopFakeGateway(gateway) {
  if (!gateway?.child) return;
  const child = gateway.child;
  await new Promise((resolve) => {
    child.once('close', resolve);
    child.kill();
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }, 3000);
  });
}

// ---------------------------------------------------------------- profile

const PROFILE_PKG = {
  name: 'dsh-profile-testbed',
  private: true,
  dependencies: {},
  dsh: {
    profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
      patchReload: 'startup',
    },
  },
};

const PROFILE_WORKSPACE = ['packages:', '  - .', 'nodeLinker: hoisted', 'autoInstallPeers: false', ''].join('\n');

/**
 * 隔离 profile：包结构克隆自随版 headless 模板（同样的 bundles 与 workspace
 * 形状），patch 层写入本测试台的假模型 provider 与默认模型路由；插件行由
 * `dsh plugin add` 把 bundle patch 的 insert 合并进来。
 */
function writeProfile(profileDir, { port }) {
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify(PROFILE_PKG, null, 2)}\n`);
  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), PROFILE_WORKSPACE);
  const patch = [
    '# testbed isolated profile patch — generated by tools/testbed/run.mjs.',
    '# Model provider is a localhost-only fake (fake-model.mjs); no external',
    '# traffic exists because the only provider route points at 127.0.0.1.',
    '- id: llm-pi-ai',
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    '  config:',
    '    providers:',
    '      testbed-fake:',
    '        displayName: Testbed Fake',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${port}/v1`,
    '        headers:',
    '          Authorization: Bearer testbed-local',
    '        models:',
    '          - id: testbed-1',
    '            name: Testbed 1',
    '            contextWindow: 1000000',
    '            maxTokens: 16384',
    '            input: [text]',
    '- id: agent-default-model',
    '  config:',
    '    provider: testbed-fake',
    '    model: testbed-1',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch);
}

// ---------------------------------------------------------------- 采集与分析

function parseJsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** 在隔离 home 里定位会话日志（.jsonl.zstd 帧 / .jsonl 明文）并解码拷进 out/。 */
function captureSessionLog(dshHome, sessionId, outDir) {
  const hits = [];
  walk(dshHome, (file) => {
    const name = path.basename(file);
    if (!name.endsWith('.jsonl.zstd') && !name.endsWith('.jsonl')) return;
    if (sessionId && !file.includes(sessionId)) return;
    hits.push(file);
  });
  if (hits.length === 0) return null;
  const candidates = hits.length;
  const src = hits.sort().pop();
  const dest = path.join(outDir, `session-${sessionId ?? path.basename(src).replace(/\.zstd$/, '')}.jsonl`);
  fs.writeFileSync(dest, decodeSessionLog(src));
  // present 语义对齐 captureOptional：走到这里说明会话文件已捕获并解码落盘。
  return { present: true, source: src, copied: dest, compressed: src.endsWith('.zstd'), candidates };
}

/**
 * 会话存储是「独立 zstd 帧的拼接：一帧 header 行 + 每个 append 批次一帧」
 * （Node 内置 Zstandard API 默认级别写出）。按 magic number 切帧，逐帧
 * zstdDecompressSync 后按字节拼接，得到原始 JSONL 明文。
 */
function decodeSessionLog(file) {
  const bytes = fs.readFileSync(file);
  if (!file.endsWith('.zstd')) return bytes.toString('utf8');
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]); // 0xFD2FB528 little-endian
  const starts = [];
  for (let i = 0; i <= bytes.length - 4; i++) {
    if (bytes[i] === MAGIC[0] && bytes[i + 1] === MAGIC[1] && bytes[i + 2] === MAGIC[2] && bytes[i + 3] === MAGIC[3]) starts.push(i);
  }
  const parts = [];
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : bytes.length;
    parts.push(zlib.zstdDecompressSync(bytes.subarray(starts[k], end)));
  }
  return Buffer.concat(parts).toString('utf8');
}

function walk(root, visit) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walk(full, visit);
    else if (entry.isFile()) visit(full);
  }
}

function captureOptional(src, dest) {
  if (!fs.existsSync(src)) return { present: false, expectedAt: src };
  fs.copyFileSync(src, dest);
  return { present: true, source: src, copied: dest };
}

// ---------------------------------------------------------------- 会话三路径

/** 解码捕获的会话 JSONL：首行 header + 其余事件（重排 seq）。 */
function parseSessionLogLines(sessionFile) {
  const lines = fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const parsed = lines.map((l) => parseJsonLine(l)).filter(Boolean);
  if (parsed.length === 0 || parsed[0]?.type !== 'session') return null;
  return { header: parsed[0], events: parsed.slice(1).map((e, i) => ({ ...e, seq: i })) };
}

/**
 * 真实存储三路径（全部由 vendored @deepseek-ai/dsh-session 执行，零重实现）：
 *   restart — 完整日志过真实装载校验（checkSessionLog）；
 *   resume  — 在最后一个 tool/result 后截断（模拟中断在开回合内），
 *             套真实 interruptedTurnClosers 后再过校验；
 *   fork    — 同一截点生成真实 buildForkSeed，子会话头 isSeeded 过校验。
 * 另记 poisonedUserChannel：user/message 通道里 role != "user" 的事件数
 * （节点 1 停用静默补回后必须恒为 0——tool 角色消息进用户通道即旧病灶）。
 */
function analyzeSessionLegality(sessionFile) {
  const out = { checked: false, restart: null, resume: null, fork: null, poisonedUserChannel: null, cutIndex: null, closerTypes: [], forkSeedEvents: null, error: null };
  if (!sessionFile || !fs.existsSync(sessionFile)) return out;
  try {
    const parsed = parseSessionLogLines(sessionFile);
    if (!parsed) {
      out.error = 'first line is not a session header';
      return out;
    }
    const { header, events } = parsed;
    out.checked = true;
    try {
      dshSession.checkSessionLog(header.id, header, events, undefined, 'snapshot');
      out.restart = 'ok';
    } catch (error) {
      out.restart = `threw: ${String(error?.message ?? error).slice(0, 200)}`;
    }
    const bad = events.filter((e) => e.type === 'user/message' && e.data?.role !== 'user');
    out.poisonedUserChannel = bad.length === 0 ? 'clean' : bad.map((e) => String(e.data?.role)).join(',');
    let lastResultIdx = -1;
    events.forEach((e, i) => {
      if (e.type === 'tool/result') lastResultIdx = i;
    });
    const cut = lastResultIdx >= 0 ? lastResultIdx + 1 : events.length;
    out.cutIndex = cut;
    const tail = events.slice(0, cut);
    const closers = dshSession.interruptedTurnClosers(tail);
    out.closerTypes = closers.map((c) => c.type);
    try {
      dshSession.checkSessionLog(header.id, header, [...tail, ...closers], undefined, 'snapshot');
      out.resume = `ok (tail ${tail.length} events + ${closers.length} closer(s))`;
    } catch (error) {
      out.resume = `threw: ${String(error?.message ?? error).slice(0, 200)}`;
    }
    const forkCut = cut - 1;
    const seed = dshSession.buildForkSeed(events, forkCut);
    out.forkSeedEvents = seed.length;
    try {
      const childHeader = dshSession.buildSessionHeader('testbed-fork-child', { isSeeded: true });
      dshSession.checkSessionLog('testbed-fork-child', childHeader, seed, forkCut + 1, 'snapshot');
      out.fork = `ok (seed ${seed.length} events, cut ${forkCut})`;
    } catch (error) {
      out.fork = `threw: ${String(error?.message ?? error).slice(0, 200)}`;
    }
  } catch (error) {
    out.error = String(error?.stack ?? error).slice(0, 400);
  }
  return out;
}

/** 会话里已结算（结果非空）的 call id 列表——恢复 leg 的「结果不丢」对照面。 */
function settledCallIdsOf(sessionFile) {
  if (!sessionFile || !fs.existsSync(sessionFile)) return [];
  const calls = new Map();
  const results = new Map();
  for (const line of fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (!event) continue;
    if (event.type === 'tool/call' && typeof event.data?.callId === 'string') calls.set(event.data.callId, true);
    else if (event.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId ?? event.data?.message?.tool_call_id;
      if (typeof callId === 'string' && messageTextOf(event.data?.message).trim().length > 0) results.set(callId, true);
    }
  }
  return [...calls.keys()].filter((callId) => results.get(callId) === true);
}

/** 恢复请求体里先前已结算的 call id 是否仍以 role=tool 结果可见。 */
function visibleToolResultsIn(body, callIds) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return callIds.map((callId) => ({
    callId,
    visible: messages.some((m) => m?.role === 'tool' && (m.toolCallId === callId || m.tool_call_id === callId)),
  }));
}

/** 会话日志中恢复调用（tlg-continue- 前缀）的 tool/call 事件数。 */
function countRecoveryCalls(sessionFile) {
  if (!sessionFile || !fs.existsSync(sessionFile)) return 0;
  let count = 0;
  for (const line of fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (event?.type === 'tool/call' && typeof event.data?.callId === 'string' && event.data.callId.startsWith(RECOVERY_CALL_PREFIX)) count += 1;
  }
  return count;
}

/** guard 操作者日志里的 fallback 注入行数（无文件计 0）。 */
function countGuardFallbackLines(file) {
  if (!file || !fs.existsSync(file)) return 0;
  let count = 0;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line.includes('fallback: injected')) count += 1;
  }
  return count;
}

/** 从假模型采集目录读出请求清单与最终 agent 请求（标题等旁路请求不算）。 */
function analyzeRequests(modelDir) {
  const index = [];
  const indexFile = path.join(modelDir, 'requests.jsonl');
  if (fs.existsSync(indexFile)) {
    for (const line of fs.readFileSync(indexFile, 'utf8').split(/\r?\n/)) {
      const event = parseJsonLine(line);
      if (event) index.push(event);
    }
  }
  const requestFiles = fs.readdirSync(modelDir).filter((f) => /^req-\d+-request\.json$/.test(f)).sort();
  // 最终模型可见请求 = 最后一条 agent 请求（工具调用或收尾轮）；标题等旁路
  // 请求排除在 A/B 分析之外，只作 informational。
  const lastAgent = [...index].reverse().find((entry) => entry.kind === 'agent');
  let final = null;
  if (lastAgent) {
    const file = path.join(modelDir, `req-${String(lastAgent.n).padStart(3, '0')}-request.json`);
    final = { file, index: lastAgent.n, body: readJsonSafe(file), kind: 'agent' };
  } else if (requestFiles.length > 0) {
    const lastFile = requestFiles[requestFiles.length - 1];
    final = { file: path.join(modelDir, lastFile), index: requestFiles.length - 1, body: readJsonSafe(path.join(modelDir, lastFile)), kind: 'last-file-fallback' };
  }
  return { index, count: requestFiles.length, final };
}

const RECEIPT_MARKERS = [
  { id: 'receipt-marker', pattern: /\[tlg-receipt:(call|msg):/ },
  { id: 'receipt-header', pattern: /\[tool-ledger-guard\] settlement receipt/ },
];

function scanMessages(body, label) {
  const hits = [];
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  messages.forEach((message, index) => {
    const text = messageTextOf(message);
    const found = [];
    for (const marker of RECEIPT_MARKERS) if (marker.pattern.test(text)) found.push(marker.id);
    if (text.includes('[tlg-declaration-notice]')) found.push('declaration-notice');
    if (/\[tool-ledger-guard\] replayed:/.test(text)) found.push('replay-banner');
    if (found.length > 0) hits.push({ index, role: message.role, markers: found, excerpt: excerptAround(text, found) });
  });
  return { where: label, hits, any: hits.length > 0 };
}

function messageTextOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n');
  return '';
}

function excerptAround(text, markers) {
  const marker = markers[0];
  const re = marker === 'declaration-notice' ? /\[tlg-declaration-notice\]/ : RECEIPT_MARKERS.find((m) => m.id === marker).pattern;
  const at = text.search(re);
  if (at < 0) return text.slice(0, 200);
  return text.slice(Math.max(0, at - 120), at + 240);
}

/** 一臂的结构化观察：注入差异 + 会话证据。 */
function analyzeArm(result, fixturePath) {
  const finalScan = result.finalRequest?.final?.body ? scanMessages(result.finalRequest.final.body, 'final-request') : null;
  const allRequestsScan = [];
  if (result.finalRequest) {
    const modelDir = path.dirname(result.finalRequest.final?.file ?? '');
    if (modelDir) {
      for (const file of fs.readdirSync(modelDir).filter((f) => /^req-\d+-request\.json$/.test(f)).sort()) {
        const body = readJsonSafe(path.join(modelDir, file));
        if (body) allRequestsScan.push(scanMessages(body, path.basename(file)));
      }
    }
  }
  const receiptHits = (finalScan?.hits ?? []).filter((hit) => hit.markers.some((m) => m.startsWith('receipt-')));
  const receiptInFinalRequest = receiptHits.length > 0;
  // 假警闭环证明：回执点名的每个条目（call 或 msg）本就已出现在最终请求里。
  const namedItemsVisible = receiptHits.length > 0
    ? proofReceiptItemsVisible(result.finalRequest.final.body, receiptHits)
    : [];
  const allNamedVisible = namedItemsVisible.length > 0 && namedItemsVisible.every((item) => item.visible);
  const sessionProof = analyzeSessionLog(result.sessionLog?.copied, result.finalRequest?.final?.body, fixturePath);
  return {
    receiptInFinalRequest,
    receiptItems: namedItemsVisible,
    falseAlarmVerdict: receiptInFinalRequest
      ? (allNamedVisible && sessionProof.roundTripped
        ? 'false alarm: every receipt-named item is present in the final request and the healthy round settled'
        : 'receipt present; visibility proof incomplete (see receiptItems/sessionProof)')
      : (sessionProof.roundTripped ? 'no receipt — quiet healthy round' : 'no receipt; session round unproven'),
    pluginInjectionsFinal: finalScan?.hits ?? [],
    scansAllRequests: allRequestsScan.map((scan) => ({ where: scan.where, any: scan.any, hits: scan.hits })),
    sessionProof,
  };
}

/**
 * 回执条目可见性：从回执文本收割 [tlg-receipt:msg:<id>] / [tlg-receipt:call:<id>]
 * 标记，在最终请求的消息里逐条核对——call 按 toolCallId 命中 role=tool 消息；
 * msg 的内部 id 不随线上请求外发，按回执引用的正文片段在「非回执消息」里找
 * 同文（回执自己会引用正文，必须排除，否则平凡命中）。
 */
function proofReceiptItemsVisible(finalBody, receiptHits) {
  const messages = Array.isArray(finalBody?.messages) ? finalBody.messages : [];
  const receiptIndexes = new Set(receiptHits.map((hit) => hit.index));
  const named = new Map(); // id -> { kind, index(首个引用它的回执行) }
  for (const hit of receiptHits) {
    const text = messageTextOf(messages[hit.index] ?? {});
    for (const match of text.matchAll(/\[tlg-receipt:(call|msg):([^\]]+)\]/g)) {
      if (!named.has(match[2])) named.set(match[2], { kind: match[1], from: hit.index });
    }
  }
  const out = [];
  for (const [id, item] of named) {
    let visible = false;
    let how = null;
    if (item.kind === 'call') {
      const hit = messages.find((m) => m?.role === 'tool' && (m.toolCallId === id || m.tool_call_id === id));
      visible = Boolean(hit);
      how = hit ? 'tool-role message with matching toolCallId' : null;
    } else {
      // 回执行格式：- user message <id> | delivered <iso> | body: <正文>
      const receiptText = messageTextOf(messages[item.from] ?? {});
      const line = receiptText.split('\n').find((l) => l.includes(`[tlg-receipt:msg:${id}]`)) ?? '';
      const at = line.indexOf('| body: ');
      if (at >= 0) {
        const body = line.slice(at + 8).replace(/ ⏎ /g, '\n').trim();
        const probe = body.slice(0, Math.min(60, body.length));
        const idx = messages.findIndex((m, i) => !receiptIndexes.has(i) && messageTextOf(m).includes(probe));
        visible = idx >= 0;
        how = visible ? `receipt-quoted body found verbatim in final request message #${idx}` : null;
      }
    }
    out.push({ kind: item.kind, id, visible, how });
  }
  return out;
}

/**
 * 会话证据：健康回合是否真实闭环（tool/call + 带非空结果的 tool/result），
 * 且最终请求本就带着该结果（role=tool 且 toolCallId 命中）——两者同时成立时，
 * 「结果缺失」类回执即为假警。
 */
function analyzeSessionLog(sessionFile, finalBody, fixturePath) {
  const proof = {
    sessionFile,
    roundTripped: false,
    toolCalls: 0,
    toolResults: 0,
    settledCallIds: [],
    resultBodiesNonEmpty: 0,
    visibleInFinalRequest: [],
    verdict: 'unavailable',
  };
  if (!sessionFile || !fs.existsSync(sessionFile)) return proof;
  const calls = new Map();
  const results = new Map();
  for (const line of fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (!event) continue;
    if (event.type === 'tool/call' && typeof event.data?.callId === 'string') {
      calls.set(event.data.callId, { name: event.data.name, arguments: event.data.arguments });
    } else if (event.type === 'tool/result') {
      const message = event.data?.message;
      const callId = message?.toolCallId ?? message?.tool_call_id;
      if (typeof callId === 'string') {
        const text = messageTextOf(message);
        results.set(callId, { nonEmpty: text.trim().length > 0, chars: text.length });
      }
    }
  }
  proof.toolCalls = calls.size;
  proof.toolResults = results.size;
  for (const [callId, call] of calls) {
    const settle = results.get(callId);
    if (settle?.nonEmpty) {
      proof.settledCallIds.push(callId);
      proof.resultBodiesNonEmpty += 1;
      proof.toolName = call.name;
    }
  }
  proof.roundTripped = proof.settledCallIds.length > 0;

  const messages = Array.isArray(finalBody?.messages) ? finalBody.messages : [];
  for (const callId of proof.settledCallIds) {
    const hit = messages.find((m) => m?.role === 'tool' && (m.toolCallId === callId || m.tool_call_id === callId));
    proof.visibleInFinalRequest.push({ callId, visible: Boolean(hit), role: hit?.role ?? null });
  }
  const allVisible = proof.settledCallIds.length > 0 && proof.visibleInFinalRequest.every((v) => v.visible);
  const fixtureArgSeen = [...calls.values()].some((call) => typeof call.arguments === 'string' && call.arguments.includes(path.basename(fixturePath)));
  proof.fixtureRead = fixtureArgSeen;
  proof.verdict = proof.roundTripped && allVisible ? 'settled-and-visible — any missing-result receipt here is a false alarm' : proof.roundTripped ? 'settled but final request lacks the result (real gap?)' : 'no settled round in session log';
  return proof;
}

// ---------------------------------------------------------------- 证据与断言

function pad3(n) {
  return String(n).padStart(3, '0');
}

function readTextSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function tailLines(text, n) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  return lines.slice(-n);
}

function splitSseFrames(rawText) {
  return String(rawText ?? '').split('\n\n').map((f) => f.trim()).filter((f) => f.length > 0);
}

function frameDataOf(frameText) {
  for (const line of String(frameText ?? '').split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') return { done: true };
    try {
      const obj = JSON.parse(payload);
      const choice = obj?.choices?.[0] ?? {};
      return { obj, delta: choice.delta ?? {}, finish: choice.finish_reason ?? null };
    } catch {
      return {};
    }
  }
  return {};
}

/** SSE 帧列表的形状信息：正文串、正文字符数、工具调用帧、finish、[DONE]。 */
function sseInfo(frames) {
  const info = { frameCount: frames.length, content: '', contentChars: 0, hasToolCalls: false, finish: null, hasDone: false };
  for (const f of frames) {
    const data = frameDataOf(f);
    if (data.done) {
      info.hasDone = true;
      continue;
    }
    const text = typeof data.delta?.content === 'string' ? data.delta.content : '';
    if (text) {
      info.content += text;
      info.contentChars += text.length;
    }
    if (Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0) info.hasToolCalls = true;
    if (data.finish) info.finish = data.finish;
  }
  return info;
}

/** 交付/原始 SSE 文本里的工具调用清单：按 delta.index 装配 id/name/arguments。 */
function toolCallsOf(text) {
  const calls = new Map();
  for (const f of splitSseFrames(text)) {
    const data = frameDataOf(f);
    for (const tc of Array.isArray(data.delta?.tool_calls) ? data.delta.tool_calls : []) {
      const idx = typeof tc.index === 'number' ? tc.index : 0;
      const cur = calls.get(idx) ?? { id: null, name: null, args: '' };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name = tc.function.name;
      if (typeof tc.function?.arguments === 'string') cur.args += tc.function.arguments;
      calls.set(idx, cur);
    }
  }
  return [...calls.entries()].map(([index, c]) => ({ index, ...c }));
}

/** 会话记录事实：tool/call 与 tool/result 事件计数、非空结果数与总字符。 */
function sessionFacts(result) {
  const file = result.sessionLog?.copied;
  const facts = { sessionFile: file ?? null, sessionLogPresent: Boolean(result.sessionLog?.present), toolCallCount: 0, toolResultCount: 0, nonEmptyResults: 0, resultChars: 0, callsByName: {}, recoveryCallIds: [], assistantMessages: [] };
  if (!file || !fs.existsSync(file)) return facts;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (!event) continue;
    if (event.type === 'tool/call') {
      facts.toolCallCount += 1;
      const name = typeof event.data?.name === 'string' ? event.data.name : '(unknown)';
      facts.callsByName[name] = (facts.callsByName[name] ?? 0) + 1;
      if (typeof event.data?.callId === 'string' && event.data.callId.startsWith(RECOVERY_CALL_PREFIX)) facts.recoveryCallIds.push(event.data.callId);
    } else if (event.type === 'tool/result') {
      const message = event.data?.message;
      const text = messageTextOf(message);
      facts.toolResultCount += 1;
      facts.resultChars += text.length;
      if (text.trim().length > 0) facts.nonEmptyResults += 1;
    } else if (event.type === 'assistant/message') {
      const message = event.data?.message;
      const text = messageTextOf(message);
      const toolCallIds = (Array.isArray(message?.content) ? message.content : []).filter((part) => part?.type === 'tool-call').map((part) => part.id).filter(Boolean);
      facts.assistantMessages.push({ seq: typeof event.seq === 'number' ? event.seq : null, textChars: text.length, textHead: text.slice(0, 60), toolCallIds });
    }
  }
  return facts;
}

/** guard 操作者日志（logger-less 宿主的文件兜底，JSONL）事实。 */
function operatorLogFacts(result) {
  const file = result.guardLog?.copied;
  const facts = { present: Boolean(result.guardLog?.present), path: file ?? null, lines: 0, fallbackInjected: 0, budgetExhausted: 0, injectedCallIds: [], other: [] };
  if (!file || !fs.existsSync(file)) return facts;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    facts.lines += 1;
    const rec = parseJsonLine(line);
    const message = typeof rec?.message === 'string' ? rec.message : line;
    if (message.includes('fallback: injected')) {
      facts.fallbackInjected += 1;
      const match = message.match(/tlg-continue-[\w-]+/);
      if (match) facts.injectedCallIds.push(match[0]);
    } else if (message.includes('fallback budget exhausted')) {
      facts.budgetExhausted += 1;
    } else {
      facts.other.push(message.slice(0, 120));
    }
  }
  return facts;
}

/** 插件观测日志（五沉默分类 JSONL）事实。 */
function streamLogFacts(result) {
  const file = result.streamLog?.copied;
  const facts = { present: Boolean(result.streamLog?.present), classes: [], records: [] };
  if (!file || !fs.existsSync(file)) return facts;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const rec = parseJsonLine(line);
    if (!rec) continue;
    facts.records.push({ class: rec.class ?? null, finish: rec.finish ?? null, end: rec.end ?? null, turn: rec.turn ?? null, toolCallChunks: rec.toolCallChunks ?? null, textChunks: rec.textChunks ?? null });
    if (typeof rec.class === 'string') facts.classes.push(rec.class);
  }
  return facts;
}

/** headless NDJSON 事件事实：操作者可见信号的另一面（进程级）。 */
function eventsFacts(result) {
  const facts = { lines: 0, hasToolCallEvent: false, hasToolResultEvent: false, turnEndReason: null, finalReason: null, finalTextChars: 0, statusPhases: [], toolCallEvents: [] };
  const file = path.join(result.dirs.outDir, 'headless-events.jsonl');
  if (!fs.existsSync(file)) return facts;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (!event) continue;
    facts.lines += 1;
    if (event.type === 'tool_call') {
      facts.hasToolCallEvent = true;
      facts.toolCallEvents.push({ callId: typeof event.callId === 'string' ? event.callId : null, tool: typeof event.tool === 'string' ? event.tool : null });
    }
    if (event.type === 'tool_result') facts.hasToolResultEvent = true;
    if (event.type === 'status' && event.phase === 'turn_end') facts.turnEndReason = event.reason?.kind ?? null;
    if (event.type === 'final') {
      facts.finalReason = event.reason?.kind ?? null;
      facts.finalTextChars = typeof event.text === 'string' ? event.text.length : 0;
    }
  }
  return facts;
}

/** 网关两端留痕：每个 agent 请求/响应的 DSH 侧与模型侧字节与结构化 diff。 */
function gatewayEvidence(dir) {
  const index = [];
  const indexFile = path.join(dir, 'gw-requests.jsonl');
  if (fs.existsSync(indexFile)) {
    for (const line of fs.readFileSync(indexFile, 'utf8').split(/\r?\n/)) {
      const event = parseJsonLine(line);
      if (event) index.push(event);
    }
  }
  const agentResponses = [];
  for (const entry of index.filter((e) => e.kind === 'agent')) {
    const rawText = readTextSafe(path.join(dir, `gw-resp-${pad3(entry.n)}-model-raw.txt`));
    const outText = readTextSafe(path.join(dir, `gw-resp-${pad3(entry.n)}-dsh-out.txt`));
    agentResponses.push({
      n: entry.n,
      entry,
      rawText,
      outText,
      rawInfo: sseInfo(splitSseFrames(rawText)),
      outInfo: sseInfo(splitSseFrames(outText)),
      dshSent: readJsonSafe(path.join(dir, `gw-req-${pad3(entry.n)}-dsh-sent.json`)),
      forwarded: readJsonSafe(path.join(dir, `gw-req-${pad3(entry.n)}-forwarded.json`)),
      diff: readJsonSafe(path.join(dir, `gw-diff-${pad3(entry.n)}.json`)),
    });
  }
  return { dir, index, agentAttempts: index.filter((e) => e.kind === 'agent').length, agentResponses };
}

/** 三面证据汇总：model-visible（网关留痕）、session（DSH 记录）、operator。 */
function buildEvidence(result) {
  return {
    arm: result.arm,
    model: {
      dir: result.dirs.modelDir,
      requestCount: result.finalRequest?.count ?? 0,
      finalBody: result.finalRequest?.final?.body ?? null,
    },
    gateway: result.gateway ? gatewayEvidence(result.gateway.dir) : null,
    session: sessionFacts(result),
    sessionLegal: result.sessionLegal ?? null,
    resume: result.resume ?? null,
    operator: {
      exitCode: result.headless.exitCode,
      timedOut: Boolean(result.headless.timedOut),
      completed: result.headless.completed,
      finalReason: result.headless.finalReason,
      answer: result.headless.answer,
      events: eventsFacts(result),
      stderrTail: tailLines(readTextSafe(path.join(result.dirs.outDir, 'headless-stderr.log')), 12),
      streamLog: streamLogFacts(result),
      guardLog: operatorLogFacts(result),
      installExitCode: result.install?.exitCode ?? null,
      receiptInFinalRequest: result.analysis?.receiptInFinalRequest ?? null,
    },
  };
}

/** 断言求值：check 抛错按失败计，绝不让断言异常冒泡成测试台崩溃。 */
function evaluateAssertions(scenarioCfg, ev) {
  if (!scenarioCfg.assertions) return null;
  return scenarioCfg.assertions.map((a) => {
    let check;
    try {
      check = a.check(ev);
    } catch (error) {
      check = { pass: false, observed: { assertionError: String(error?.message ?? error) } };
    }
    return { id: a.id, scope: a.scope, expect: a.expect, pass: check?.pass === true, observed: check?.observed ?? null };
  });
}

main().catch((error) => {
  fail(String(error?.stack ?? error));
});
