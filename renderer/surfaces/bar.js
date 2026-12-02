// The floating bar. Shared by the macOS and Windows apps: keep the two copies identical.
// Draws the recorder's state (shell.js sends it) and asks for actions; nothing else.
'use strict'

;(() => {
  const el = (id) => document.getElementById(id)
  const api = window.surface
  document.documentElement.classList.add(api.platform === 'darwin' ? 'mac' : 'win')
  if (new URLSearchParams(location.search).get('glass') === '1') document.documentElement.classList.add('glass')
  const bars = [...el('glyph').children]
  const history = [0, 0, 0, 0, 0]
  let showCaptions = false

  // A button keeps one width whatever it says (measured once, with each of its words), so
  // nothing beside it moves under the pointer when it changes.
  function steady(button, labels) {
    if (button.dataset.steady || button.classList.contains('hidden')) return
    const said = button.textContent
    const on = button.classList.contains('on')
    let widest = 0
    for (const [label, state] of labels) {
      button.textContent = label
      button.classList.toggle('on', state)
      widest = Math.max(widest, button.getBoundingClientRect().width)
    }
    button.textContent = said
    button.classList.toggle('on', on)
    if (widest > 0) { button.style.minWidth = `${Math.ceil(widest)}px`; button.dataset.steady = '1' }
  }

  // What the bar says beside the clock: whole words or nothing, never a letter or two. The
  // first choice that fits is used. A meeting's own title may be cut with an ellipsis while a
  // few letters of it show (40 px); narrower than that it is left out, never a lone letter.
  function sayName(choices, { title = false } = {}) {
    const name = el('name')
    name.textContent = choices[0]
    if (!document.body.clientWidth) return // not laid out yet: the next state measures it
    for (const text of [...choices, '']) {
      name.textContent = text
      if (!text || name.scrollWidth <= name.clientWidth + 1 || (title && name.clientWidth >= 40)) return
    }
  }

  function render(state) {
    if (!state) return
    // Mute my microphone: offered for an Online call; while on, it is said in the bar and,
    // in full, under it.
    const mute = state.mute || {}
    const muted = Boolean(mute.available && mute.muted)
    el('bar').classList.toggle('paused', Boolean(state.paused))
    el('bar').classList.toggle('muted', muted)
    el('timer').textContent = state.timer
    el('mute').classList.toggle('hidden', !mute.available)
    el('mute').classList.toggle('on', muted)
    el('mute').textContent = muted ? 'Unmute' : 'Mute'
    el('mute').setAttribute('aria-pressed', String(muted))
    el('mute').title = `${muted ? 'Unmute' : 'Mute'} microphone${state.muteKey ? ` (${state.muteKey})` : ''}`
    el('pause').textContent = state.paused ? 'Resume' : 'Pause'
    steady(el('mute'), [['Mute', false], ['Unmute', true]])
    steady(el('pause'), [['Pause', false], ['Resume', false]])
    const loud = state.paused ? 0 : Math.max((state.levels && state.levels.mic) || 0, (state.levels && state.levels.system) || 0)
    history.push(loud); history.shift()
    bars.forEach((bar, i) => { bar.style.height = `${Math.max(3, Math.min(16, history[i] / 4))}px` })

    const captions = state.captions
    const hasCaptions = Boolean(captions && captions.on)
    el('captions').classList.toggle('hidden', !hasCaptions)
    el('captions').classList.toggle('on', showCaptions)
    steady(el('captions'), [['Captions', false], ['Captions', true]])

    // One thing under the bar at a time: a question first, then the microphone muted, then
    // a warning, then captions.
    const drawer = el('drawer')
    drawer.replaceChildren()
    if (state.question) {
      drawer.append(state.question)
      const keep = document.createElement('button')
      keep.type = 'button'; keep.className = 'b gold'; keep.textContent = 'Keep recording'
      keep.onclick = () => api.command({ type: 'keep' })
      drawer.append(document.createElement('br'), keep)
    } else if (muted && mute.text) {
      drawer.append(mute.text)
    } else if (state.callAudio && state.callAudio.bad) {
      drawer.append(state.callAudio.text)
    } else if (hasCaptions && showCaptions) {
      const label = document.createElement('span'); label.className = 'cap'; label.textContent = 'Live captions, on this computer'
      drawer.append(label, captions.text || 'Listening…')
    }
    drawer.classList.toggle('hidden', !drawer.childNodes.length)
    // Last, once every button beside it is in place.
    if (state.paused) sayName(['Paused'])
    else if (muted) sayName(['Microphone muted', 'Muted'])
    else sayName([state.title || ''], { title: true })
  }

  // The width the bar needs: every control beside the name, the Captions button included even
  // while it is not there (so the bar's width never changes when captions come or go), and room
  // for the meeting's own title whole, and at least for "Untitled meeting" and "Microphone
  // muted" (so muting never changes it either). shell.js keeps 440 as the least and 640 as the
  // most, and takes any change on the bar's left, away from Mute, Pause and Stop.
  const TITLE_ROOM = ['Untitled meeting', 'Microphone muted']
  function neededWidth() {
    const bar = el('bar')
    const name = el('name')
    const captions = el('captions')
    if (!document.body.clientWidth) return 0
    const said = name.textContent
    const absent = captions.classList.contains('hidden')
    if (absent) captions.classList.remove('hidden')
    steady(captions, [['Captions', false], ['Captions', true]])
    name.style.flex = 'none'
    let room = 0
    for (const words of [...TITLE_ROOM, (last && last.title) || '']) {
      name.textContent = words
      room = Math.max(room, name.scrollWidth, name.getBoundingClientRect().width)
    }
    name.style.flex = ''
    name.textContent = said
    const others = bar.scrollWidth - name.getBoundingClientRect().width
    if (absent) captions.classList.add('hidden')
    return Math.ceil(others + room + 2)
  }

  let last = null
  const fit = () => api.size(Math.ceil(document.body.getBoundingClientRect().height), neededWidth())
  const draw = (state) => { if (state) { last = state; render(state); fit() } }
  el('captions').onclick = () => { showCaptions = !showCaptions; draw(last) }
  el('pause').onclick = () => api.command({ type: 'pause' })
  el('mute').onclick = () => api.command({ type: 'mute' })
  el('stop').onclick = () => api.command({ type: 'stop' })
  el('bar').addEventListener('dblclick', () => api.command({ type: 'recordings' }))

  new ResizeObserver(fit).observe(document.body)
  api.onState(draw)
  api.ready().then(draw)
})()
