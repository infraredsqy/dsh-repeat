import test from 'node:test'
import assert from 'node:assert/strict'
import {
  matchPatternList,
  readLive,
  shouldPruneFinishChunk,
  wrapStreamForThinkingPrune,
} from '../lib/prune.js'

async function* streamOf(chunks) {
  for (const chunk of chunks) yield chunk
}

async function collect(iter) {
  const out = []
  for await (const item of iter) out.push(item)
  return out
}

const makeFinish = ({ provider = 'my-gateway', model = 'glm-test', api = 'anthropic-messages', blocks = [{ type: 'reasoning', thinkingSignature: 'sig' }, { type: 'tool-call' }] } = {}) => ({
  type: 'finish',
  reason: { kind: 'tool-calls' },
  replayState: {
    response: { kind: 'pi-ai', version: 2, api, provider, model, stopReason: 'toolUse' },
    blocks,
  },
})

test('strips replayState on finish when reasoning block is present without mutating original chunk', async () => {
  const reasoningDelta = { type: 'reasoning-delta', index: 0, text: 'thinking...' }
  const textDelta = { type: 'text-delta', index: 1, text: 'calling tool' }
  const finish = makeFinish()
  const originalReplay = finish.replayState
  const pruned = []

  const out = await collect(wrapStreamForThinkingPrune(
    streamOf([reasoningDelta, textDelta, finish]),
    { onlyWithThinking: true },
    (response) => pruned.push(response),
  ))

  assert.equal(out.length, 3)
  assert.deepEqual(out[0], reasoningDelta)
  assert.deepEqual(out[1], textDelta)
  assert.deepEqual(out[2].reason, { kind: 'tool-calls' })
  assert.equal('replayState' in out[2], false)
  assert.equal(finish.replayState, originalReplay, 'must not mutate original chunk')
  assert.equal(pruned.length, 1)
  assert.equal(pruned[0].provider, 'my-gateway')
})

test('preserves replayState when onlyWithThinking is true and no reasoning block exists', async () => {
  const finish = makeFinish({ blocks: [{ type: 'text' }, { type: 'tool-call' }] })
  const out = await collect(wrapStreamForThinkingPrune(streamOf([finish]), { onlyWithThinking: true }))
  assert.equal(out[0], finish)
  assert.ok(out[0].replayState)
})

test('strips replayState even without reasoning block when onlyWithThinking is false', async () => {
  const finish = makeFinish({ blocks: [{ type: 'text' }] })
  const out = await collect(wrapStreamForThinkingPrune(streamOf([finish]), { onlyWithThinking: false }))
  assert.equal('replayState' in out[0], false)
})

test('filters by providers and models allowlists (case-insensitive and wildcards)', () => {
  const finish = makeFinish({ provider: 'CorpGW', model: 'glm-5-flash', api: 'openai-completions' })
  assert.equal(shouldPruneFinishChunk(finish, { providers: ['corpgw'], models: ['glm-*'] }), true)
  assert.equal(shouldPruneFinishChunk(finish, { providers: ['other'] }), false)
  assert.equal(shouldPruneFinishChunk(finish, { providers: ['corpgw'], models: ['claude-*'] }), false)
  assert.equal(shouldPruneFinishChunk(finish, { providers: [], models: [] }), true)
})

test('passes through error finish chunks with no replayState untouched', async () => {
  const errFinish = { type: 'finish', reason: { kind: 'error', failure: { code: 'DGS_INCOMPLETE_RETRY', message: 'retry' } } }
  const out = await collect(wrapStreamForThinkingPrune(streamOf([errFinish]), {}))
  assert.equal(out[0], errFinish)
})

test('works cleanly in either order with another llm/stream wrapper', async () => {
  const syntheticWrapper = async function* (inner) {
    let held
    for await (const chunk of inner) {
      if (chunk.type === 'finish') { held = chunk; continue }
      yield chunk
    }
    if (held) yield held
    yield { type: 'block-start', index: 2, blockType: 'tool-call' }
  }
  const finish = makeFinish()
  const outA = await collect(syntheticWrapper(wrapStreamForThinkingPrune(streamOf([finish]), {})))
  const outB = await collect(wrapStreamForThinkingPrune(syntheticWrapper(streamOf([finish])), {}))
  assert.equal('replayState' in outA[0], false)
  assert.equal('replayState' in outB[0], false)
  assert.equal(outA[1].blockType, 'tool-call')
  assert.equal(outB[1].blockType, 'tool-call')
})

test('readLive and matchPatternList edge cases', () => {
  assert.equal(readLive({ get: () => false }, true), false)
  assert.equal(readLive({ get: () => undefined }, true), true)
  assert.equal(readLive(undefined, 'fallback'), 'fallback')
  assert.equal(matchPatternList([], undefined), true)
  assert.equal(matchPatternList(['gw-*'], 'gw-east'), true)
  assert.equal(matchPatternList(['gw-*'], undefined), false)
})
