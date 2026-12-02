// The popover. Shared by the macOS and Windows apps: keep the two copies identical.
// Draws the recorder's state (shell.js sends it) and asks for actions; nothing else.
'use strict'

;(() => {
  const el = (id) => document.getElementById(id)
  const api = window.surface
  document.documentElement.classList.add(api.platform === 'darwin' ? 'mac' : 'win')
  if (new URLSearchParams(location.search).get('glass') === '1') document.documentElement.classList.add('glass')
  const show = (id, on) => el(id).classList.toggle('hidden', !on)
  // "Today", or the day and month: a note's time in the fewest words.
  function dayLabel(iso) {
    const date = new Date(iso)
    if (!iso || Number.isNaN(date.getTime())) return ''
    if (date.toDateString() === new Date().toDateString()) return 'Today'
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  }
  // A meeting's start: the time today, else the weekday and the time.
  function startLabel(iso) {
    const date = new Date(iso)
    if (!iso || Number.isNaN(date.getTime())) return ''
    const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    if (date.toDateString() === new Date().toDateString()) return time
    return `${date.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`
  }
  let state = null

  function render(next) {
    if (!next) return
    state = next
    const recording = Boolean(state.recording)
    show('ready', !recording)
    // The most the popover can be on its screen (shell.js): past it the lists scroll.
    el('ready').style.maxHeight = state.popoverMax ? `${Math.max(160, state.popoverMax - 28)}px` : ''
    show('live', recording)
    // Mute my microphone: offered for an Online call, and said in words while it is on.
    const mute = state.mute || {}
    const muted = Boolean(mute.available && mute.muted)
    if (recording) {
      el('title').textContent = state.title || 'Untitled meeting'
      el('timer').textContent = state.timer
      el('mode-text').textContent = state.mode === 'room' ? 'In person' : 'Online call'
      el('state-text').textContent = state.paused ? 'Paused' : muted ? 'Microphone muted' : 'Saved every minute'
      el('lv-mic-label').textContent = muted ? 'Microphone muted' : 'You'
      el('lv-mic-label').classList.toggle('bad', muted)
      el('lv-mic-block').classList.toggle('muted', muted)
      show('mute', Boolean(mute.available))
      el('mute').textContent = muted ? 'Unmute microphone' : 'Mute microphone'
      el('mute').setAttribute('aria-pressed', String(muted))
      el('mute').title = state.muteKey || ''
      // The sentence keeps its room for the whole of a call recording, said or not, so muting
      // and unmuting never move Stop or Mute under the pointer.
      show('mute-note', Boolean(mute.available))
      el('mute-note').classList.toggle('quiet', !muted)
      el('mute-note').textContent = muted ? mute.text || '' : ''
      el('lv-mic').style.width = `${Math.min(100, (state.levels && state.levels.mic) || 0)}%`
      const system = state.levels && state.levels.system
      show('sys-block', system !== null && system !== undefined)
      el('lv-sys').style.width = `${Math.min(100, system || 0)}%`
      const call = state.callAudio
      el('lv-sys-label').textContent = call && call.bad ? call.text : 'Call audio'
      el('lv-sys-label').classList.toggle('bad', Boolean(call && call.bad))
      show('question', Boolean(state.question))
      el('question-text').textContent = state.question || ''
      el('pause').textContent = state.paused ? 'Resume' : 'Pause'
    } else {
      const name = el('name')
      if (document.activeElement !== name) name.value = state.title || ''
      el('go-label').textContent = state.signedIn ? 'Record' : 'Open ForgeNotes to begin'
      el('go-sub').textContent = state.signedIn
        ? (state.device === 'fail' || state.device === 'warn' ? 'Check your devices in ForgeNotes' : state.mic || '')
        : 'Sign in, or record without an account'
      el('go').disabled = false
      el('mode-online').classList.toggle('on', state.mode !== 'room')
      el('mode-room').classList.toggle('on', state.mode === 'room')
      show('mute-ready-block', Boolean(state.signedIn && mute.available))
      el('mute-ready').textContent = muted ? 'Unmute my microphone' : 'Mute my microphone'
      el('mute-ready').setAttribute('aria-pressed', String(muted))
      // One line before Start: the sentence in fewer words (app.js) when muted, else how to
      // mute during the call, so the line is never an empty band.
      show('mute-ready-note', Boolean(state.signedIn && mute.available))
      el('mute-ready-note').classList.remove('quiet')
      el('mute-ready-note').textContent = muted ? mute.short || mute.text || ''
        : state.muteShortcut ? `${state.muteShortcut} mutes during the call.` : 'You can also mute during the call.'
      const recent = el('recent')
      recent.replaceChildren()
      for (const item of state.recent || []) {
        const row = document.createElement('button')
        row.type = 'button'
        const name = document.createElement('span'); name.className = 'n one'; name.textContent = item.title
        const facts = document.createElement('span'); facts.className = 'm'; facts.textContent = String(item.facts || '').split(' · ').slice(0, 2).join(' · ')
        row.append(name, facts)
        row.onclick = () => api.command({ type: 'open', id: item.id })
        recent.appendChild(row)
      }
      show('recent-block', (state.recent || []).length > 0)
      // The next meetings: Record starts one in the Online call setup, with its title.
      const meetings = el('meetings')
      meetings.replaceChildren()
      const upcoming = state.signedIn ? state.meetings || [] : []
      for (const item of upcoming) {
        const row = document.createElement('div')
        row.className = 'meeting'
        const name = document.createElement('span'); name.className = 'n one'; name.textContent = item.title
        const when = document.createElement('span'); when.className = 'm'; when.textContent = item.now ? 'Now' : startLabel(item.at)
        const go = document.createElement('button')
        go.type = 'button'
        go.className = 'b small'
        go.textContent = 'Record'
        go.setAttribute('aria-label', `Record ${item.title}`)
        go.onclick = () => api.command({ type: 'meeting', key: item.key })
        row.append(name, when, go)
        meetings.appendChild(row)
      }
      show('meetings-block', upcoming.length > 0)
    }
    el('note-key').textContent = (state.notes && state.notes.key) || ''
    // The latest notes: each opens on the web, where notes are read and edited.
    const latest = (state.notes && state.notes.recent) || []
    const list = el('notes')
    list.replaceChildren()
    for (const item of latest) {
      const row = document.createElement('button')
      row.type = 'button'
      const name = document.createElement('span'); name.className = 'n one'; name.textContent = item.title
      const when = document.createElement('span'); when.className = 'm'; when.textContent = dayLabel(item.at)
      row.append(name, when)
      row.onclick = () => api.command({ type: 'open-note', id: item.id })
      list.appendChild(row)
    }
    show('notes-block', !recording && latest.length > 0)
  }

  el('go').onclick = () => {
    if (!state || !state.signedIn) { api.command({ type: 'recordings' }); return }
    api.command({ type: 'title', title: el('name').value })
    api.command({ type: 'start' })
  }
  el('name').addEventListener('input', () => api.command({ type: 'title', title: el('name').value }))
  el('name').addEventListener('keydown', (e) => { if (e.key === 'Enter') el('go').click() })
  el('mode-online').onclick = () => api.command({ type: 'mode', mode: 'online' })
  el('mode-room').onclick = () => api.command({ type: 'mode', mode: 'room' })
  el('new-note').onclick = () => api.command({ type: 'new-note' })
  el('all').onclick = () => api.command({ type: 'recordings' })
  el('settings').onclick = () => api.command({ type: 'settings' })
  el('pause').onclick = () => api.command({ type: 'pause' })
  el('mute').onclick = () => api.command({ type: 'mute' })
  el('mute-ready').onclick = () => api.command({ type: 'mute' })
  el('stop').onclick = () => api.command({ type: 'stop' })
  el('keep').onclick = () => api.command({ type: 'keep' })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') api.command({ type: 'hide' }) })

  // The window is as tall as the page: told whenever the page changes, and again after each
  // state is drawn (a hidden window is not always told that its page resized).
  // As tall as the page: never more than the popover can be on its screen, because the lists
  // in the middle are held to that (render) and scroll past it.
  const fit = () => api.size(Math.ceil(document.body.getBoundingClientRect().height))
  new ResizeObserver(fit).observe(document.body)
  const draw = (state) => { render(state); fit() }
  api.onState(draw)
  api.ready().then(draw)
  window.addEventListener('focus', fit)
})()
