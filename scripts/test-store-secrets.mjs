import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanText, scanDirectory } from './check-store-secrets.mjs'

test('scanText flags plaintext credentials, emails, and tokens without echoing values', () => {
  const hits = scanText([
    'Email: qa-tester@company.io',
    'Password: synthetic-password-value',
    'api_key = sk_test_123456',
    'sb_secret_1234567890abcdef',
    '-----BEGIN PRIVATE KEY-----',
  ].join('\n'), 'certification-notes.md')

  const rules = new Set(hits.map((h) => h.rule))
  assert.ok(rules.has('email_address'))
  assert.ok(rules.has('credential_assignment'))
  assert.ok(rules.has('supabase_key'))
  assert.ok(rules.has('private_key_block'))
  for (const hit of hits) {
    assert.deepEqual(Object.keys(hit).sort(), ['file', 'line', 'rule'])
  }
})

test('scanText allows clean Store certification notes and example domains', () => {
  const clean = [
    'Use the dedicated QA test account entered privately in Partner Center.',
    'Dashboard: https://notes.thecontentforge.io',
    'Example placeholder: user@example.com',
  ].join('\n')
  assert.deepEqual(scanText(clean, 'certification-notes.md'), [])
})

test('Store/ directory in this repository contains no plaintext credentials', async () => {
  const storeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'Store')
  const findings = await scanDirectory(storeDir)
  assert.deepEqual(findings, [])
})

test('scanDirectory detects credentials in nested files under a directory', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forgenotes-store-scan-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const sub = path.join(dir, 'nested')
  await fs.mkdir(sub, { recursive: true })
  await fs.writeFile(path.join(sub, 'notes.md'), 'Password: leaked-value\n', 'utf8')
  const findings = await scanDirectory(dir)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].file, 'nested/notes.md')
  assert.equal(findings[0].rule, 'credential_assignment')
})
