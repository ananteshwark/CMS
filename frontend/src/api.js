const BASE = '/api'

function token() {
  return localStorage.getItem('cms_token')
}

async function request(path, options = {}) {
  const headers = { ...(options.headers || {}) }
  if (options.body && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(options.body)
  }
  if (token()) headers['Authorization'] = `Bearer ${token()}`
  const res = await fetch(BASE + path, { ...options, headers })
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
