import test from 'node:test'
import assert from 'node:assert/strict'
import { advisories, evaluate, EXCEPTIONS } from './audit-gate.mjs'

const clean = { auditReportVersion: 2, vulnerabilities: {} }
const advisory = (name, ghsa, severity = 'high') => ({ source: 1, name, title: `${name} problem`, url: `https://github.com/advisories/${ghsa}`, severity })
const report = (...entries) => ({
  auditReportVersion: 2,
  vulnerabilities: Object.fromEntries(entries.map(([name, via]) => [name, { name, via }])),
})
const exceptions = { 'GHSA-aaaa-bbbb-cccc': { package: 'picomatch', reason: 'no fix', reviewBy: '2027-01-15' } }
const today = new Date('2026-11-17T12:00:00Z')

test('advisories are read once each, and packages that only depend on one are not advisories', () => {
  const r = report(['picomatch', [advisory('picomatch', 'GHSA-aaaa-bbbb-cccc')]], ['fdir', ['picomatch']], ['tinyglobby', ['fdir', 'picomatch']])
  assert.deepEqual(advisories(r).map((a) => a.id), ['GHSA-aaaa-bbbb-cccc'])
})

test('a clean audit passes', () => {
  assert.equal(evaluate(clean, clean, { today, exceptions }).ok, true)
})

test('an excepted build-time advisory passes, and is printed', () => {
  const full = report(['picomatch', [advisory('picomatch', 'GHSA-aaaa-bbbb-cccc')]])
  const result = evaluate(full, clean, { today, exceptions })
  assert.equal(result.ok, true)
  assert.match(result.excused[0], /GHSA-aaaa-bbbb-cccc/)
})

test('any other advisory fails, whatever its severity', () => {
  const full = report(['other', [advisory('other', 'GHSA-dddd-eeee-ffff', 'low')]])
  const result = evaluate(full, clean, { today, exceptions })
  assert.equal(result.ok, false)
  assert.match(result.problems[0], /GHSA-dddd-eeee-ffff/)
})

test('an exception never covers what ships in the app', () => {
  const both = report(['picomatch', [advisory('picomatch', 'GHSA-aaaa-bbbb-cccc')]])
  const result = evaluate(both, both, { today, exceptions })
  assert.equal(result.ok, false)
  assert.match(result.problems[0], /ships in the app/)
})

test('an exception past its review date fails', () => {
  const full = report(['picomatch', [advisory('picomatch', 'GHSA-aaaa-bbbb-cccc')]])
  const result = evaluate(full, clean, { today: new Date('2027-01-16T12:00:00Z'), exceptions })
  assert.equal(result.ok, false)
  assert.match(result.problems[0], /due for review/)
})

test('an exception is for its own package only', () => {
  const full = report(['other', [advisory('other', 'GHSA-aaaa-bbbb-cccc')]])
  assert.equal(evaluate(full, clean, { today, exceptions }).ok, false)
})

test('an unreadable report fails the gate', () => {
  assert.throws(() => evaluate({ error: { code: 'ENOTFOUND', summary: 'offline' } }, clean, { today, exceptions }), /offline/)
})

test('every exception names its package, its reason and a review date', () => {
  for (const [id, exception] of Object.entries(EXCEPTIONS)) {
    assert.match(id, /^GHSA-/)
    assert.ok(exception.package && exception.reason)
    assert.match(exception.reviewBy, /^\d{4}-\d{2}-\d{2}$/)
  }
})

// ---- an advisory in the app's dependencies, in a package the packaged app leaves out
const leftOut = { 'GHSA-gggg-hhhh-iiii': { package: 'tar', reason: 'install-time only', reviewBy: '2026-12-05', leftOutOfApp: true } }
const tarAdvisory = report(['tar', [advisory('tar', 'GHSA-gggg-hhhh-iiii')]])
const lock = { '': {}, 'node_modules/onnxruntime-node': {}, 'node_modules/tar': {}, 'node_modules/tar/node_modules/yallist': {} }
const build = (files) => ({ files: ['main.js', 'node_modules/**/*', '!node_modules/onnxruntime-node/**', ...files], packages: lock })

test('an advisory in a package the app leaves out passes when its exception says so and build.files leaves it out', () => {
  const result = evaluate(tarAdvisory, tarAdvisory, { today, exceptions: leftOut, build: build(['!node_modules/tar/**']) })
  assert.equal(result.ok, true, result.problems.join('\n'))
  assert.match(result.excused[0], /GHSA-gggg-hhhh-iiii .*leaves out/)
})

test('an exception that says a package is left out fails when build.files would copy it', () => {
  const result = evaluate(tarAdvisory, tarAdvisory, { today, exceptions: leftOut, build: build([]) })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => /says tar is left out of the app, but package\.json build\.files would copy node_modules\/tar/.test(p)), result.problems.join('\n'))
})

test('the claim is checked even when npm reports nothing, so it cannot go stale', () => {
  const result = evaluate(clean, clean, { today, exceptions: leftOut, build: build([]) })
  assert.equal(result.ok, false)
})

test('a nested copy counts: it is left out by its own pattern or by the package it sits in', () => {
  const nested = { ...lock, 'node_modules/foo/node_modules/tar': {} }
  const files = (extra) => ({ files: ['node_modules/**/*', '!node_modules/tar/**', ...extra], packages: nested })
  assert.equal(evaluate(clean, clean, { today, exceptions: leftOut, build: files([]) }).ok, false)
  assert.equal(evaluate(clean, clean, { today, exceptions: leftOut, build: files(['!node_modules/foo/**']) }).ok, true)
  assert.equal(evaluate(clean, clean, { today, exceptions: leftOut, build: { files: ['node_modules/**/*', '!**/node_modules/tar/**'], packages: nested } }).ok, true)
  // A copy only build tools install never ships.
  assert.equal(evaluate(clean, clean, { today, exceptions: leftOut, build: { files: ['!node_modules/tar/**'], packages: { ...lock, 'node_modules/foo/node_modules/tar': { dev: true } } } }).ok, true)
})

test('a left-out exception past its review date fails', () => {
  const result = evaluate(tarAdvisory, tarAdvisory, { today: new Date('2026-12-06T12:00:00Z'), exceptions: leftOut, build: build(['!node_modules/tar/**']) })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /due for review on 2026-12-05/)
})

test('an advisory in the app with no exception still fails, whatever build.files says', () => {
  const other = report(['minimatch', [advisory('minimatch', 'GHSA-jjjj-kkkk-llll')]])
  const result = evaluate(other, other, { today, exceptions: leftOut, build: build(['!node_modules/tar/**', '!node_modules/minimatch/**']) })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /GHSA-jjjj-kkkk-llll .*ships in the app/)
})

test('in this repository, every package an exception says is left out is left out of build.files', () => {
  const result = evaluate(clean, clean, { today })
  assert.deepEqual(result.problems, [])
})
