/*
 * The Word task pane.
 *
 * Plain script, no build step: it is served by the same Python process that
 * serves the API, and adding a bundler to produce two hundred lines would mean
 * the add-in could not be changed without rebuilding the backend image.
 *
 * Everything that talks to Word goes through `insertParagraphs` at the bottom,
 * so the rest is a small HTTP client and some DOM.
 *
 * What happens inside Word is not tested, because there is no Word to test it
 * in — see docs/WORD_ADDIN.md, which says so in the same words. The four
 * properties of this file that can be checked without Word are checked, in
 * tests/test_word_addin.py: that it never writes innerHTML, that it loads
 * Office.js from this server rather than Microsoft's CDN, that it sends the
 * header the API reads, and that it drops the credential on a 401.
 */
(function () {
  'use strict'

  // Same origin as the page: the manifest's AppDomain is this server, and a
  // pane that called anywhere else would be refused by Word anyway.
  var API = '/api/addin'
  var STORAGE_KEY = 'cms_addin_token'

  // ---- credential -------------------------------------------------------
  // Office.context.document.settings would tie the credential to one document,
  // which is wrong: it belongs to this installation of Word, not to the file
  // that happened to be open when somebody paired. localStorage in the pane's
  // own origin is per-machine, which is what it should be.
  function readToken () {
    try { return localStorage.getItem(STORAGE_KEY) } catch (e) { return null }
  }
  function writeToken (value) {
    try {
      if (value) localStorage.setItem(STORAGE_KEY, value)
      else localStorage.removeItem(STORAGE_KEY)
    } catch (e) { /* private mode: the pane still works for this session */ }
  }

  // ---- http -------------------------------------------------------------
  function request (path, options) {
    var opts = options || {}
    var headers = { 'Content-Type': 'application/json' }
    var token = readToken()
    if (token) headers['X-CMS-Addin-Token'] = token
    return fetch(API + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (res) {
      if (res.status === 401) {
        // Revoked from the account page, or the person was deactivated. Drop
        // the credential and show the pairing screen rather than leaving a
        // pane that silently fails every action.
        writeToken(null)
        show('pairing')
        throw new Error('This computer is no longer connected. Pair it again.')
      }
      return res.json().catch(function () { return {} }).then(function (body) {
        if (!res.ok) throw new Error(body.detail || ('Request failed (' + res.status + ')'))
        return body
      })
    })
  }

  // ---- view -------------------------------------------------------------
  function $ (id) { return document.getElementById(id) }

  function show (which) {
    ;['loading', 'pairing', 'paired'].forEach(function (name) {
      $(name).hidden = name !== which
    })
  }

  function setError (el, message) {
    if (!message) { el.hidden = true; el.textContent = ''; return }
    el.hidden = false
    el.textContent = message
  }

  // ---- pairing ----------------------------------------------------------
  function pair () {
    var code = ($('code').value || '').trim().toUpperCase()
    setError($('pair-error'), '')
    if (!code) { setError($('pair-error'), 'Enter the code from the CMS.'); return }
    var label = 'Word'
    try {
      // Word tells us the platform; it makes the device list readable when
      // somebody has paired three machines.
      if (window.Office && Office.context && Office.context.platform) {
        label = 'Word (' + Office.context.platform + ')'
      }
    } catch (e) { /* not in Word: the default is fine */ }

    request('/pair/claim', { method: 'POST', body: { code: code, label: label } })
      .then(function (body) {
        writeToken(body.token)
        $('code').value = ''
        return start()
      })
      .catch(function (err) { setError($('pair-error'), err.message) })
  }

  function unpair () {
    // Local only. Revoking server-side is done from the account page, where
    // the person is signed in and can see every device they have paired.
    writeToken(null)
    show('pairing')
  }

  // ---- content ----------------------------------------------------------
  function renderClauses (rows) {
    var list = $('clauses')
    list.textContent = ''
    if (!rows.length) { $('clause-status').textContent = 'No clauses match.'; return }
    $('clause-status').textContent = ''
    rows.forEach(function (c) {
      var li = document.createElement('li')

      var head = document.createElement('div')
      head.className = 'item-head'
      var title = document.createElement('strong')
      title.textContent = c.title || c.clause_type
      head.appendChild(title)
      if (c.approved) {
        var badge = document.createElement('span')
        badge.className = 'badge ok'
        badge.textContent = 'approved'
        head.appendChild(badge)
      }
      if (c.playbook_tier) {
        var tier = document.createElement('span')
        tier.className = 'badge'
        tier.textContent = c.playbook_tier
        head.appendChild(tier)
      }
      li.appendChild(head)

      var body = document.createElement('p')
      body.className = 'excerpt'
      // textContent, never innerHTML: clause text is whatever was learned from
      // a real contract, and this pane has the document open.
      body.textContent = (c.body || '').slice(0, 220)
      li.appendChild(body)

      var insert = document.createElement('button')
      insert.type = 'button'
      insert.textContent = 'Insert at cursor'
      insert.addEventListener('click', function () {
        insertParagraphs((c.body || '').split('\n'))
          .catch(function (err) { setError($('error'), err.message) })
      })
      li.appendChild(insert)

      list.appendChild(li)
    })
  }

  function renderDrafts (rows) {
    var list = $('drafts')
    list.textContent = ''
    if (!rows.length) { $('draft-status').textContent = 'No drafts yet.'; return }
    $('draft-status').textContent = ''
    rows.forEach(function (d) {
      var li = document.createElement('li')
      var head = document.createElement('div')
      head.className = 'item-head'
      var title = document.createElement('strong')
      title.textContent = d.title
      head.appendChild(title)
      var status = document.createElement('span')
      status.className = 'badge'
      status.textContent = d.status
      head.appendChild(status)
      li.appendChild(head)

      var insert = document.createElement('button')
      insert.type = 'button'
      insert.textContent = 'Insert into document'
      insert.addEventListener('click', function () {
        request('/drafts/' + d.id + '/text')
          .then(function (body) { return insertParagraphs(body.paragraphs || []) })
          .catch(function (err) { setError($('error'), err.message) })
      })
      li.appendChild(insert)
      list.appendChild(li)
    })
  }

  function loadClauses () {
    var q = ($('q').value || '').trim()
    $('clause-status').textContent = 'Searching…'
    request('/clauses' + (q ? '?q=' + encodeURIComponent(q) : ''))
      .then(renderClauses)
      .catch(function (err) { $('clause-status').textContent = ''; setError($('error'), err.message) })
  }

  function loadDrafts () {
    $('draft-status').textContent = 'Loading…'
    request('/drafts')
      .then(renderDrafts)
      .catch(function (err) { $('draft-status').textContent = ''; setError($('error'), err.message) })
  }

  // ---- Word -------------------------------------------------------------
  // The only part that touches the document. Kept in one place so the rest of
  // this file runs in a plain browser, where it can be tested.
  function insertParagraphs (paragraphs) {
    var lines = (paragraphs || []).filter(function (p) { return p !== null && p !== undefined })
    if (!lines.length) return Promise.resolve()
    if (!window.Word || !Word.run) {
      return Promise.reject(new Error('This only works inside Word.'))
    }
    return Word.run(function (context) {
      var range = context.document.getSelection()
      // Insert after the selection and walk forward, so the paragraphs end up
      // in the order they were written rather than reversed.
      var anchor = range
      lines.forEach(function (line) {
        anchor = anchor.insertParagraph(line, Word.InsertLocation.after)
      })
      return context.sync()
    })
  }

  // ---- start ------------------------------------------------------------
  function start () {
    if (!readToken()) { show('pairing'); return Promise.resolve() }
    return request('/me')
      .then(function (me) {
        $('who').textContent = me.name + ' · ' + me.role
        show('paired')
        loadClauses()
        loadDrafts()
      })
      .catch(function () { /* request() has already shown the pairing screen */ })
  }

  function wire () {
    $('pair-btn').addEventListener('click', pair)
    $('code').addEventListener('keydown', function (e) { if (e.key === 'Enter') pair() })
    $('unpair-btn').addEventListener('click', unpair)
    $('search-btn').addEventListener('click', loadClauses)
    $('q').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadClauses() })
    start()
  }

  // Office.onReady when hosted in Word; DOM ready when opened in a browser,
  // which is how the pairing screen can be looked at without Word.
  if (window.Office && Office.onReady) Office.onReady(wire)
  else if (document.readyState !== 'loading') wire()
  else document.addEventListener('DOMContentLoaded', wire)

  // For the tests. Nothing in the pane reads this.
  window.__cmsAddin = {
    request: request,
    insertParagraphs: insertParagraphs,
    readToken: readToken,
    writeToken: writeToken,
    renderClauses: renderClauses,
    renderDrafts: renderDrafts
  }
})()
