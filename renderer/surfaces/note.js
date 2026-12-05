// The quick note panel. Shared by the macOS and Windows apps: keep the two copies identical.
// Enter keeps the note (shell.js writes it to this computer, then has it uploaded);
// Shift+Enter is a new line; Escape puts the panel away with the text still in it.
// Drafts are strictly scoped per signed-in account so text never leaks across users.
'use strict'

;(() => {
  const el = (id) => document.getElementById(id)
  const api = window.surface
  document.documentElement.classList.add(api.platform === 'darwin' ? 'mac' : 'win')
  if (new URLSearchParams(location.search).get('glass') === '1') document.documentElement.classList.add('glass')
  const text = el('text')
  const foot = el('foot')
  const LIMIT = 20000
  const DRAFT_PREFIX = 'fn.note.draft:'
  let state = null
  let currentScope = null
  let waiting = false // a note has been handed over and not yet answered
  let sent = '' // the text that was handed over
  let problem = ''

  const WHY = {
    too_long: 'That is over 20,000 characters. Split it into two notes.',
    full: '500 notes are waiting to upload. Open ForgeNotes and sign in so they can go.',
    disk: 'The note could not be saved on this computer. Check that the disk is not full.',
    signed_out: 'Sign in to ForgeNotes to save quick notes.',
  }

  const draftKey = (scope) => (scope ? `${DRAFT_PREFIX}${scope}` : null)

  // What was typed and not yet kept survives the panel closing and the app restarting,
  // scoped strictly to the signed-in account. Legacy unscoped drafts are never loaded.
  const remember = () => {
    const key = draftKey(currentScope)
    if (!key) return
    try {
      if (text.value) localStorage.setItem(key, text.value)
      else localStorage.removeItem(key)
    } catch { /* the box still holds it */ }
  }

  function switchScope(nextScope) {
    const normalized = typeof nextScope === 'string' && nextScope ? nextScope : null
    if (normalized === currentScope) return
    currentScope = normalized
    waiting = false
    sent = ''
    problem = ''
    text.readOnly = false
    const key = draftKey(currentScope)
    try {
      text.value = key ? (localStorage.getItem(key) || '') : ''
    } catch {
      text.value = ''
    }
    grow()
  }

  function renderFoot() {
    const count = (state && state.notes && state.notes.waiting) || 0
    const signedIn = Boolean(state && state.signedIn && currentScope)
    let line = 'Enter to save. Shift+Enter for a new line.'
    if (problem) line = problem
    else if (text.value.length > LIMIT) line = WHY.too_long
    else if (!signedIn) line = 'Sign in to ForgeNotes to save quick notes.'
    else if (count) line = `${count === 1 ? '1 note is' : `${count} notes are`} waiting to upload.`
    foot.textContent = line
    foot.classList.toggle('strong', Boolean(problem) || text.value.length > LIMIT)
  }

  // As tall as what is typed, up to a few lines; the window follows the page.
  function grow() {
    text.style.height = 'auto'
    text.style.height = `${Math.min(text.scrollHeight, 220)}px`
  }
  const fit = () => api.size(Math.ceil(document.body.getBoundingClientRect().height))

  function keep() {
    if (waiting || !text.value.trim() || text.value.length > LIMIT) { renderFoot(); return }
    if (!currentScope) {
      problem = WHY.signed_out
      renderFoot()
      fit()
      return
    }
    waiting = true
    problem = ''
    sent = text.value
    // Nothing can be typed into a note that is being kept: it would not be part of it.
    text.readOnly = true
    api.command({ type: 'note', text: sent })
  }

  api.onNote((answer) => {
    waiting = false
    text.readOnly = false
    if (answer && answer.ok) {
      // Only what was handed over is cleared. Text that changed since was never kept.
      if (text.value === sent) text.value = ''
      remember()
      problem = ''
    } else {
      problem = WHY[answer && answer.reason] || ''
    }
    grow()
    renderFoot()
    fit()
  })

  text.addEventListener('input', () => { problem = ''; remember(); grow(); renderFoot() })
  text.addEventListener('keydown', (event) => {
    // Enter that belongs to an input method composing a character is not ours.
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      keep()
    }
  })
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') api.command({ type: 'hide' }) })
  window.addEventListener('focus', () => { text.focus(); text.setSelectionRange(text.value.length, text.value.length); fit() })

  new ResizeObserver(fit).observe(document.body)
  const draw = (next) => {
    if (next) {
      state = next
      switchScope(next.notes && next.notes.scope)
    }
    renderFoot()
    fit()
  }
  api.onState(draw)
  api.ready().then((next) => { draw(next); grow(); text.focus() })
})()
