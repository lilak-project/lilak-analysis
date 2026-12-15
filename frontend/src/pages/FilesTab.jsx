import { useEffect, useRef, useState } from 'react'
import { RailNav, Icon, useLang, useBookmarks } from 'lilak-ui'
import { get, post, postForm, downloadBlob } from '../api'

/* ──────────────────────────────────────────────────────────────────────────
 * Files tab — per-user workspace + shared folders (backend: files.py).
 * UX ported from nptoy's FilesTab (left icon rail → browser panel → wide
 * preview), rebuilt kit-native, plus WRITE features nptoy lacked: upload,
 * new folder / new text file, rename, inline text editing, copy-to (the
 * share mechanism), and a manager admin panel (usage + quotas).
 *
 * Virtual roots (backend enforces all permissions; UI only mirrors them):
 *   home/…    my workspace        shared/…  shared folders
 *   users/…   every workspace     (managers only)
 * ────────────────────────────────────────────────────────────────────────── */

const MB = 1024 * 1024
const fmt = (b) => (b == null ? '' : b >= 1024 * MB ? (b / 1024 / MB).toFixed(2) + ' GB'
  : b >= MB ? (b / MB).toFixed(1) + ' MB' : b >= 1024 ? (b / 1024).toFixed(0) + ' KB' : b + ' B')
const fmtTime = (t) => (t ? new Date(t * 1000).toLocaleString() : '')

const filesList = (p = '') => get('/api/files' + (p ? `?path=${encodeURIComponent(p)}` : ''))
const filesRead = (p) => get('/api/files/read?path=' + encodeURIComponent(p))

// Favorites live in the kit bookmark store (localStorage, per-app scope set in
// main.jsx). Id encodes the kind so the panel can render without a stat call:
//   files:d:<path> (folder) · files:f:<path> (file)
const favId = (e) => `files:${e.is_dir ? 'd' : 'f'}:${e.path}`
const favParse = (id) => {
  const m = /^files:([df]):(.+)$/.exec(id)
  return m ? { is_dir: m[1] === 'd', path: m[2], name: m[2].split('/').pop() } : null
}

export default function FilesTab({ active = true }) {
  const { t } = useLang()
  const [dir, setDir] = useState(null)          // {path, entries, usage, quota, writable, …}
  const [preview, setPreview] = useState(null)  // opened file info
  const [sel, setSel] = useState(new Set())
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const [sortKey, setSortKey] = useState('mtime')
  const [sortDir, setSortDir] = useState('desc')
  const [showFiles, setShowFiles] = useState(true)
  const [wide, setWide] = useState(false)        // widened browser panel
  const [showFav, setShowFav] = useState(false)
  const bm = useBookmarks()
  const favs = [...bm.all].map(favParse).filter(Boolean)
  const [me, setMe] = useState(null)            // /api/whoami
  const [editing, setEditing] = useState(null)  // {path, text, isNew}
  const [prompt, setPrompt] = useState(null)    // {type:'folder'|'file'|'rename'|'sharedfolder', value}
  const [confirmDel, setConfirmDel] = useState(false)
  const [copyMode, setCopyMode] = useState(null) // {paths} — browse to a folder, then copy
  const [expanded, setExpanded] = useState(() => new Set())  // tree-expanded dir paths
  const [kids, setKids] = useState({})           // dir path -> child entries (tree cache)
  const [folderInfo, setFolderInfo] = useState(null) // single-clicked dir: {entry, children|null}
  const pathRef = useRef('')
  const anchorRef = useRef(-1)
  const fileInput = useRef(null)

  const flash = (m) => { setMsg(m); setTimeout(() => setMsg(''), 2500) }
  const fail = (e) => setErr(String(e.message || e))

  // "favorites" is a synthetic root — a virtual folder listing the bookmarked
  // files/folders (kit bookmark store), so favorites live in the tree too.
  const FAV = 'favorites'
  const favEntries = favs.map((f) => ({ name: f.name, path: f.path, is_dir: f.is_dir, fav: true }))
  const childrenOf = (e) => (e.path === FAV ? favEntries : kids[e.path])

  const loadChildren = (path) => {
    if (path === FAV) { setKids((k) => ({ ...k, [FAV]: favEntries })); return Promise.resolve(favEntries) }
    return filesList(path).then((d) => { setKids((k) => ({ ...k, [path]: d.entries })); return d.entries }).catch(fail)
  }
  const toggleExpand = (path) => {
    setExpanded((s) => { const n = new Set(s); n.has(path) ? n.delete(path) : n.add(path); return n })
    if (path !== FAV && !kids[path]) loadChildren(path)
  }

  const open = (path = '') => {
    pathRef.current = path
    setErr(''); setSel(new Set()); setPreview(null); setFolderInfo(null); setConfirmDel(false)
    setPrompt(null); setEditing(null); anchorRef.current = -1
    if (path === FAV) { setDir({ path: FAV, entries: favEntries, usage: dir?.usage || 0, quota: dir?.quota || 0, writable: false }); return }
    filesList(path).then(setDir).catch(fail)
  }
  const refresh = (keep = false) => {
    setErr(''); setConfirmDel(false)
    filesList(pathRef.current).then((d) => {
      setDir(d)
      if (!keep) { setSel(new Set()); setPreview(null); setFolderInfo(null) }
    }).catch(fail)
    // keep expanded tree nodes fresh too
    for (const p of expanded) if (kids[p]) loadChildren(p)
  }
  useEffect(() => { open(''); get('/api/whoami').then(setMe).catch(() => {}) }, [])
  useEffect(() => { if (active) refresh(true) }, [active]) // eslint-disable-line react-hooks/exhaustive-deps
  // Settings → Storage "browse" jumps here and opens a user's workspace.
  useEffect(() => {
    const h = (e) => { const p = e.detail?.path; if (p) { setShowFiles(true); setShowFav(false); open(p) } }
    window.addEventListener('analysis:open-files', h)
    return () => window.removeEventListener('analysis:open-files', h)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── sorting (dirs first, roots pinned) ────────────────────────────────────
  const clickSort = (k) => {
    if (k === sortKey) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else { setSortKey(k); setSortDir(k === 'name' ? 'asc' : 'desc') }
  }
  const cmp = (a, b) => {
    let r
    if (sortKey === 'size') r = (a.size || 0) - (b.size || 0)
    else if (sortKey === 'mtime') r = (a.mtime || 0) - (b.mtime || 0)
    else r = a.name.toLowerCase().localeCompare(b.name.toLowerCase())
    return sortDir === 'asc' ? r : -r
  }
  const sortEntries = (list) => [...list].sort((a, b) => (a.is_dir === b.is_dir ? cmp(a, b) : a.is_dir ? -1 : 1))
  // Flatten the tree (current dir + expanded subfolders) into the visible rows.
  const rows = []
  const pushLevel = (list, depth) => {
    for (const e of sortEntries(list)) {
      rows.push({ e, depth })
      if (e.is_dir && expanded.has(e.path) && childrenOf(e)) pushLevel(childrenOf(e), depth + 1)
    }
  }
  // at the virtual root, append the synthetic favorites folder
  const favRoot = (dir && dir.path === '') ? [{ name: FAV, path: FAV, is_dir: true, root: true, size: favs.length }] : []
  if (dir) pushLevel([...dir.entries, ...favRoot], 0)
  const entries = rows.map((r) => r.e)
  const newest = (dir ? dir.entries : []).reduce(
    (m, e) => (!e.is_dir && (!m || (e.mtime || 0) > (m.mtime || 0)) ? e : m), null)

  const ROOT_LABEL = { home: t('files_home'), shared: t('files_shared'), users: t('files_users'), favorites: t('files_favorites'), system: t('files_system') }
  const ROOT_ICON = { home: 'home', shared: 'users', users: 'key', favorites: 'star', system: 'link' }

  // ── selection ─────────────────────────────────────────────────────────────
  const rowClick = (entry, i, ev) => {
    setConfirmDel(false); setEditing(null)
    if (copyMode) { if (entry.is_dir) open(entry.path); return }  // copy mode: navigate only
    if (ev.shiftKey && anchorRef.current >= 0 && entries.length) {
      const [a, b] = [anchorRef.current, i].sort((x, y) => x - y)
      setSel(new Set(entries.slice(a, b + 1).map((e) => e.path)))
      setPreview(null); setFolderInfo(null); return
    }
    if (ev.metaKey || ev.ctrlKey) {
      setSel((prev) => {
        const n = new Set(prev)
        n.has(entry.path) ? n.delete(entry.path) : n.add(entry.path)
        return n
      })
      anchorRef.current = i; setPreview(null); setFolderInfo(null); return
    }
    if (entry.is_dir) {
      // single click = select + show the folder summary on the right (no navigation)
      anchorRef.current = i
      setSel(new Set([entry.path])); setPreview(null)
      setFolderInfo({ entry, children: kids[entry.path] || null })
      loadChildren(entry.path).then((list) =>
        setFolderInfo((f) => (f && f.entry.path === entry.path ? { entry, children: list || [] } : f)))
      return
    }
    anchorRef.current = i
    setSel(new Set([entry.path])); setFolderInfo(null)
    filesRead(entry.path).then(setPreview).catch(fail)
  }
  // double click a folder = expand/collapse its subtree (same as the chevron)
  const rowDouble = (entry) => {
    if (!copyMode && entry.is_dir) toggleExpand(entry.path)
  }

  // ── actions ───────────────────────────────────────────────────────────────
  const run = async (fn, done) => {
    setBusy(true); setErr('')
    try { const r = await fn(); done?.(r); refresh(true) }
    catch (e) { fail(e) }
    finally { setBusy(false) }
  }
  const doDelete = (paths) => run(() => post('/api/files/delete', { paths }),
    (r) => { setSel(new Set()); setPreview(null); flash(t('files_deleted') + ' · ' + fmt(r.bytes_freed)) })
  const doZip = (paths) => downloadBlob('/api/files/zip', 'files.zip', { paths }).catch(fail)
  const doDownload = (p) => downloadBlob('/api/files/download?path=' + encodeURIComponent(p), p.split('/').pop()).catch(fail)
  // Write target: the single selected folder if there is one, else the current dir.
  // (Folders no longer navigate on click, so "select folder → upload" must work.)
  const selDirEntry = () => {
    if (sel.size !== 1) return null
    const e = entries.find((x) => sel.has(x.path))
    if (!e || !e.is_dir) return null
    if (e.root && e.path !== 'home' && e.path !== 'shared') return null  // users/favorites: not a write target
    return e
  }
  const writeTarget = () => (selDirEntry() ? selDirEntry().path : (dir?.path ?? ''))
  const sharedRootTarget = writeTarget() === 'shared'   // new folder here = new SHARED folder
  const canWrite = !!dir && writeTarget() !== '' && !sharedRootTarget
    && writeTarget() !== 'users' && writeTarget() !== 'favorites'
    && (selDirEntry() ? true : !!dir.writable)
  const canFolder = canWrite || sharedRootTarget

  const doUpload = (files) => {
    if (!files?.length) return
    const fd = new FormData()
    fd.append('path', writeTarget())
    for (const f of files) fd.append('files', f)
    run(() => postForm('/api/files/upload', fd), (r) => flash(t('files_uploaded') + ' · ' + r.saved.join(', ')))
  }
  const submitPrompt = () => {
    const v = (prompt?.value || '').trim()
    if (!v) { setPrompt(null); return }
    if (prompt.type === 'folder') {
      if (prompt.shared) run(() => post('/api/files/shared', { name: v, open: false }))
      else run(() => post('/api/files/mkdir', { path: prompt.target ?? dir.path, name: v }))
    }
    else if (prompt.type === 'file') { setEditing({ path: (prompt.target ?? dir.path) + '/' + v, text: '', isNew: true }); setPreview(null); setFolderInfo(null) }
    else if (prompt.type === 'rename') run(() => post('/api/files/rename', { path: prompt.target, name: v }),
      () => { setPreview(null); setSel(new Set()) })
    setPrompt(null)
  }
  const saveEdit = () => run(() => post('/api/files/save', { path: editing.path, content: editing.text }),
    () => { flash(t('files_saved')); const p = editing.path; setEditing(null); filesRead(p).then(setPreview).catch(() => {}) })

  // copy: no popup — the browser panel itself becomes the destination picker.
  // Jump to the virtual root so home / shared (the old popup's targets) are right
  // there; inside shared the 새 공유 폴더 tool still works, so sharing is intact.
  // `from` remembers where copy started so cancel can return there.
  const enterCopy = (paths) => {
    setCopyMode({ paths, from: pathRef.current }); setConfirmDel(false); setShowFiles(true); open('')
  }
  const cancelCopy = () => { const back = copyMode?.from ?? ''; setCopyMode(null); open(back) }
  const doCopy = async () => {
    const paths = copyMode.paths
    setCopyMode(null)
    await run(() => post('/api/files/copy', { paths, dest: pathRef.current }),
      (r) => flash(t('files_copied') + ' · ' + r.copied.join(', ')))
  }

  // ── derived UI state ──────────────────────────────────────────────────────
  const parent = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
  const crumbs = dir ? ['', ...dir.path.split('/').filter(Boolean).reduce((a, seg) => {
    a.push(a.length ? a[a.length - 1] + '/' + seg : seg); return a
  }, [])] : ['']
  const selEntries = entries.filter((e) => sel.has(e.path))
  const selBytes = selEntries.reduce((a, e) => a + (e.size || 0), 0)
  const showBatch = sel.size >= 1 && !preview
  const arrow = (k) => (sortKey === k ? (sortDir === 'asc' ? ' ▲' : ' ▼') : '')
  const atRoot = dir && dir.path === ''
  const atSharedRoot = dir && dir.path === 'shared'
  const writable = !!(dir && dir.writable)
  const isManager = me?.role === 'manager'
  const overQuota = dir && dir.quota && dir.usage >= dir.quota

  // Exclusive rail: only one panel open at a time (re-click closes it).
  // (Storage/quota admin now lives in the Settings 탭, not here.)
  const railOpen = (which) => {
    setShowFiles(which === 'files' ? !showFiles : false)
    setShowFav(which === 'fav' ? !showFav : false)
  }
  const railItems = [
    { id: 'files', label: t('files_rail_files'), icon: 'folder', on: showFiles, onClick: () => railOpen('files') },
    { id: 'fav', label: t('files_rail_fav'), icon: 'star', on: showFav, onClick: () => railOpen('fav') },
  ]

  // Open a favorite: a FILE only fills the right-side preview (the favorites
  // panel stays, the files panel stays closed); a FOLDER switches to the files
  // panel (exclusive rail) and navigates there.
  const openFav = (f) => {
    if (f.is_dir) { setShowFav(false); setShowFiles(true); open(f.path); return }
    setErr('')
    filesRead(f.path).then(setPreview).catch(fail)
  }

  return (
    <div className="filesbrowse">
      <RailNav style={{ margin: '12px 0 12px 12px' }} items={railItems} />

      {/* ── browser panel ─────────────────────────────────────────────────── */}
      {showFiles && (
        <div className={`filespanel ${wide ? 'wide' : ''} ${copyMode ? 'copying' : ''}`}>
          <div className="fphead">
            <span className="fptitle">{t('files_title')}</span>
            {dir && (
              <span className={`filesusage ${overQuota ? 'over' : ''}`} title={t('files_usage_note')}>
                {fmt(dir.usage)}{dir.quota ? ` / ${fmt(dir.quota)}` : ''}
              </span>
            )}
            <button className="fpicon" title={wide ? t('files_narrow') : t('files_widen')} onClick={() => setWide((v) => !v)}>
              <Icon name={wide ? 'caret-left' : 'caret-right'} size={16} /></button>
            <button className="fpicon" title={t('files_refresh')} onClick={() => refresh(true)}><Icon name="refresh" size={16} /></button>
          </div>

          {dir && (
            <div className="filescrumb">
              {crumbs.map((c, i) => (
                <span key={c || 'root'}>
                  {i > 0 && <span className="crumbsep">/</span>}
                  <button className="crumb" onClick={() => open(c)}>
                    {i === 0 ? t('files_root') : (i === 1 ? (ROOT_LABEL[c] || c) : c.split('/').pop())}
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="filessort">
            <span className="filessortlbl">{t('files_sort')}</span>
            <button className={`sortbtn ${sortKey === 'name' ? 'on' : ''}`} onClick={() => clickSort('name')}>{t('files_sort_name')}{arrow('name')}</button>
            <button className={`sortbtn ${sortKey === 'size' ? 'on' : ''}`} onClick={() => clickSort('size')}>{t('files_sort_size')}{arrow('size')}</button>
            <button className={`sortbtn ${sortKey === 'mtime' ? 'on' : ''}`} onClick={() => clickSort('mtime')}>{t('files_sort_time')}{arrow('mtime')}</button>
          </div>

          {/* write toolbar — ALWAYS present so the click targets never move; the
              buttons disable when the target (selected folder, else current dir)
              isn't writable. */}
          <div className="filestools">
            <button className="ftool" disabled={busy || !canWrite} onClick={() => fileInput.current?.click()}>
              <Icon name="upload" size={14} /> {t('files_upload')}</button>
            {/* at the shared root, "new folder" creates a SHARED folder (same button) */}
            <button className="ftool" disabled={busy || !canFolder}
              title={sharedRootTarget ? t('files_new_shared') : t('files_new_folder')}
              onClick={() => setPrompt({ type: 'folder', value: '', target: writeTarget(), shared: sharedRootTarget })}>
              <Icon name="plus" size={14} /> {t('files_new_folder')}</button>
            <button className="ftool" disabled={busy || !canWrite}
              onClick={() => setPrompt({ type: 'file', value: '', target: writeTarget() })}>
              <Icon name="file" size={14} /> {t('files_new_file')}</button>
            <input ref={fileInput} type="file" multiple style={{ display: 'none' }}
              onChange={(e) => { doUpload([...e.target.files]); e.target.value = '' }} />
          </div>

          {prompt && (
            <div className="filesprompt">
              <input autoFocus value={prompt.value}
                placeholder={prompt.shared ? t('files_new_shared_ph') : t('files_name_ph')}
                onChange={(e) => setPrompt({ ...prompt, value: e.target.value })}
                onKeyDown={(e) => { if (e.key === 'Enter') submitPrompt(); if (e.key === 'Escape') setPrompt(null) }} />
              <button className="sbtn go" onClick={submitPrompt}>{t('files_ok')}</button>
              <button className="sbtn" onClick={() => setPrompt(null)}>{t('files_cancel')}</button>
            </div>
          )}

          <div className="fileslist">
            {dir && dir.path !== '' && (
              <button className="filerow up" onClick={() => open(parent(dir.path))}>
                <span className="fileicon"><Icon name="reply" size={16} /></span><span className="filename">..</span>
              </button>
            )}
            {rows.map(({ e, depth }, i) => (
              <button key={e.path}
                className={`filerow ${e.is_dir ? 'dir' : 'file'} ${sel.has(e.path) ? 'on' : ''}`}
                style={depth ? { paddingLeft: 10 + depth * 18 } : undefined}
                onClick={(ev) => rowClick(e, i, ev)} onDoubleClick={() => rowDouble(e)} title={e.name}>
                {e.is_dir ? (
                  <span role="button" tabIndex={-1} className="fchev"
                    onClick={(ev) => { ev.stopPropagation(); toggleExpand(e.path) }}>
                    <Icon name={expanded.has(e.path) ? 'caret-down' : 'caret-right'} size={12} />
                  </span>
                ) : (
                  <span className="fchev spacer" />
                )}
                <span className="fileicon">
                  <Icon name={e.root ? (ROOT_ICON[e.name] || 'folder') : e.is_dir ? 'folder' : 'file'}
                    size={16} weight={e.is_dir ? 'fill' : 'regular'} />
                </span>
                <span className="filename">{e.root ? (ROOT_LABEL[e.name] || e.name) : e.name}
                  {atSharedRoot && e.owner ? <span className="fowner"> · {e.owner}{e.open ? ' · ' + t('files_open_folder') : ''}</span> : null}
                </span>
                {e === newest && depth === 0 && <span className="newtag">{t('files_newest')}</span>}
                {!e.root && (
                  <span role="button" tabIndex={-1} className={`fstar ${bm.has(favId(e)) ? 'on' : ''}`}
                    title={t('files_fav_toggle')}
                    onClick={(ev) => { ev.stopPropagation(); bm.toggle(favId(e)) }}>
                    <Icon name="star" size={13} weight={bm.has(favId(e)) ? 'fill' : 'regular'} />
                  </span>
                )}
                <span className="filesize">{fmt(e.size)}</span>
              </button>
            ))}
            {dir && !entries.length && <div className="dnote">{t('files_empty')}</div>}
            {!dir && !err && <div className="dnote">{t('files_loading')}</div>}
            {err && <div className="dnote warn">⚠ {err}</div>}
            {msg && <div className="dnote ok">{msg}</div>}
          </div>

          {copyMode ? (
            <div className="filesel">
              <div className="fvname">{copyMode.paths.length}{t('files_n_selected')}</div>
              <div className="fvpath">{t('files_copy_nav')}</div>
              <div className="fvactions">
                <button className="sbtn go" disabled={busy || !writable || atRoot} title={dir?.path || ''}
                  onClick={doCopy}>{t('files_copy_here')}</button>
                <button className="sbtn" disabled={busy} onClick={cancelCopy}>{t('files_cancel')}</button>
              </div>
            </div>
          ) : showBatch ? (
            <div className="filesel">
              <div className="fvname">{sel.size}{t('files_n_selected')} · {fmt(selBytes)}</div>
              <div className="fvactions">
                <button className="sbtn go" disabled={busy} onClick={() => doZip([...sel])}>{t('files_zip')}</button>
                <button className="sbtn" disabled={busy} onClick={() => enterCopy([...sel])}>{t('files_copy')}</button>
                <button className={`sbtn ${confirmDel ? 'stop' : ''}`} disabled={busy}
                  onClick={() => (confirmDel ? doDelete([...sel]) : setConfirmDel(true))}>
                  {confirmDel ? t('files_delete_sure') : t('files_delete')}</button>
              </div>
            </div>
          ) : preview ? (
            <div className="filesel">
              <div className="fvname">{preview.name}</div>
              <div className="fvpath">{preview.path}</div>
              <div className="fvmeta">
                <span>{fmt(preview.size)}</span><span>·</span>
                <span>{preview.ext ? preview.ext.toUpperCase() : t('files_file')}</span><span>·</span>
                <span>{fmtTime(preview.mtime)}</span>
              </div>
              {/* row 1: workspace ops — rename · edit · copy · delete */}
              <div className="fvactions">
                {writable && (
                  <button className="sbtn" disabled={busy}
                    onClick={() => setPrompt({ type: 'rename', value: preview.name, target: preview.path })}>{t('files_rename')}</button>
                )}
                {preview.is_text && writable && !preview.truncated && (
                  <button className="sbtn" onClick={() => setEditing({ path: preview.path, text: preview.content })}>{t('files_edit')}</button>
                )}
                <button className="sbtn" disabled={busy} onClick={() => enterCopy([preview.path])}>{t('files_copy')}</button>
                {writable && (
                  <button className={`sbtn ${confirmDel ? 'stop' : ''}`} disabled={busy}
                    onClick={() => (confirmDel ? doDelete([preview.path]) : setConfirmDel(true))}>
                    {confirmDel ? t('files_delete_sure') : t('files_delete')}</button>
                )}
              </div>
              {/* row 2: send-elsewhere ops — run · par (tab-icon buttons) · download */}
              <div className="fvactions">
                {(preview.ext || '').toLowerCase() === 'mac' && (
                  <button className="sbtn go" title={t('files_run_todo')} disabled={busy}
                    onClick={() => flash(t('files_run_todo'))}>
                    <Icon name="play" size={13} /> run</button>
                )}
                {preview.is_text && !preview.truncated && ['par', 'mac', 'conf'].includes((preview.ext || '').toLowerCase()) && (
                  <button className="sbtn go" title={t('files_to_param')}
                    onClick={() => window.dispatchEvent(new CustomEvent('analysis:open-in-param', { detail: { path: preview.path } }))}>
                    <Icon name="sliders" size={13} /> par</button>
                )}
                <button className="sbtn" onClick={() => doDownload(preview.path)}>{t('files_download')}</button>
              </div>
            </div>
          ) : (
            <div className="filestip">{t('files_tip')}</div>
          )}
        </div>
      )}

      {/* ── favorites panel (kit bookmark store) ──────────────────────────── */}
      {showFav && (
        <div className="filespanel">
          <div className="fphead">
            <span className="fptitle">{t('files_rail_fav')}</span>
            <button className="fpicon" title={t('files_close')} onClick={() => setShowFav(false)}><Icon name="close" size={16} /></button>
          </div>
          <div className="fileslist">
            {favs.map((f) => (
              <button key={f.path + (f.is_dir ? '/' : '')} className="filerow favrow" onClick={() => openFav(f)} title={f.path}>
                <span className="favtop">
                  <span className="fileicon"><Icon name={f.is_dir ? 'folder' : 'file'} size={16} weight={f.is_dir ? 'fill' : 'regular'} /></span>
                  <span className="filename">{f.name}</span>
                  <span role="button" tabIndex={-1} className="fstar on" title={t('files_fav_toggle')}
                    onClick={(ev) => { ev.stopPropagation(); bm.toggle(`files:${f.is_dir ? 'd' : 'f'}:${f.path}`) }}>
                    <Icon name="star" size={13} weight="fill" />
                  </span>
                </span>
                <span className="favsub">{f.path}</span>
              </button>
            ))}
            {!favs.length && <div className="dnote">{t('files_fav_empty')}</div>}
          </div>
        </div>
      )}

      {/* ── main area: editor > preview ───────────────────────────────────── */}
      <div className="filesmain">
        {editing ? (
          <div className="fvtextwrap">
            <div className="feditbar">
              <span className="fvname">{editing.path}</span>
              <button className="sbtn go" disabled={busy} onClick={saveEdit}>{t('files_save')}</button>
              <button className="sbtn" disabled={busy} onClick={() => setEditing(null)}>{t('files_cancel')}</button>
            </div>
            <textarea className="fvedit" value={editing.text} spellCheck={false}
              onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
          </div>
        ) : folderInfo ? (
          <div className="fvfolder">
            <Icon name="folder" size={44} weight="fill" />
            <div className="fvname">{folderInfo.entry.name}</div>
            <div className="fvpath">{folderInfo.entry.path}</div>
            <div className="fvmeta">
              <span>{fmt(folderInfo.entry.size)}</span><span>·</span>
              {folderInfo.children ? (
                <span>
                  {folderInfo.children.filter((c) => c.is_dir).length} {t('files_folders_n')} · {' '}
                  {folderInfo.children.filter((c) => !c.is_dir).length} {t('files_files_n')}
                </span>
              ) : (
                <span>{t('files_loading')}</span>
              )}
            </div>
          </div>
        ) : preview && preview.is_text ? (
          <div className="fvtextwrap">
            {preview.truncated && <div className="dnote warn">⚠ {t('files_truncated')}</div>}
            <pre className="fvtext">{preview.content}</pre>
          </div>
        ) : preview ? (
          <div className="fvbinary">{t('files_binary')}</div>
        ) : (
          <div className="fvplaceholder">{t('files_placeholder')}</div>
        )}
      </div>

    </div>
  )
}
