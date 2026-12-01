// Speech with known words for check-live-captions-speech.cjs, made by the system's own text to
// speech: Windows System.Speech (make-caption-speech.ps1) or macOS `say` and `afconvert`. Shared
// by the macOS and Windows apps: keep the two copies identical.
//
//   node scripts/make-caption-speech.cjs <folder>
//
// Writes <folder>/speech-mic.wav and speech-call.wav (16 kHz mono, 16-bit) and, beside each, a
// .json with the text, the voice and when each word is spoken (seconds from the start). Windows
// reports when each word is spoken ("timing": "spoken"). macOS `say` does not: each sentence is
// spoken on its own, so sentence starts are exact, and the words of a sentence are spread over
// it by length ("timing": "estimated").
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SCRIPTS = {
  // The microphone: plain words, a day and date, a name and an amount.
  'speech-mic': 'Thanks everyone for joining. The launch moves to Thursday the fourteenth. Maria will send the revised budget of forty two thousand dollars by Friday. Please read the design notes before our next meeting. If anything is blocking you, tell the team today so that we can plan around it. We will meet again next week at the same time.',
  // The call audio: other words, so it is plain which of the two the captions heard.
  'speech-call': 'This is the other side of the call. The warehouse in Denver ships seven hundred orders every week. Daniel will confirm the delivery schedule on Monday morning. The new packaging arrives at the end of the month.',
}
const RATE = 16000
const MAC_VOICE = 'Samantha'

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(' ')} failed: ${result.stderr || result.error || result.status}`)
  return result.stdout
}

// 16-bit PCM samples of a WAV file (any chunk layout; afconvert adds its own chunks).
function readPcm16(file) {
  const buf = fs.readFileSync(file)
  let at = 12
  while (at + 8 <= buf.length) {
    const id = buf.toString('ascii', at, at + 4)
    const size = buf.readUInt32LE(at + 4)
    if (id === 'data') {
      const out = new Int16Array(size / 2)
      for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(at + 8 + i * 2)
      return out
    }
    at += 8 + size + (size % 2)
  }
  throw new Error(`no audio in ${file}`)
}

function writeWav(file, samples) {
  const data = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(samples[i], i * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(RATE, 24); header.writeUInt32LE(RATE * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(data.length, 40)
  fs.writeFileSync(file, Buffer.concat([header, data]))
}

function makeMac(outDir, name, text) {
  const voices = run('say', ['-v', '?'])
  const voice = new RegExp(`^${MAC_VOICE}\\s`, 'm').test(voices) ? MAC_VOICE : null
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'caption-speech-'))
  const pieces = []
  const words = []
  let length = Math.round(0.2 * RATE)
  for (const [i, sentence] of text.split(/(?<=[.!?])\s+/).entries()) {
    const aiff = path.join(work, `${i}.aiff`)
    const wav = path.join(work, `${i}.wav`)
    run('say', [...(voice ? ['-v', voice] : []), '-o', aiff, '--', sentence])
    run('afconvert', ['-f', 'WAVE', '-d', `LEI16@${RATE}`, '-c', '1', aiff, wav])
    let pcm = readPcm16(wav)
    // The sentence without the silence around it, so its words can be placed on it.
    let first = pcm.findIndex((v) => Math.abs(v) > 300)
    let last = pcm.length - 1
    while (last > 0 && Math.abs(pcm[last]) <= 300) last -= 1
    if (first < 0) { first = 0; last = pcm.length - 1 }
    pcm = pcm.subarray(first, last + 1)
    const spoken = sentence.split(/\s+/).filter(Boolean)
    const weights = spoken.map((w) => w.replace(/[^\p{L}\p{N}]/gu, '').length + 2)
    const total = weights.reduce((a, b) => a + b, 0)
    let before = 0
    for (const [k, word] of spoken.entries()) {
      words.push({ word: word.replace(/[.,!?]+$/, ''), at: Math.round(((length + (before / total) * pcm.length) / RATE) * 100) / 100 })
      before += weights[k]
    }
    pieces.push({ at: length, pcm })
    length += pcm.length + Math.round(0.35 * RATE)
  }
  const all = new Int16Array(length)
  for (const piece of pieces) all.set(piece.pcm, piece.at)
  writeWav(path.join(outDir, `${name}.wav`), all)
  fs.rmSync(work, { recursive: true, force: true })
  return { text, voice: voice || 'default', timing: 'estimated', words, seconds: Math.round((length / RATE) * 100) / 100 }
}

function makeSpeech(outDir) {
  fs.mkdirSync(outDir, { recursive: true })
  for (const [name, text] of Object.entries(SCRIPTS)) {
    if (process.platform === 'win32') {
      run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'make-caption-speech.ps1'), '-OutDir', outDir, '-Name', name, '-Text', text])
    } else if (process.platform === 'darwin') {
      fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(makeMac(outDir, name, text), null, 2))
    } else {
      throw new Error('make-caption-speech needs Windows or macOS text to speech')
    }
  }
  return outDir
}

module.exports = { SCRIPTS, makeSpeech }

if (require.main === module) {
  const outDir = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'forgenotes-caption-speech'))
  makeSpeech(outDir)
  for (const name of Object.keys(SCRIPTS)) {
    const info = JSON.parse(fs.readFileSync(path.join(outDir, `${name}.json`), 'utf8').replace(/^﻿/, ''))
    console.log(`${name}: ${info.seconds} s, voice ${info.voice}, timing ${info.timing}`)
  }
}
