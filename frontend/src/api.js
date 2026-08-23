const BASE = '/api'

function token() {
  return localStorage.getItem('cms_token')
}

// Global error channel: the api layer emits these so a ToastHost can surface
// failures even when a component swallows the rejection (.catch(() => {})).
export function notifyError(message) {
  try { window.dispatchEvent(new CustomEvent('cms:toast', { detail: { kind: 'error', message } })) }
  catch { /* SSR / no window */ }
}
export function notify(message, kind = 'info') {
  try { window.dispatchEvent(new CustomEvent('cms:toast', { detail: { kind, message } })) }
  catch { /* no window */ }
}

async function request(path, options = {}) {
  const headers = { ...(options.headers || {}) }
  if (options.body && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(options.body)
  }
  if (token()) headers['Authorization'] = `Bearer ${token()}`
  let res
  try {
    res = await fetch(BASE + path, { ...options, headers })
  } catch (netErr) {
    // Network/connection failure — surface globally so a page can't silently
    // render half-empty when the server is unreachable.
    notifyError(`Can't reach the server — check your connection. (${path})`)
    throw netErr
  }
  // The session slides: once a token is past halfway through its life the
  // server returns a replacement on the next request, and we swap it in. The
  // token is deliberately short-lived (it lives in localStorage), so without
  // this an active user would be thrown back to the login screen mid-draft
  // every hour. Nothing schedules this — it rides on requests the app was
  // making anyway, so an idle tab lets its session lapse.
  const refreshed = res.headers.get('X-Refresh-Token')
  if (refreshed) {
    try { localStorage.setItem('cms_token', refreshed) } catch { /* storage blocked */ }
  }
  if (res.status === 401) {
    localStorage.removeItem('cms_token')
    localStorage.removeItem('cms_user')
    if (!path.startsWith('/auth/login')) window.location.href = '/login'
  }
  if (!res.ok) {
    let detail = res.statusText
    try {
      const data = await res.json()
      detail = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail)
    } catch { /* not json */ }
    // Server-side faults (5xx) are never "expected" — surface them globally even
    // when the caller swallows the error. 4xx are usually handled in-context.
    if (res.status >= 500) notifyError(`${detail || 'Server error'} (${path})`)
    throw new Error(detail)
  }
  const type = res.headers.get('content-type') || ''
  if (type.includes('application/json')) return res.json()
  return res
}

export const api = {
  get: (path) => request(path),
  post: (path, body) => request(path, { method: 'POST', body }),
  put: (path, body) => request(path, { method: 'PUT', body }),
  patch: (path, body) => request(path, { method: 'PATCH', body }),
  del: (path) => request(path, { method: 'DELETE' }),
  async download(path, filename) {
    const res = await request(path)
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
  },
  fileUrl(path) {
    return BASE + path
  },
  // Fetch a protected file (sends the auth header) and return an object URL +
  // its content type, for inline preview. Caller must revoke the URL.
  async blobUrl(path) {
    const res = await request(path)
    const contentType = res.headers.get('content-type') || ''
    const blob = await res.blob()
    return { url: URL.createObjectURL(blob), contentType }
  },
  authHeader() {
    return { Authorization: `Bearer ${token()}` }
  },
}
