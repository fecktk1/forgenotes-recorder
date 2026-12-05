import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const RULES = [
  {
    name: 'credential_assignment',
    pattern: /(?:^|[\s*`'"(-])(password|passwd|pwd|passcode|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key)\s*[:=]\s*\S+/i,
  },
  {
    name: 'email_address',
    pattern: /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b|[A-Za-z0-9.-]*\.invalid\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i,
  },
  {
    name: 'supabase_key',
    pattern: /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{8,}\b/,
  },
  {
    name: 'jwt_token',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    name: 'aws_access_key',
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    name: 'github_token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  },
  {
    name: 'private_key_block',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
]

export function scanText(text, filename = '<input>') {
  const findings = []
  const lines = String(text || '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    for (const rule of RULES) {
      if (rule.pattern.test(line)) {
        findings.push({ file: filename, line: i + 1, rule: rule.name })
      }
    }
  }
  return findings
}

export async function scanDirectory(dir) {
  const findings = []
  async function walk(current) {
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch (error) {
      if (error && error.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        const content = await fs.readFile(full, 'utf8')
        const rel = path.relative(dir, full).replace(/\\/g, '/')
        findings.push(...scanText(content, rel))
      }
    }
  }
  await walk(dir)
  return findings
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const storeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'Store')
  const findings = await scanDirectory(storeDir)
  if (findings.length > 0) {
    for (const f of findings) {
      console.error(`Store credential check failed: Store/${f.file}:${f.line} matched ${f.rule}`)
    }
    process.exit(1)
  }
  console.log('store credential check ok')
}
