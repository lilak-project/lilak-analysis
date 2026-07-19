// Single chokepoint for backend calls: portal base-path + SSO bearer token.
const PORTAL_BASE = (typeof window !== 'undefined' && window.__PORTAL_BASE__) || ''

export function token() {
  if (typeof localStorage === 'undefined') return null
  return localStorage.getItem('lilak_portal_token') || localStorage.getItem('elog_token')
}
function authHeaders(extra) {
  const t = token()
  return { ...(extra || {}), ...(t ? { Authorization: `Bearer ${t}` } : {}) }
}
export function apiURL(path) {
  if (/^https?:\/\//.test(path)) return path
  if (PORTAL_BASE && path.startsWith(PORTAL_BASE + '/')) return path
  return PORTAL_BASE + path
}
export async function get(url) {
  const res = await fetch(apiURL(url), { headers: authHeaders() })
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return res.json()
}
export async function post(url, body) {
  const res = await fetch(apiURL(url), { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body ?? {}) })
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return res.json()
}
export async function put(url, body) {
  const res = await fetch(apiURL(url), { method: 'PUT', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body ?? {}) })
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return res.json()
}
// multipart POST (uploads) — browser sets the boundary; don't set Content-Type.
export async function postForm(url, formData) {
  const res = await fetch(apiURL(url), { method: 'POST', headers: authHeaders(), body: formData })
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return res.json()
}
// Authenticated blob download → browser save dialog. GET by default; pass a JSON
// body to POST (zip bundles).
export async function downloadBlob(url, filename, body) {
  const res = await fetch(apiURL(url), body
    ? { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) }
    : { headers: authHeaders() })
  if (!res.ok) throw new Error(`download ${res.status}`)
  const obj = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = obj; a.download = filename
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(obj), 2000)
}
// The portal cover UI lives one level up from this service's base.
export function portalHome() { return PORTAL_BASE ? PORTAL_BASE.replace(/\/p\/[^/]+$/, '/') || '/' : '/' }
