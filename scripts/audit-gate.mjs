// Dependency audit gate, run by CI and by the release workflow (npm run audit:gate).
//
// Every advisory npm audit reports fails the gate, at any severity, as `npm audit
// --audit-level=low` did. On top of that:
//   * What ships inside the app (dependencies) must be clean. No exception applies there,
//     with one narrow case: a package among the dependencies that the packaged app leaves
//     out (package.json build.files excludes it, so it is never copied into the app). Its
//     exception must say so (leftOutOfApp: true), and the gate checks build.files against
//     the lockfile itself, every time, so the claim cannot go stale.
//   * A build-time tool (devDependencies) may carry an advisory listed in EXCEPTIONS, and
//     only until its review date. An exception is for an advisory with no patched version
//     to move to; each one says why the build is not exposed. Exceptions are agreed with
//     the maintainer, never added to get a build through.
// A report that cannot be read (no network, npm error) fails the gate too.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const EXCEPTIONS = {
  // Agreed by the maintainer on 2026-11-17 for the 0.13.1 release.
  'GHSA-fc5q-39xc-vjpf': {
    package: 'picomatch',
    reason: 'ReDoS in repeated extglob patterns. No patched picomatch exists: the advisory covers every release up to 4.0.7, the latest (widened 2026-11-17). Reached only through electron-builder (@electron/rebuild, node-gyp, tinyglobby, fdir), which matches the build\'s own file patterns, never outside input.',
    reviewBy: '2027-01-15',
  },
  // Agreed by the maintainer on 2026-12-01. This one HAS patched versions (7.1.2), but all of
  // them were published on 28 and 29 November 2026, five releases across three major lines
  // within six hours, so they are inside the 7-day cooldown for new packages. Upgrade on or
  // after 8 December and remove this entry.
  'GHSA-ghv9-86vm-4v8m': {
    package: 'cross-spawn',
    reason: 'Command injection on Windows when spawning batch files. Reached only through electron-builder (builder-util), which runs on the build machine with this repository as its only input. It does not ship in the app.',
    reviewBy: '2026-12-08',
  },
  'GHSA-m6qr-m48x-3xhh': {
    package: 'cross-spawn',
    reason: 'Argument injection on Windows via backslashes before a double quote. Reached only through electron-builder (builder-util), which runs on the build machine with this repository as its only input. It does not ship in the app.',
    reviewBy: '2026-12-08',
  },
  // Agreed by the maintainer on 2026-12-01. Fixed in tar 8.0.0, published 28 November 2026,
  // inside the 7-day cooldown for new packages. Upgrade on or after 5 December and remove this
  // entry.
  'GHSA-25mm-r35j-6hgm': {
    package: 'tar',
    reason: 'A hang, not code execution: UnpackSync never completes after a failing entry. Reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp), which runs on the build machine with this repository as its only input. It is not one of the app\'s dependencies, and build.files leaves it out of the packaged app all the same (checked by this gate).',
    reviewBy: '2026-12-05',
    leftOutOfApp: true,
  },
  // Agreed by the owner on 2026-12-02. tar advisories published after 1 December, fixed only in
  // tar 8.1.0 (published 2 December 2026, inside the 7-day cooldown). tar is reached only through
  // electron-builder on the build machine (onnxruntime-node, the one runtime path, is overridden
  // out); build.files leaves it out of the packaged app. Upgrade tar on or after 9 December and
  // remove these entries.
  'GHSA-mhqm-9wj8-w7r4': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-jmj2-9c5q-vw73': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-hqgx-p3r3-2cfg': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-gvrf-jx37-rjv5': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-6wwr-g865-f46r': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-4pf9-5fpx-xmr6': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-3wwj-8j6r-q339': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-98v3-7xjr-fg83': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-wpwg-r92p-fjjh': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-rgjp-p5j7-w36x': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-qv2w-fc3h-pm27': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-p96f-8xj2-g85p': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-mpg7-vg3p-wc3m': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-ffhw-4r4q-5cwv': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-7c32-79xj-j3jp': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-72fp-85cc-g945': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-ph3c-p786-j4rp': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-xm6h-2993-3ch9': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-9hmx-4f52-v64x': {
    package: 'tar',
    reason: 'Archive extraction flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-9239-v992-p74f': {
    package: 'tar',
    reason: 'Archive decompression ratio flaw in tar, reached only through electron-builder (app-builder-lib, @electron/rebuild, node-gyp) on the build machine with this repository as its only input. Not a dependency of the app; build.files leaves it out of the packaged app (checked by this gate).',
    reviewBy: '2026-12-09',
    leftOutOfApp: true,
  },
  'GHSA-w3gc-668g-rf8f': {
    package: 'cross-spawn',
    reason: 'Command injection on Windows when the command is not a plain program name or path. Reached only through electron-builder (builder-util), which runs on the build machine with this repository as its only input. It does not ship in the app.',
    reviewBy: '2026-12-08',
  },
  'GHSA-c6wh-w8c3-cv3g': {
    package: 'glob',
    reason: 'Absolute ignore pattern bypass when root/cwd contains braces. Reached only through electron-builder on the build machine with this repository as its only input; does not ship in the app.',
    reviewBy: '2026-12-12',
  },
  'GHSA-3924-r96c-gp9w': {
    package: 'minimatch',
    reason: 'Low-severity cache-key weighting issue in minimatch. Reached only through electron-builder on the build machine with this repository as its only input; does not ship in the app.',
    reviewBy: '2026-12-12',
  },
}

// Whether the packaged app leaves out every copy of a package that the lockfile installs
// among the app's dependencies: build.files has "!node_modules/<name>/**" for the top-level
// copy, "!**/node_modules/<name>/**" for copies nested anywhere, or excludes the package a
// nested copy sits in. Returns the copies it would ship.
export function shippedCopies(name, build) {
  const files = (build && build.files) || []
  const packages = (build && build.packages) || {}
  const excluded = (dir) => files.includes(`!${dir}/**`)
  const copies = Object.keys(packages).filter((key) => (key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)) && !packages[key].dev)
  return copies.filter((key) => {
    if (files.includes(`!**/node_modules/${name}/**`)) return false
    if (excluded(key)) return false
    // Inside another package that is left out (node_modules/a/node_modules/name).
    const parts = key.split('/node_modules/')
    for (let i = 1; i < parts.length; i++) if (excluded(parts.slice(0, i).join('/node_modules/'))) return false
    return true
  })
}

function advisoryId(via) {
  const match = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i.exec(String(via.url || ''))
  return match ? match[0] : `npm-${via.source}`
}

// The advisories in an `npm audit --json` report. Entries whose `via` is a package name
// only depend on a vulnerable package; the advisory itself is listed under that package.
export function advisories(report) {
  if (!report || typeof report !== 'object' || !report.vulnerabilities || typeof report.vulnerabilities !== 'object') {
    throw new Error(`npm audit gave no report${report && report.error ? `: ${report.error.summary || report.error.code || 'error'}` : ''}`)
  }
  const found = new Map()
  for (const vulnerability of Object.values(report.vulnerabilities)) {
    for (const via of vulnerability.via || []) {
      if (!via || typeof via !== 'object') continue
      const id = advisoryId(via)
      if (!found.has(id)) found.set(id, { id, package: via.name, severity: via.severity, title: via.title, url: via.url })
    }
  }
  return [...found.values()]
}

// full: the report for every dependency; shipped: the report with --omit=dev.
// build: package.json's build.files and the lockfile's packages, to check leftOutOfApp.
export function evaluate(full, shipped, { today = new Date(), exceptions = EXCEPTIONS, build = readBuild() } = {}) {
  const problems = []
  const excused = []
  const due = (exception) => today > new Date(`${exception.reviewBy}T23:59:59Z`)
  // A claim that a package is left out of the app is checked whether or not npm reports it.
  for (const [id, exception] of Object.entries(exceptions)) {
    if (!exception.leftOutOfApp) continue
    const copies = shippedCopies(exception.package, build)
    if (copies.length) problems.push(`${id}: its exception says ${exception.package} is left out of the app, but package.json build.files would copy ${copies.join(', ')}`)
  }
  const shippedAdvisories = advisories(shipped)
  for (const a of shippedAdvisories) {
    const exception = exceptions[a.id]
    if (!exception || exception.package !== a.package || !exception.leftOutOfApp) {
      problems.push(`${a.id} (${a.severity}) in ${a.package} ships in the app: ${a.title}`)
    } else if (due(exception)) {
      problems.push(`${a.id} in ${a.package}: its exception was due for review on ${exception.reviewBy}. Check for a patched version, then renew or remove it in scripts/audit-gate.mjs`)
    } else if (!shippedCopies(a.package, build).length) {
      excused.push(`${a.id} (${a.severity}) in ${a.package}, a dependency the packaged app leaves out, review by ${exception.reviewBy}: ${exception.reason}`)
    }
  }
  const shippedIds = new Set(shippedAdvisories.map((a) => a.id))
  for (const a of advisories(full)) {
    if (shippedIds.has(a.id)) continue
    const exception = exceptions[a.id]
    if (!exception) {
      problems.push(`${a.id} (${a.severity}) in ${a.package}: ${a.title} ${a.url || ''}`.trim())
    } else if (exception.package !== a.package) {
      problems.push(`${a.id} is excepted for ${exception.package}, but npm reports it in ${a.package}`)
    } else if (due(exception)) {
      problems.push(`${a.id} in ${a.package}: its exception was due for review on ${exception.reviewBy}. Check for a patched version, then renew or remove it in scripts/audit-gate.mjs`)
    } else {
      excused.push(`${a.id} (${a.severity}) in ${a.package}, build time only, review by ${exception.reviewBy}: ${exception.reason}`)
    }
  }
  return { ok: problems.length === 0, problems, excused }
}

// package.json's build.files and package-lock.json's packages, from the repository.
function readBuild() {
  const root = new URL('..', import.meta.url)
  const read = (file) => JSON.parse(readFileSync(new URL(file, root), 'utf8'))
  return { files: read('package.json').build.files, packages: read('package-lock.json').packages }
}

function audit(args) {
  // On Windows npm is npm.cmd, which only runs through a shell. The arguments are fixed strings.
  const windows = process.platform === 'win32'
  const result = spawnSync(windows ? 'npm.cmd' : 'npm', ['audit', '--json', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: windows })
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`npm audit ${args.join(' ')} did not return JSON (exit ${result.status}): ${String(result.stderr || '').trim().slice(0, 400)}`)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { ok, problems, excused } = evaluate(audit([]), audit(['--omit=dev']))
    for (const line of excused) console.log(`excepted: ${line}`)
    for (const line of problems) console.error(`audit: ${line}`)
    console.log(ok ? 'audit gate passed' : 'audit gate failed')
    process.exit(ok ? 0 : 1)
  } catch (e) {
    console.error(`audit gate failed: ${e.message}`)
    process.exit(1)
  }
}
