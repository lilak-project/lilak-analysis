import { useEffect, useState } from 'react'
import { useLang } from 'lilak-ui'
import { get, post, put } from '../../api'

/* ──────────────────────────────────────────────────────────────────────────
 * StorageSettings — manager-only storage admin, moved out of the Files 탭 into
 * the Settings 탭. Shows the SERVER disk capacity (how much is left), the global
 * default + shared quotas, and a per-user usage/quota table. Managers themselves
 * are unlimited (backend skips the quota gate for them). Routes: /api/files/admin/*.
 * ────────────────────────────────────────────────────────────────────────── */

const MB = 1024 * 1024
const fmt = (b) => (b == null ? '—' : b >= 1024 * MB ? (b / 1024 / MB).toFixed(2) + ' GB'
  : b >= MB ? (b / MB).toFixed(1) + ' MB' : b >= 1024 ? (b / 1024).toFixed(0) + ' KB' : (b || 0) + ' B')

export default function StorageSettings() {
  const { t } = useLang()
  const [data, setData] = useState(null)   // {settings, shared, users, disk, service_bytes}
  const [g, setG] = useState(null)         // editable global form (MB)
  const [rows, setRows] = useState({})     // per-user quota buffers (MB)
  const [confirm, setConfirm] = useState('') // user_key armed for purge
  const [msg, setMsg] = useState('')
  const [mounts, setMounts] = useState([])   // system mounts editable buffer
  const [newMount, setNewMount] = useState({ name: '', path: '', ro: true })

  const flash = (m) => { setMsg(m); setTimeout(() => setMsg(''), 2500) }
  const load = () => get('/api/files/admin').then((d) => {
    setData(d)
    setG({
      quota_mb: Math.round(d.settings.user_quota_bytes / MB),
      shared_mb: Math.round(d.settings.shared_quota_bytes / MB),
    })
    const buf = {}
    for (const u of (d.users || []))
      buf[u.user_key] = u.override.user_quota_bytes ? Math.round(u.override.user_quota_bytes / MB) : ''
    setRows(buf)
    setMounts(d.mounts || [])
  }).catch((e) => setMsg(String(e.message || e)))
  useEffect(() => { load() }, [])

  async function saveMounts(next) {
    try {
      const d = await put('/api/files/admin/mounts', { mounts: next.map((m) => ({ name: m.name, path: m.path, ro: m.ro })) })
      flash(t('fadm_saved')); setMounts(d.mounts || []); load()
    } catch (e) { flash(e.message || String(e)) }
  }
  const addMount = () => {
    if (!newMount.name.trim() || !newMount.path.trim()) return
    saveMounts([...mounts, newMount]); setNewMount({ name: '', path: '', ro: true })
  }
  const removeMount = (name) => saveMounts(mounts.filter((m) => m.name !== name))
  const toggleRo = (name) => saveMounts(mounts.map((m) => m.name === name ? { ...m, ro: !m.ro } : m))

  async function saveGlobal() {
    try {
      await put('/api/files/admin/settings', {
        user_quota_bytes: Math.round(+g.quota_mb * MB),
        shared_quota_bytes: Math.round(+g.shared_mb * MB),
      })
      flash(t('fadm_saved')); load()
    } catch (e) { flash(e.message || String(e)) }
  }
  async function saveUser(key) {
    const v = rows[key]
    try {
      await put('/api/files/admin/user-limit', {
        user_key: key, user_quota_bytes: v === '' ? null : Math.round(+v * MB),
      })
      flash(t('fadm_saved')); load()
    } catch (e) { flash(e.message || String(e)) }
  }
  async function purgeUser(key) {
    setConfirm('')
    try { const x = await post('/api/files/admin/clean', { user_key: key }); flash(fmt(x.bytes_freed) + ' ' + t('fadm_freed')); load() }
    catch (e) { flash(e.message || String(e)) }
  }
  // jump into a user's workspace in the Files 탭 (cross-tab event → Shell + FilesTab)
  const browse = (key) => window.dispatchEvent(new CustomEvent('analysis:open-files', { detail: { path: 'users/' + key } }))

  if (!data || !g) return <div className="fvplaceholder">{msg || '…'}</div>

  const disk = data.disk
  const pct = disk && disk.total ? Math.min(100, Math.round((disk.used / disk.total) * 100)) : 0

  return (
    <div className="admintab">
      <div className="anhead">
        <span className="antitle">{t('fadm_title')}</span>
        <span className="anmsg">{msg}</span>
        <button className="sbtn" onClick={load}>{t('files_refresh')}</button>
      </div>

      {/* server disk capacity */}
      <div className="admsect">
        <div className="slabel">{t('sto_server_disk')}</div>
        <div className="stodisk">
          <div className="stobar"><span className={`stobarfill ${pct >= 90 ? 'hot' : ''}`} style={{ width: pct + '%' }} /></div>
          <div className="stostats">
            <span><b>{fmt(disk?.free)}</b> {t('sto_free')}</span>
            <span className="dnote">{t('sto_used')} {fmt(disk?.used)} / {fmt(disk?.total)} ({pct}%)</span>
            <span className="dnote">{t('sto_service_use')}: {fmt(data.service_bytes)}</span>
          </div>
        </div>
      </div>

      <div className="admsect">
        <div className="slabel">{t('fadm_globals')}</div>
        <div className="admgrid">
          <label>{t('fadm_user_quota')}
            <input type="number" value={g.quota_mb}
              onChange={(e) => setG({ ...g, quota_mb: e.target.value })} /></label>
          <label>{t('fadm_shared_quota')}
            <input type="number" value={g.shared_mb}
              onChange={(e) => setG({ ...g, shared_mb: e.target.value })} /></label>
          <button className="sbtn go" onClick={saveGlobal}>{t('files_save')}</button>
          <span className="dnote">{t('fadm_shared_now')}: {fmt(data.shared.bytes)} / {fmt(data.shared.quota_bytes)}</span>
        </div>
        <div className="dnote" style={{ marginTop: 6 }}>{t('sto_manager_note')}</div>
      </div>

      {/* system mounts — host dirs exposed read-only as a `system/<name>` root */}
      <div className="admsect">
        <div className="slabel">{t('sto_mounts')}</div>
        <div className="usertable" style={{ marginTop: 8 }}>
          <div className="urow uhead">
            <span className="ucell">{t('sto_mount_name')}</span>
            <span className="ucell wide">{t('sto_mount_path')}</span>
            <span className="ucell">{t('sto_mount_ro')}</span>
            <span className="ucell acts"></span>
          </div>
          {mounts.length === 0 && <div className="dnote">{t('sto_mount_none')}</div>}
          {mounts.map((m) => (
            <div className="urow" key={m.name}>
              <span className="ucell">{m.name}</span>
              <span className={`ucell wide ${m.exists ? '' : 'over'}`} title={m.path}>
                {m.path}{m.exists ? '' : ' — ' + t('sto_mount_missing')}</span>
              <span className="ucell">
                <button className={`sbtn ${m.ro ? '' : 'go'}`} title={t('sto_mount_ro')}
                  onClick={() => toggleRo(m.name)}>{m.ro ? 'RO' : 'RW'}</button>
              </span>
              <span className="ucell acts">
                <button className="sbtn stop" onClick={() => removeMount(m.name)}>{t('files_delete')}</button>
              </span>
            </div>
          ))}
          <div className="urow">
            <input className="ucell" placeholder={t('sto_mount_name')} value={newMount.name}
              onChange={(e) => setNewMount((s) => ({ ...s, name: e.target.value }))} />
            <input className="ucell wide" placeholder="/Users/jungwoo/data" value={newMount.path}
              onChange={(e) => setNewMount((s) => ({ ...s, path: e.target.value }))}
              onKeyDown={(e) => { if (e.key === 'Enter') addMount() }} />
            <label className="ucell" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={newMount.ro}
                onChange={(e) => setNewMount((s) => ({ ...s, ro: e.target.checked }))} /> {t('sto_mount_ro')}
            </label>
            <span className="ucell acts"><button className="sbtn go" onClick={addMount}>{t('sto_mount_add')}</button></span>
          </div>
        </div>
        <div className="dnote" style={{ marginTop: 8 }}>{t('sto_mount_note')}</div>
      </div>

      <div className="admsect">
        <div className="slabel">{t('fadm_users')}</div>
        <div className="usertable">
          <div className="urow uhead">
            <span className="ucell wide">{t('fadm_col_user')}</span>
            <span className="ucell">{t('fadm_col_usage')}</span>
            <span className="ucell">{t('fadm_col_quota')}</span>
            <span className="ucell acts"></span>
          </div>
          {(data.users || []).length === 0 && <div className="dnote">{t('fadm_no_users')}</div>}
          {(data.users || []).map((u) => {
            const over = u.bytes >= u.quota_bytes
            return (
              <div className="urow" key={u.user_key}>
                <span className="ucell wide" title={`${u.email || ''}\n${u.user_key}`}>
                  {u.name || u.username || u.user_key.split('-')[0]}</span>
                <span className={`ucell ${over ? 'over' : ''}`}>{fmt(u.bytes)} / {fmt(u.quota_bytes)}</span>
                <input className="ucell" type="number" placeholder={t('fadm_default_ph')} value={rows[u.user_key] ?? ''}
                  onChange={(e) => setRows((s) => ({ ...s, [u.user_key]: e.target.value }))}
                  onKeyDown={(e) => { if (e.key === 'Enter') saveUser(u.user_key) }} />
                <span className="ucell acts">
                  <button className="sbtn" onClick={() => saveUser(u.user_key)}>{t('files_save')}</button>
                  <button className="sbtn" onClick={() => browse(u.user_key)}>{t('fadm_browse')}</button>
                  <button className={`sbtn ${confirm === u.user_key ? 'stop' : ''}`}
                    onClick={() => (confirm === u.user_key ? purgeUser(u.user_key) : setConfirm(u.user_key))}>
                    {confirm === u.user_key ? t('files_delete_sure') : t('fadm_purge')}</button>
                </span>
              </div>
            )
          })}
        </div>
        <div className="dnote" style={{ marginTop: 8 }}>{t('fadm_quota_note')}</div>
      </div>
    </div>
  )
}
