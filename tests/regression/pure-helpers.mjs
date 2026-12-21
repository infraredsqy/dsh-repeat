// Tier A — pure helper units, no harness.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, check, section } from './harness.mjs'
// ---------------------------------------------------------------------------
// Tier A — pure helpers
// ---------------------------------------------------------------------------

section('Tier A: pure helpers')

check('signatureKey is order-insensitive',
  guard.signatureKey('read', { file_path: '/a', offset: 1 })
    === guard.signatureKey('read', { offset: 1, file_path: '/a' }))

check('signatureKey separates tools and values',
  guard.signatureKey('read', { file_path: '/a' }) !== guard.signatureKey('write', { file_path: '/a' }))

check('wildcardToRegExp anchors and matches',
  guard.wildcardToRegExp('str_replace*').test('str_replace_editor')
    && !guard.wildcardToRegExp('str_replace*').test('xstr_replace_editor')
    && guard.wildcardToRegExp('*_agent').test('wait_agent'))

check('extractTargetPath prefers file_path then path',
  guard.extractTargetPath({ path: '/p', file_path: '/f' }, ['file_path', 'path']) === '/f'
    && guard.extractTargetPath({ path: '/p' }, ['file_path', 'path']) === '/p')

check('previewArguments caps and annotates',
  guard.previewArguments('x'.repeat(50), 10) === `${'x'.repeat(10)}… (+40 more chars)`)

{
  const dir = mkdtempSync(join(tmpdir(), 'dgs-'))
  const file = join(dir, 'f.txt')
  writeFileSync(file, 'alpha\nbeta\n')
  const fp = JSON.parse(guard.fingerprintFileSync(file))
  const line = guard.fingerprintLine(file)
  rmSync(dir, { recursive: true, force: true })
  const expectedMd5 = createHash('md5').update('alpha\nbeta\n').digest('hex')
  check('fingerprintFileSync hashes content', fp.md5 === expectedMd5 && fp.size === 11)
  check('fingerprintLine reports md5/bytes/lines',
    typeof line === 'string' && line.includes(`md5: ${expectedMd5}`) && line.includes('lines: 2'))
  check('fingerprintFileSync of missing file is stable',
    guard.fingerprintFileSync(join(dir, 'gone')) === JSON.stringify({ exists: false }))
}
