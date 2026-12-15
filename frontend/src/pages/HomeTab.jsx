import { useEffect, useMemo, useRef, useState } from 'react'
import { RailNav, Icon, useLang, useBookmarks } from 'lilak-ui'
import { ReactFlow, Background, BackgroundVariant, Controls, Handle, Position, useNodesState } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { get, post, put, downloadBlob } from '../api'

/* ──────────────────────────────────────────────────────────────────────────
 * Home 탭 — configure flow.
 *
 * Board (v3): the canvas fills everything right of the rail; menus OVERLAY it
 * (translucent panel, width +/- buttons). Graph shape:
 *
 *            ┌─────── Run (top-center, 4 round nodes below) ───────┐
 *            │            │                 │                      │
 *   [detectors]      [inputs]           [tasks]              [output]
 *   DetectorSystem*  InputFile(+empty)  Tasks*                OutputFile
 *   detector cards   ParameterContainer task cards            branch cards
 *                    input-branch cards  L:input R:reg/keep/get  L:reg/keep/get
 *
 *   input-branch ─→ task.input;  task.{register,keep,get} ─ branch.{...}
 *   All handles are plain filled circles; edges are arrow-less bezier lines.
 * ────────────────────────────────────────────────────────────────────────── */

const filesList = (p = '') => get('/api/files' + (p ? `?path=${encodeURIComponent(p)}` : ''))
const filesRead = (p) => get('/api/files/read?path=' + encodeURIComponent(p))

const KIND = {
  run: { c: 'var(--dock-btn-primary-bg)', label: 'run' },
  master: { c: 'var(--dock-btn-primary-bg)', label: 'system' },
  parameter_container: { c: 'var(--dock-info-text)', label: 'parameters' },
  input_file: { c: 'var(--dock-success-text)', label: 'input' },
  output_file: { c: 'var(--dock-warning-text)', label: 'output' },
  branch_input: { c: 'var(--dock-success-text)', label: 'input' },
  branch_output: { c: 'var(--dock-warning-text)', label: 'output' },
  branch_keep: { c: '#8b5cf6', label: 'keep' },
  detector: { c: '#0d9488', label: 'detector' },   // teal — distinct from tasks
  class: { c: 'var(--dock-danger-text)', label: 'class' },
}
const kindOf = (n) => {
  if (n.kind === 'class' && n.class_kind === 'detector') return 'detector'
  if (n.kind !== 'branch') return n.kind
  if (n.persist_disabled) return 'branch_keep'
  if (n.style === 'branch_input') return 'branch_input'
  return 'branch_output'
}
const shortPath = (p) => {
  if (!p) return ''
  const seg = String(p).split('/').filter(Boolean)
  return seg.length > 3 ? '…/' + seg.slice(-3).join('/') : seg.join('/')
}
// friendly label for an edge handle (used by the inspector's connection list)
const HANDLE_LABEL = {
  'run-detectors': 'detectors', 'run-inputs': 'inputs', 'run-tasks': 'tasks', 'run-output': 'output',
  param: 'parameters', pcin: 'parameters', top: 'run', chain: 'sequence', chainbot: 'next',
  chaintop: 'prev', use: 'input', register: 'register', keep: 'keep', get: 'get', input: 'input',
}

// per-role card height — MUST match the cards' actual rendered heights so the
// vertical gap between every card is a uniform ROW_GAP (measured from the DOM).
const ROLE_H = {
  run: 58, master: 58, inputfile: 58, parambox: 58, inbranch: 68,
  task: 94, detector: 58, outbranch: 119, outputfile: 58,
}

/* ── node card ──────────────────────────────────────────────────────────────
 * data._role drives which round handles the card carries (see header comment).
 */
function LilakNode({ data }) {
  const role = data._role
  const k = KIND[kindOf(data)] || { c: 'var(--dock-text-muted)', label: data.kind }
  const headTag = data.class_kind || (role === 'master' ? 'system' : k.label)
  // run + the four heads wired to run share ONE colour (dark gray) and follow the
  // exact same card convention as every other card: dark-gray border + nodes and
  // a faint-gray tinted title bar with a kind dot.
  const dark = role === 'run' || role === 'master' || role === 'inputfile' || role === 'outputfile'
  const kindc = dark ? '#5b6472' : k.c
  return (
    <div className={`cfgnode ${data.empty ? 'empty' : ''}`} style={{ '--kindc': kindc }}>
      {/* run: four round outlets along the bottom */}
      {role === 'run' && ['detectors', 'inputs', 'tasks', 'output'].map((h, i) => (
        <Handle key={h} id={'run-' + h} type="source" position={Position.Bottom}
          style={{ left: `${20 + i * 20}%` }} />
      ))}
      {/* run: a side outlet on the left → the Parameter Container */}
      {role === 'run' && <Handle id="param" type="source" position={Position.Left} />}
      {/* heads (masters + input/output file) link up to run and start a down-chain */}
      {(role === 'master' || role === 'inputfile' || role === 'outputfile') && (<>
        <Handle id="top" type="target" position={Position.Top} />
        <Handle id="chain" type="source" position={Position.Bottom} />
      </>)}
      {/* region body cards: top/bottom centre nodes chain them top→bottom */}
      {(role === 'task' || role === 'detector' || role === 'inbranch' || role === 'outbranch') && (<>
        <Handle id="chaintop" type="target" position={Position.Top} />
        <Handle id="chainbot" type="source" position={Position.Bottom} />
      </>)}
      {/* input branch: one node on the right → the using task */}
      {role === 'inbranch' && <Handle id="use" type="source" position={Position.Right} />}
      {/* parameter container: right node ← run's side outlet */}
      {role === 'parambox' && <Handle id="pcin" type="target" position={Position.Right} />}

      <div className="cfgnodehead">
        <span className="cfgkind" />
        <span className="cfgtitle" title={data.label}>{data.label}</span>
        <span className="cfgtag">{headTag}</span>
        {/* all card actions moved into the left "configure" inspector panel — click a card */}
      </div>

      {role !== 'master' && role !== 'task' && data.subtitle && (
        <div className="cfgbody">
          <span className="cfgrow cfgdim">{data.subtitle}</span>
        </div>
      )}
      {role === 'master' && data.subtitle && (
        <div className="cfgbody">
          <span className="cfgrow cfgdim">{data.subtitle}</span>
        </div>
      )}

      {/* task: left column = input ; right column = register / keep / get */}
      {role === 'task' && (
        <div className="cfgports2">
          <div className="cfgrow2">
            <span className="cfgpt left"><Handle id="input" type="target" position={Position.Left} />input</span>
            <span className="cfgpt right"><span>register</span><Handle id="register" type="source" position={Position.Right} /></span>
          </div>
          <div className="cfgrow2">
            <span className="cfgpt left empty" />
            <span className="cfgpt right keep"><span>keep</span><Handle id="keep" type="source" position={Position.Right} /></span>
          </div>
          <div className="cfgrow2">
            <span className="cfgpt left empty" />
            <span className="cfgpt right"><span>get</span><Handle id="get" type="source" position={Position.Right} /></span>
          </div>
        </div>
      )}
      {/* output branch: register/keep/get on the LEFT */}
      {role === 'outbranch' && (
        <div className="cfgports">
          <div className="cfgport"><Handle id="register" type="target" position={Position.Left} /><span>register</span></div>
          <div className="cfgport keep"><Handle id="keep" type="target" position={Position.Left} /><span>keep</span></div>
          <div className="cfgport"><Handle id="get" type="target" position={Position.Left} /><span>get</span></div>
        </div>
      )}
      {role === 'inbranch' && (
        <div className="cfgports">
          <div className="cfgport right"><span>use</span></div>
        </div>
      )}
    </div>
  )
}
function RegionNode({ data }) {
  return (
    <div className="cfgregion">
      <div className="cfgregionhead">
        <span className="cfgregiontitle">{data.label}</span>
        {data.button && (
          <button className="ftool nodrag nopan" title={data.button}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); window.dispatchEvent(new CustomEvent('cfg:addtask')) }}>
            <Icon name="plus" size={12} /> {data.button}
          </button>
        )}
      </div>
    </div>
  )
}
const nodeTypes = { lilak: LilakNode, region: RegionNode }
// plain curved BLACK lines — no arrowheads
const EDGE_INK = '#1e293b'
const EDGE_OPTS = { type: 'bezier', style: { strokeWidth: 1.5, stroke: EDGE_INK } }

const NODE_W = 232, ROW_GAP = 10, PAD_X = 20, PAD_TOP = 44, PAD_BOT = 16, REGION_GAP = 46
const RUN_H = 96, RUN_GAP = 44

/* ── workspace file tree (same as browse 탭, incl. the favorites folder) ────── */
const favParse = (id) => {
  const m = /^files:([df]):(.+)$/.exec(id)
  return m ? { is_dir: m[1] === 'd', path: m[2], name: m[2].split('/').pop() } : null
}
const ROOT_ICON = { home: 'home', shared: 'users', users: 'key', favorites: 'star', system: 'link' }
function FileTree({ onPick, current }) {
  const { t } = useLang()
  const bm = useBookmarks()
  const favEntries = [...bm.all].map(favParse).filter(Boolean).map((f) => ({ ...f, fav: true }))
  const [dir, setDir] = useState(null)
  const [expanded, setExpanded] = useState(() => new Set())
  const [kids, setKids] = useState({})
  const [err, setErr] = useState('')
  useEffect(() => { filesList('').then(setDir).catch((e) => setErr(String(e.message || e))) }, [])

  const FAV = 'favorites'
  const childrenOf = (e) => (e.path === FAV ? favEntries : kids[e.path])
  const loadKids = (p) => filesList(p).then((d) => { setKids((k) => ({ ...k, [p]: d.entries })); return d.entries }).catch(() => {})
  const toggle = (p) => {
    setExpanded((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n })
    if (p !== FAV && !kids[p]) loadKids(p)
  }
  const sortE = (l) => [...l].sort((a, b) => (a.is_dir === b.is_dir ? a.name.localeCompare(b.name) : a.is_dir ? -1 : 1))
  const rows = []
  const walk = (list, depth) => {
    for (const e of sortE(list)) {
      rows.push({ e, depth })
      if (e.is_dir && expanded.has(e.path) && childrenOf(e)) walk(childrenOf(e), depth + 1)
    }
  }
  if (dir) walk([...dir.entries, { name: FAV, path: FAV, is_dir: true, root: true }], 0)
  const rootLabel = (n) => ({ home: t('files_home'), shared: t('files_shared'), users: t('files_users'), favorites: t('files_favorites'), system: t('files_system') }[n] || n)

  // ── new-file creation (target = last-clicked folder, default the home root) ──
  const [target, setTarget] = useState('home')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const clickDir = (p) => { if (p !== FAV) setTarget(p); toggle(p) }
  const createFile = () => {
    const name = newName.trim()
    if (!name) return
    const path = `${target}/${name}`.replace(/\/+/g, '/')
    post('/api/files/save', { path, content: '' })
      .then(() => {
        setCreating(false); setNewName('')
        setExpanded((s) => new Set(s).add(target))
        loadKids(target)                                   // refresh the folder we wrote into
        filesList('').then(setDir).catch(() => {})         // refresh root usage
        if (/\.(mac|par|conf)$/i.test(name)) onPick({ name, path, is_dir: false })
      })
      .catch((e) => setErr(String(e.message || e)))
  }

  return (
    <div className="fileslist">
      <div className="ftreebar">
        {!creating ? (
          <button className="ftreenew" onClick={() => setCreating(true)}>
            <Icon name="plus" size={13} /> {t('files_new_file')}
          </button>
        ) : (
          <div className="ftreenewrow">
            <span className="ftreetarget" title={target}>{rootLabel(target.split('/')[0])}{target.includes('/') ? '/' + target.split('/').slice(1).join('/') : ''}/</span>
            <input className="ftreeinput" autoFocus value={newName} placeholder={t('files_name_ph')}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') createFile(); if (e.key === 'Escape') { setCreating(false); setNewName('') } }} />
            <button className="fpicon" title={t('files_ok')} onClick={createFile}><Icon name="check" size={14} /></button>
            <button className="fpicon" title={t('files_cancel')} onClick={() => { setCreating(false); setNewName('') }}><Icon name="close" size={14} /></button>
          </div>
        )}
      </div>
      {rows.map(({ e, depth }) => (
        <button key={(e.fav ? 'fav:' : '') + e.path} className={`filerow ${e.is_dir ? 'dir' : 'file'} ${current === e.path ? 'on' : ''} ${e.is_dir && target === e.path ? 'target' : ''}`}
          style={depth ? { paddingLeft: 10 + depth * 18 } : undefined} title={e.name}
          onClick={() => (e.is_dir ? clickDir(e.path) : onPick(e))}
          onDoubleClick={() => e.is_dir && clickDir(e.path)}>
          {e.is_dir
            ? <span className="fchev"><Icon name={expanded.has(e.path) ? 'caret-down' : 'caret-right'} size={12} /></span>
            : <span className="fchev spacer" />}
          <span className="fileicon"><Icon name={e.root ? (ROOT_ICON[e.name] || 'folder') : e.is_dir ? 'folder' : 'file'} size={16} weight={e.is_dir ? 'fill' : 'regular'} /></span>
          <span className="filename">{e.root ? rootLabel(e.name) : e.name}</span>
        </button>
      ))}
      {!dir && !err && <div className="dnote">{t('files_loading')}</div>}
      {err && <div className="dnote warn">⚠ {err}</div>}
    </div>
  )
}

export default function HomeTab() {
  const { t } = useLang()
  const [menu, setMenu] = useState('file')       // file | configure | parameter | null
  const [panelW, setPanelW] = useState(420)      // overlay width (+/- buttons)
  const [current, setCurrent] = useState(null)
  const [model, setModel] = useState(null)
  const [err, setErr] = useState('')
  const [edit, setEdit] = useState(null)
  const [values, setValues] = useState({})
  const [commented, setCommented] = useState({})   // node id → { rowIdx: bool } comment-out override
  const [showCommented, setShowCommented] = useState(false)  // par.: reveal commented-out params
  const [selected, setSelected] = useState(null)   // clicked node id → configure inspector
  const [nodes, setNodes, onNodesChange] = useNodesState([])

  const [persist, setPersist] = useState({})     // branch id → persist_disabled override
  const [taskList, setTaskList] = useState(null) // /api/configure/tasks (lazy, full list)
  const [taskFilter, setTaskFilter] = useState(null) // {branch, list} — output-branch picker
  const [taskCollapsed, setTaskCollapsed] = useState({}) // task group name → collapsed
  const [addedTasks, setAddedTasks] = useState([]) // task classes to append (pending, structural)
  const [removedTasks, setRemovedTasks] = useState([]) // task classes to drop (structural)
  const [taskOrder, setTaskOrder] = useState(null)  // desired task order override (structural)
  const [content, setContent] = useState('')     // latest macro text (updated after each save)
  const [saving, setSaving] = useState(false)
  const [run, setRun] = useState(null)           // {id,state,rc,lines,outputs,next} — active run
  const [runList, setRunList] = useState([])     // recent runs (this user)

  const resetEdits = () => { setValues({}); setCommented({}); setPersist({}); setAddedTasks([]); setRemovedTasks([]); setTaskOrder(null) }
  const loadPath = (path, name) => {
    setErr(''); setCurrent(path); setModel(null); setEdit(null); resetEdits()
    filesRead(path)
      .then((d) => { setContent(d.content || ''); return post('/api/configure/build', { content: d.content || '', hint: name }) })
      .then(setModel).catch((e) => setErr(String(e.message || e)))
  }
  const pick = (entry) => {
    if (!/\.(mac|par|conf)$/i.test(entry.name)) { setErr(t('cfg_not_macro')); return }
    // persist the loaded flow PER USER on the server (survives refresh on any tab,
    // re-login, and other devices)
    put('/api/configure/state', { flow: entry.path }).catch(() => {})
    loadPath(entry.path, entry.name)
  }
  // restore the last-loaded flow from the server on mount
  useEffect(() => {
    get('/api/configure/state').then((d) => {
      const f = d?.state?.flow
      if (f) loadPath(f, f.split('/').pop())
    }).catch(() => {})
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const h = (e) => { setEdit(e.detail); setMenu('parameter') }
    window.addEventListener('cfg:edit', h)
    return () => window.removeEventListener('cfg:edit', h)
  }, [])
  // reload the graph when THIS file is saved from the Parameter 탭 (자세히 → save)
  useEffect(() => {
    const h = (e) => { const p = e.detail?.path; if (p && p === current) loadPath(p, p.split('/').pop()) }
    window.addEventListener('analysis:file-saved', h)
    return () => window.removeEventListener('analysis:file-saved', h)
  }, [current]) // eslint-disable-line react-hooks/exhaustive-deps
  const [note, setNote] = useState('')
  // + task (Tasks master card) → open the tasks picker menu
  useEffect(() => {
    const h = () => setMenu('tasks')
    window.addEventListener('cfg:addtask', h)
    return () => window.removeEventListener('cfg:addtask', h)
  }, [])
  // persistency toggle from an output-branch card
  useEffect(() => {
    const h = (e) => setPersist((s) => ({ ...s, [e.detail.id]: e.detail.next }))
    window.addEventListener('cfg:persist', h)
    return () => window.removeEventListener('cfg:persist', h)
  }, [])
  // output-branch "이 브랜치를 쓰는 태스크" → filtered tasks picker
  useEffect(() => {
    const h = (e) => {
      const { branch, cls } = e.detail
      setMenu('tasks')
      get(`/api/configure/branch-tasks?branch=${encodeURIComponent(branch)}&cls=${encodeURIComponent(cls || '')}`)
        .then((d) => setTaskFilter({ branch, list: d.tasks || [] }))
        .catch((err) => setErr(String(err.message || err)))
    }
    window.addEventListener('cfg:branchtasks', h)
    return () => window.removeEventListener('cfg:branchtasks', h)
  }, [])
  // task reorder / remove (from task-card buttons) — capture the live model
  useEffect(() => {
    const curOrder = () => taskOrder ||
      (model?.nodes || []).filter((n) => n.kind === 'class' && n.class_kind === 'task').map((n) => n.class_name || n.label)
    const onMove = (e) => {
      const { name, dir } = e.detail
      const arr = curOrder(); const i = arr.indexOf(name); if (i < 0) return
      const j = i + dir; if (j < 0 || j >= arr.length) return
      const n = [...arr];[n[i], n[j]] = [n[j], n[i]]; setTaskOrder(n)
    }
    const onRemove = (e) => setRemovedTasks((p) => (p.includes(e.detail.name) ? p : [...p, e.detail.name]))
    window.addEventListener('cfg:taskmove', onMove)
    window.addEventListener('cfg:taskremove', onRemove)
    return () => { window.removeEventListener('cfg:taskmove', onMove); window.removeEventListener('cfg:taskremove', onRemove) }
  }, [model, taskOrder])
  // lazy-load the LKTask subclass list when the tasks menu first opens
  useEffect(() => {
    if (menu === 'tasks' && taskList === null) {
      get('/api/configure/tasks').then((d) => setTaskList(d.tasks || [])).catch((e) => setErr(String(e.message || e)))
    }
  }, [menu, taskList])

  /* ── graph layout ─────────────────────────────────────────────────────── */
  const { rfNodes, rfEdges, extent } = useMemo(() => {
    if (!model) return { rfNodes: [], rfEdges: [], extent: null }
    const raw = model.nodes || []
    const byId = Object.fromEntries(raw.map((n) => [n.id, n]))

    const roleOf = (n) => {
      if (n.kind === 'run') return 'run'
      if (n.kind === 'parameter_container') return 'parambox'
      if (n.kind === 'input_file') return 'inputfile'
      if (n.kind === 'output_file') return 'outputfile'
      if (n.kind === 'branch') return kindOf(n) === 'branch_input' ? 'inbranch' : 'outbranch'
      if (n.kind === 'class') return n.class_kind === 'detector' ? 'detector' : 'task'
      return 'parambox'
    }

    // region membership (run + parameter container stay OUTSIDE every region)
    const members = { rg_det: [], rg_in: [], rg_tasks: [], rg_out: [] }
    let runNode = null, paramNode = null
    for (const n of raw) {
      const role = roleOf(n)
      if (role === 'run') { runNode = n; continue }
      if (role === 'parambox') { paramNode = n; continue }   // → left of Run
      if (role === 'detector') members.rg_det.push({ n, role })
      else if (role === 'task') members.rg_tasks.push({ n, role })
      else if (role === 'outputfile' || role === 'outbranch') members.rg_out.push({ n, role })
      else members.rg_in.push({ n, role })
    }
    // synthetic cards: master heads + an EMPTY input file slot when none exists
    if (members.rg_det.length) {
      members.rg_det.unshift({ n: { id: 'detsys', kind: 'class', class_kind: 'detector', label: 'Detector System', subtitle: `${members.rg_det.length} detectors` }, role: 'master' })
    }
    if (members.rg_tasks.length) {
      members.rg_tasks.unshift({ n: { id: 'taskmaster', kind: 'class', class_kind: 'task', label: 'Tasks', subtitle: `${members.rg_tasks.length} tasks`, addTask: true }, role: 'master' })
    }
    if (!members.rg_in.some((m) => m.role === 'inputfile')) {
      members.rg_in.unshift({ n: { id: 'input_file', kind: 'input_file', label: 'Input File', subtitle: '비어 있음 — 입력 파일 없음', empty: true }, role: 'inputfile' })
    }

    // order inside each region: heads first, then original vertical order
    const rank = { master: 0, inputfile: 0, outputfile: 0, parambox: 1, inbranch: 2, detector: 1, task: 1, outbranch: 1 }
    for (const g of Object.values(members)) g.sort((a, b) => (rank[a.role] - rank[b.role]) || ((a.n.y || 0) - (b.n.y || 0)))

    const REGIONS = [
      ['rg_det', 'detectors'], ['rg_in', 'inputs'], ['rg_tasks', 'tasks'], ['rg_out', 'output'],
    ]
    const out = [], roleById = {}
    let regionX = 0, boardH = 0
    const frames = []
    for (const [gid, label, button] of REGIONS) {
      const g = members[gid]
      if (!g.length) continue
      let cursor = 0
      const childPos = []
      for (const m of g) {
        const hh = ROLE_H[m.role] || 96
        childPos.push([m, cursor]); cursor += hh + ROW_GAP
      }
      const w = PAD_X * 2 + NODE_W
      const h = Math.max(PAD_TOP + cursor - ROW_GAP + PAD_BOT, 160)
      frames.push({ gid, label, button, x: regionX, w, h, childPos })
      regionX += w + REGION_GAP
      boardH = Math.max(boardH, h)
    }
    const totalW = regionX - REGION_GAP
    const regionY = RUN_H + RUN_GAP

    for (const f of frames) {
      out.push({
        id: f.gid, type: 'region', position: { x: f.x, y: regionY },
        data: { label: f.label, button: f.button }, style: { width: f.w, height: f.h },
        draggable: false, selectable: false, zIndex: -1,
      })
      for (const [m, cy] of f.childPos) {
        roleById[m.n.id] = m.role
        out.push({
          id: m.n.id, type: 'lilak', parentId: f.gid, extent: 'parent',
          position: { x: PAD_X, y: PAD_TOP + cy }, data: { ...m.n, _role: m.role },
        })
      }
    }
    // Run card: top-center, outside the regions. Parameter Container sits to its
    // LEFT (also outside), joined to Run's side outlet.
    const PARAM_GAP = 56
    let runX = 0
    if (runNode) {
      runX = Math.max((totalW - NODE_W) / 2, NODE_W + PARAM_GAP)
      roleById[runNode.id] = 'run'
      out.push({ id: runNode.id, type: 'lilak', position: { x: runX, y: 0 }, data: { ...runNode, _role: 'run' } })
    }
    if (paramNode) {
      roleById[paramNode.id] = 'parambox'
      out.push({
        id: paramNode.id, type: 'lilak',
        position: { x: runX - NODE_W - PARAM_GAP, y: 0 }, data: { ...paramNode, _role: 'parambox' },
      })
    }

    /* edges — run links stay solid; data flow is dashed:
       ANIMATED dashes for input-branch → task and task → branch(register),
       static dashes for get / keep. */
    const edges = []
    const addEdge = (s, sh, tgt, th, flow, type) => edges.push({
      id: `${s}:${sh || ''}→${tgt}:${th || ''}`, source: s, target: tgt,
      sourceHandle: sh, targetHandle: th, ...(type ? { type } : {}),
      ...(flow === 'moving' ? { animated: true, style: { strokeWidth: 1.5, stroke: EDGE_INK } } : {}),
      ...(flow === 'static' ? { style: { strokeWidth: 1.5, stroke: EDGE_INK, strokeDasharray: '6 4' } } : {}),
    })
    const inputEmpty = members.rg_in.some((m) => m.role === 'inputfile' && m.n.empty)
    if (runNode) {
      // run → each master: curved connectors
      const heads = [['run-detectors', 'detsys'], ['run-inputs', 'input_file'],
        ['run-tasks', 'taskmaster'], ['run-output', 'output_file']]
      for (const [sh, tid] of heads) if (roleById[tid] != null)
        addEdge(runNode.id, sh, tid, 'top', (tid === 'input_file' && inputEmpty) ? 'static' : undefined, 'bezier')
      if (paramNode) addEdge(runNode.id, 'param', paramNode.id, 'pcin', undefined, 'bezier')
    }
    // per-region down-chain: head → card1 → card2 … (top/bottom centre); plain curves.
    for (const gid of ['rg_det', 'rg_in', 'rg_tasks', 'rg_out']) {
      const g = members[gid]
      for (let i = 0; i < g.length - 1; i++) {
        const src = g[i], tgt = g[i + 1]
        const sh = (src.role === 'master' || src.role === 'inputfile' || src.role === 'outputfile') ? 'chain' : 'chainbot'
        edges.push({
          id: `chain:${src.n.id}→${tgt.n.id}`, source: src.n.id, target: tgt.n.id,
          sourceHandle: sh, targetHandle: 'chaintop', type: 'bezier',
          style: { strokeWidth: 1.5, stroke: EDGE_INK },
        })
      }
    }
    // branch node lookup by "branchName::className"
    const branchNode = {}
    for (const n of raw) if (n.kind === 'branch') branchNode[`${n.branch_name}::${n.branch_class_name}`] = n
    const seen = new Set()
    for (const n of raw) {
      if (n.kind !== 'class') continue
      const cd = model.class_data?.[n.class_name || n.label]
      if (!cd) continue
      const wire = (entry, action) => {
        const b = branchNode[`${entry.branch_name || ''}::${entry.class_name || ''}`]
        if (!b) return
        const key = `${n.id}|${b.id}|${action}`
        if (seen.has(key)) return
        seen.add(key)
        if (roleById[b.id] === 'inbranch') addEdge(b.id, 'use', n.id, 'input', 'moving')
        else addEdge(n.id, action, b.id, action, action === 'register' ? 'moving' : 'static')
      }
      for (const u of cd.uses || []) wire(u, u.action === 'keep' ? 'keep' : 'get')
      for (const s of cd.saves || []) wire(s, s.action === 'keep' ? 'keep' : 'register')
    }

    const M = 80
    const maxX = Math.max(totalW, runX + NODE_W)
    return {
      rfNodes: out, rfEdges: edges,
      extent: [[-M, -M], [maxX + M, regionY + boardH + M]],
    }
  }, [model])

  useEffect(() => { setNodes(rfNodes) }, [rfNodes, setNodes])
  // apply persistency overrides in place (keeps dragged positions intact)
  useEffect(() => {
    setNodes((ns) => ns.map((nd) => (
      nd.data?.kind === 'branch' && persist[nd.id] !== undefined && nd.data.persist_disabled !== persist[nd.id]
        ? { ...nd, data: { ...nd.data, persist_disabled: persist[nd.id] } } : nd
    )))
  }, [persist, setNodes])

  /* parameter menu (par.): rows GROUPED by parameter group.
     class → its parameter_rows; run → LKRun (run_rows) + lilak (control_rows). */
  const editRows = useMemo(() => {
    if (!edit || !model) return null
    if (edit.kind === 'class') return (model.class_data?.[edit.class_name || edit.label]?.parameter_rows || [])
      .filter((r) => r.kind === 'parameter')
    if (edit.kind === 'run') return [...(model.run_rows || []), ...(model.control_rows || [])]
      .filter((r) => r.kind === 'parameter')
    // Parameter Container → every parameter in the file
    if (edit.kind === 'parameter_container') return (model.rows || []).filter((r) => r.kind === 'parameter')
    return null
  }, [edit, model])
  const editGroups = useMemo(() => {
    if (!editRows) return null
    const gs = []
    const idx = {}
    editRows.forEach((r, i) => {
      const g = r.group || '(no group)'
      if (!(g in idx)) { idx[g] = gs.length; gs.push({ name: g, rows: [] }) }
      gs[idx[g]].rows.push([r, i])
    })
    return gs
  }, [editRows])
  const setVal = (rowIdx, v) => setValues((s) => ({ ...s, [edit.id]: { ...(s[edit.id] || {}), [rowIdx]: v } }))
  const valOf = (rowIdx, r) => values[edit?.id]?.[rowIdx] ?? r.value
  // a parameter is "commented out" when its unit is "#" or it is disabled
  const rowCommented = (r) => (r.unit || '') === '#' || r.enabled === false
  const isOff = (rowIdx, r) => commented[edit?.id]?.[rowIdx] ?? rowCommented(r)
  const toggleOff = (rowIdx, r) => setCommented((s) => ({
    ...s, [edit.id]: { ...(s[edit.id] || {}), [rowIdx]: !isOff(rowIdx, r) },
  }))

  // ── autosave: edits write straight to the file (no manual Save, no reload) ──
  const nodeInfo = useMemo(() => {
    const branch = {}
    for (const n of (model?.nodes || [])) if (n.kind === 'branch') branch[n.id] = n.branch_name
    return { branch }
  }, [model])
  // param rows behind a node id (class → its params; run → LKRun + lilak rows)
  const paramRowsForNode = (nid) => {
    const n = (model?.nodes || []).find((x) => x.id === nid)
    if (!n) return []
    if (n.kind === 'run') return [...(model.run_rows || []), ...(model.control_rows || [])].filter((r) => r.kind === 'parameter')
    if (n.kind === 'parameter_container') return (model.rows || []).filter((r) => r.kind === 'parameter')
    return (model.class_data?.[n.class_name || n.label]?.parameter_rows || []).filter((r) => r.kind === 'parameter')
  }

  const doSave = async () => {
    if (!current) return
    const structural = addedTasks.length > 0 || removedTasks.length > 0 || taskOrder != null
    // remember which CARD is selected so a reorder/rebuild keeps the inspector on
    // the SAME card (its id changes when the file order changes)
    const keepClass = (selNode && (selNode.class_name || selNode.label)) || null
    const keepIsClass = selNode?.kind === 'class'
    setSaving(true); setErr('')
    try {
      // gather every touched row (value edit and/or comment toggle), per node
      const params = []
      const touched = {}   // nid → Set(rowIdx)
      for (const nid of Object.keys(values)) (touched[nid] ||= new Set()) && Object.keys(values[nid]).forEach((i) => touched[nid].add(+i))
      for (const nid of Object.keys(commented)) (touched[nid] ||= new Set()) && Object.keys(commented[nid]).forEach((i) => touched[nid].add(+i))
      for (const [nid, idxs] of Object.entries(touched)) {
        const prows = paramRowsForNode(nid)
        for (const idx of idxs) {
          const r = prows[idx]
          if (!r) continue
          const value = values[nid]?.[idx] ?? r.value
          const off = commented[nid]?.[idx]
          const edit = { group: r.group || '', name: r.name, value }
          if (off !== undefined) edit.enabled = !off   // comment out/in
          params.push(edit)
        }
      }
      const persistMap = {}
      for (const [nid, disabled] of Object.entries(persist)) {
        const bn = nodeInfo.branch[nid]
        if (bn) persistMap[bn] = !disabled   // persistency = NOT keep
      }
      const taskClasses = (model?.nodes || [])
        .filter((n) => n.kind === 'class' && n.class_kind === 'task').map((n) => n.class_name || n.label)
      const r = await post('/api/configure/apply', {
        content, params, persist: persistMap,
        add_tasks: addedTasks, remove_tasks: removedTasks, task_order: taskOrder || [],
        task_classes: taskClasses,
        want_model: structural,   // structural: apply returns the rebuilt graph too
      })
      await post('/api/files/save', { path: current, content: r.content })
      setContent(r.content)                  // keep applying onto the latest text
      setNote(t('cfg_saved')); setTimeout(() => setNote(''), 1800)
      if (structural) {
        // update the graph IN PLACE from apply's returned model — no null flash,
        // no file re-read, no extra build round trip.
        setAddedTasks([]); setRemovedTasks([]); setTaskOrder(null)
        if (r.model) {
          setModel(r.model)
          // re-point the selection at the same card (its id may have shifted)
          if (keepIsClass && keepClass) {
            const nn = (r.model.nodes || []).find((n) => n.kind === 'class' && (n.class_name || n.label) === keepClass)
            if (nn) { setSelected(nn.id); setEdit(nn) }
          }
        }
      }
    } catch (e) { setErr(String(e.message || e)) }
    finally { setSaving(false) }
  }

  // debounced autosave whenever there are pending edits (short delay so a button
  // press — delete / reorder — feels responsive; still batches rapid clicks)
  const editSig = JSON.stringify({ v: values, c: commented, p: persist, a: addedTasks, r: removedTasks, o: taskOrder })
  useEffect(() => {
    if (!current || !model) return
    if (!Object.keys(values).length && !Object.keys(commented).length && !Object.keys(persist).length
      && !addedTasks.length && !removedTasks.length && taskOrder == null) return
    const structural = addedTasks.length || removedTasks.length || taskOrder != null
    const id = setTimeout(() => { doSave() }, structural ? 200 : 500)
    return () => clearTimeout(id)
  }, [editSig]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── run: execute the loaded macro (root -l run_lilak.C) and stream logs ──
  const runRef = useRef(null)
  useEffect(() => { runRef.current = run }, [run])
  const refreshRunList = () => get('/api/run/list').then((d) => setRunList(d.jobs || [])).catch(() => {})
  const startRun = () => {
    if (!current) return
    post('/api/run/start', { path: current })
      .then((j) => { setRun({ ...j, lines: [], next: 0 }) })
      .catch((e) => setErr(String(e.message || e)))
  }
  const stopRun = () => { if (run?.id) post('/api/run/stop', { id: run.id }).catch(() => {}) }
  const openRun = (jid) => get(`/api/run/status?id=${jid}&since=0`).then((d) => setRun({ ...d })).catch(() => {})
  const RUN_DONE = (s) => s === 'done' || s === 'failed' || s === 'stopped'
  useEffect(() => {
    if (!run?.id || RUN_DONE(run.state)) { if (run?.id) refreshRunList(); return }
    const iv = setInterval(() => {
      const cur = runRef.current; if (!cur) return
      get(`/api/run/status?id=${cur.id}&since=${cur.next || 0}`)
        .then((d) => setRun((r) => (r && r.id === d.id) ? { ...d, lines: [...(r.lines || []), ...(d.lines || [])] } : r))
        .catch(() => {})
    }, 1000)
    return () => clearInterval(iv)
  }, [run?.id, run?.state]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (menu === 'run') refreshRunList() }, [menu]) // eslint-disable-line react-hooks/exhaustive-deps

  const toggleMenu = (id) => setMenu((m) => (m === id ? null : id))
  const railItems = [
    { id: 'file', label: t('home_rail_file'), icon: 'folder', on: menu === 'file', onClick: () => toggleMenu('file') },
    { id: 'configure', label: t('home_rail_configure'), icon: 'tree', on: menu === 'configure', onClick: () => toggleMenu('configure') },
    { id: 'parameter', label: t('home_rail_parameter'), icon: 'sliders', on: menu === 'parameter', onClick: () => toggleMenu('parameter') },
    { id: 'tasks', label: t('home_rail_tasks'), icon: 'cpu', on: menu === 'tasks', onClick: () => toggleMenu('tasks') },
    { id: 'run', label: t('home_rail_run'), icon: 'play', on: menu === 'run', onClick: () => toggleMenu('run') },
  ]
  const widen = () => setPanelW((w) => Math.min(w + 160, 900))
  const narrow = () => setPanelW((w) => Math.max(w - 160, 300))

  const menuTitle = menu === 'file' ? 'file' : menu === 'configure' ? 'configure'
    : menu === 'tasks' ? 'tasks' : menu === 'run' ? 'run' : 'par.'

  // ── configure inspector: the clicked card's info, actions and connections ──
  const selNode = useMemo(() => nodes.find((n) => n.id === selected)?.data || null, [nodes, selected])
  const idLabel = useMemo(() => Object.fromEntries(nodes.map((n) => [n.id, n.data?.label || n.id])), [nodes])
  const conns = useMemo(() => {
    const outs = [], ins = []
    if (selected) for (const e of rfEdges) {
      if (e.source === selected) outs.push({ node: idLabel[e.target] || e.target, port: HANDLE_LABEL[e.sourceHandle] || e.sourceHandle })
      if (e.target === selected) ins.push({ node: idLabel[e.source] || e.source, port: HANDLE_LABEL[e.targetHandle] || e.targetHandle })
    }
    return { outs, ins }
  }, [selected, rfEdges, idLabel])
  // single click only points the inspector at the card (never OPENS a menu);
  // a double click (same card within 400ms) opens the configure inspector.
  const lastClick = useRef({ id: null, t: 0 })
  const onNodeClick = (_e, node) => {
    setSelected(node.id); setEdit(node.data)
    const now = performance.now()
    if (lastClick.current.id === node.id && now - lastClick.current.t < 400) {
      setMenu('configure'); lastClick.current = { id: null, t: 0 }
    } else {
      lastClick.current = { id: node.id, t: now }
    }
  }
  // task order (for the Tasks-master inspector) — live model order, override applied
  const orderedTasks = useMemo(() => {
    const base = (model?.nodes || []).filter((n) => n.kind === 'class' && n.class_kind === 'task')
      .map((n) => n.class_name || n.label)
    if (!taskOrder) return base
    const rank = Object.fromEntries(taskOrder.map((t, i) => [t, i]))
    return [...base].sort((a, b) => (rank[a] ?? 99) - (rank[b] ?? 99))
  }, [model, taskOrder])

  // tasks menu: group the class list by LILAK module folder (lilak / stark / atomx …)
  const groupTasks = (list) => {
    const gs = [], idx = {}
    for (const tk of (list || [])) {
      const g = tk.group || 'lilak'
      if (!(g in idx)) { idx[g] = gs.length; gs.push({ name: g, items: [] }) }
      gs[idx[g]].items.push(tk)
    }
    return gs
  }
  const pickTask = (name) => setAddedTasks((a) => (a.includes(name) ? a : [...a, name]))
  const toggleGroup = (g) => setTaskCollapsed((s) => ({ ...s, [g]: !s[g] }))
  const TaskRows = ({ list }) => groupTasks(list).map((g) => {
    const collapsed = !!taskCollapsed[g.name]
    return (
      <div key={g.name}>
        <button className="cfgpghead cfggrouphead" onClick={() => toggleGroup(g.name)}>
          <Icon name={collapsed ? 'caret-right' : 'caret-down'} size={12} />
          <span>{g.name}</span>
          <span className="cfggroupn">{g.items.length}</span>
        </button>
        {!collapsed && g.items.map((tk) => (
          <button key={g.name + ':' + tk.class_name} className="filerow file" title={tk.header_path}
            onClick={() => pickTask(tk.class_name)}>
            <span className="fchev spacer" />
            <span className="fileicon"><Icon name="cpu" size={15} /></span>
            <span className="filename">{tk.class_name}<span className="fowner"> · {shortPath(tk.header_path)}</span></span>
          </button>
        ))}
      </div>
    )
  })

  return (
    <div className="filesbrowse cfghome">
      <RailNav style={{ margin: '12px 0 12px 12px' }} items={railItems} />

      {/* full-bleed flow canvas */}
      <div className="filesmain cfgmain">
        {model ? (
          <ReactFlow nodes={nodes} onNodesChange={onNodesChange} edges={rfEdges} nodeTypes={nodeTypes}
            onNodeClick={onNodeClick}
            defaultEdgeOptions={EDGE_OPTS} fitView fitViewOptions={{ padding: 0.15, maxZoom: 1.05 }}
            translateExtent={extent || undefined} nodeExtent={extent || undefined} minZoom={0.25}
            proOptions={{ hideAttribution: true }} nodesConnectable={false} nodesDraggable={true}>
            <Background variant={BackgroundVariant.Dots} gap={22} size={1.4} color="var(--dock-border-strong)" />
            <Controls showInteractive={false} position="bottom-right" />
          </ReactFlow>
        ) : (
          <div className="fvplaceholder">
            {err ? '⚠ ' + err : current ? t('files_loading') : t('cfg_placeholder')}
          </div>
        )}
        {note && <div className="cfgnote">{note}</div>}
      </div>

      {/* translucent overlay menu (file / configure / par.) */}
      {menu && (
        <div className="filespanel cfgoverlay" style={{ width: panelW }}>
          <div className="fphead">
            {/* size controls, grouped on the left */}
            <button className="fpicon" title={t('files_narrow')} onClick={narrow}><Icon name="caret-left" size={15} /></button>
            <button className="fpicon" title={t('files_widen')} onClick={widen}><Icon name="caret-right" size={15} /></button>
            <span className="fptitle">{menuTitle}</span>
            {menu === 'parameter' && edit && <span className="filesusage">{edit.label}</span>}
            {saving && <span className="filesusage">{t('cfg_saving')}</span>}
            <button className="fpicon" title={t('files_close')} onClick={() => setMenu(null)}><Icon name="close" size={15} /></button>
          </div>

          {menu === 'file' && <FileTree onPick={pick} current={current} />}

          {menu === 'configure' && (
            <div className="fileslist">
              {!selNode ? (
                <div className="dnote">{t('cfg_inspect_hint')}</div>
              ) : (() => {
                const d = selNode, role = d._role
                const cls = d.class_name || d.label
                const isTask = role === 'task'
                const isTaskMaster = role === 'master' && d.addTask
                const canEditParams = role === 'task' || role === 'detector' || d.kind === 'run'
                const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, detail ? { detail } : undefined))
                return (<>
                  {/* identity */}
                  <div className="cfgins">
                    <div className="cfgpghead">{t('cfg_ins_info')}</div>
                    <div className="cfginforow"><span className="cfginfok">{t('cfg_ins_name')}</span><span className="cfginfov">{d.label}</span></div>
                    <div className="cfginforow"><span className="cfginfok">{t('cfg_ins_kind')}</span><span className="cfginfov">{d.class_kind || (role === 'master' ? 'system' : (KIND[kindOf(d)]?.label || d.kind))}</span></div>
                    {d.class_name && <div className="cfginforow"><span className="cfginfok">{t('cfg_ins_class')}</span><span className="cfginfov">{d.class_name}</span></div>}
                    {d.branch_name && <div className="cfginforow"><span className="cfginfok">{t('cfg_ins_branch')}</span><span className="cfginfov">{d.branch_name}</span></div>}
                    {d.subtitle && !d.empty && <div className="cfginforow"><span className="cfginfok">{t('cfg_ins_detail')}</span><span className="cfginfov">{d.subtitle}</span></div>}
                    {role === 'outbranch' && <div className="cfginforow"><span className="cfginfok">persistency</span><span className="cfginfov">{d.persist_disabled ? 'false' : 'true'}</span></div>}
                    {d.doc_url && <a className="cfginforef cfglink" href={d.doc_url} target="_blank" rel="noreferrer"><Icon name="link" size={12} /> reference</a>}
                  </div>

                  {/* Tasks master: the full task order — reorder / remove any task here */}
                  {isTaskMaster && (
                    <div className="cfgins">
                      <div className="cfgpghead">{t('cfg_ins_order')}</div>
                      {orderedTasks.length === 0 && <span className="dnote">{t('cfg_no_tasks')}</span>}
                      {orderedTasks.map((tc, i) => (
                        <div className="cfgorderrow" key={tc}>
                          <span className="cfgordernum">{i + 1}</span>
                          <span className="cfgordername" title={tc}>{tc}</span>
                          <button className="cfgorderbtn" title={t('cfg_ins_moveup')} disabled={i === 0}
                            onClick={() => emit('cfg:taskmove', { name: tc, dir: -1 })}><Icon name="caret-up" size={12} /></button>
                          <button className="cfgorderbtn" title={t('cfg_ins_movedown')} disabled={i === orderedTasks.length - 1}
                            onClick={() => emit('cfg:taskmove', { name: tc, dir: 1 })}><Icon name="caret-down" size={12} /></button>
                          <button className="cfgorderbtn danger" title={t('cfg_ins_delete')}
                            onClick={() => emit('cfg:taskremove', { name: tc })}><Icon name="trash" size={12} /></button>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* actions */}
                  <div className="cfgins">
                    <div className="cfgpghead">{t('cfg_ins_actions')}</div>
                    <div className="cfginsbtns">
                      {canEditParams && (
                        <button className="cfginsbtn" onClick={() => emit('cfg:edit', d)}>
                          <Icon name="sliders" size={13} /> {t('cfg_ins_edit')}
                        </button>
                      )}
                      {isTaskMaster && (
                        <button className="cfginsbtn" onClick={() => emit('cfg:addtask')}>
                          <Icon name="plus" size={13} /> {t('cfg_ins_addtask')}
                        </button>
                      )}
                      {isTask && (<>
                        <button className="cfginsbtn" onClick={() => emit('cfg:taskmove', { name: cls, dir: -1 })}>
                          <Icon name="caret-up" size={13} /> {t('cfg_ins_moveup')}
                        </button>
                        <button className="cfginsbtn" onClick={() => emit('cfg:taskmove', { name: cls, dir: 1 })}>
                          <Icon name="caret-down" size={13} /> {t('cfg_ins_movedown')}
                        </button>
                        <button className="cfginsbtn danger" onClick={() => emit('cfg:taskremove', { name: cls })}>
                          <Icon name="trash" size={13} /> {t('cfg_ins_delete')}
                        </button>
                      </>)}
                      {role === 'outbranch' && (<>
                        <button className="cfginsbtn" onClick={() => emit('cfg:persist', { id: d.id, next: !d.persist_disabled })}>
                          <Icon name={d.persist_disabled ? 'toggle-left' : 'toggle-right'} size={15} /> {t('cfg_ins_persist')}: {d.persist_disabled ? 'false' : 'true'}
                        </button>
                        <button className="cfginsbtn" onClick={() => emit('cfg:branchtasks', { branch: d.branch_name, cls: d.branch_class_name })}>
                          <Icon name="cpu" size={13} /> {t('cfg_ins_branchtasks')}
                        </button>
                      </>)}
                      {!canEditParams && !isTaskMaster && !isTask && role !== 'outbranch' && (
                        <span className="dnote">{t('cfg_ins_noaction')}</span>
                      )}
                    </div>
                  </div>

                  {/* connections */}
                  <div className="cfgins">
                    <div className="cfgpghead">{t('cfg_ins_conns')}</div>
                    {!conns.ins.length && !conns.outs.length && <span className="dnote">{t('cfg_ins_noconn')}</span>}
                    {conns.ins.map((c, i) => (
                      <div className="cfgconn" key={'in' + i}>
                        <span className="cfgconnport">{c.port}</span>
                        <span className="cfgconnarr">←</span>
                        <span className="cfgconnnode">{c.node}</span>
                      </div>
                    ))}
                    {conns.outs.map((c, i) => (
                      <div className="cfgconn" key={'out' + i}>
                        <span className="cfgconnport">{c.port}</span>
                        <span className="cfgconnarr">→</span>
                        <span className="cfgconnnode">{c.node}</span>
                      </div>
                    ))}
                  </div>
                </>)
              })()}
            </div>
          )}

          {menu === 'tasks' && (
            <div className="fileslist cfgtasks">
              {addedTasks.length > 0 && <div className="cfgpghead">{t('cfg_added_tasks')}</div>}
              {addedTasks.map((tc) => (
                <button key={'add:' + tc} className="filerow file on" title={t('cfg_added_undo')}
                  onClick={() => setAddedTasks((a) => a.filter((x) => x !== tc))}>
                  <span className="fchev spacer" />
                  <span className="fileicon"><Icon name="check" size={15} /></span>
                  <span className="filename">{tc}</span>
                </button>
              ))}
              {/* output-branch filter: only tasks that use the picked branch */}
              {taskFilter && (
                <div className="cfgpghead cfgfilterhead">
                  {taskFilter.branch} {t('cfg_branch_tasks')}
                  <button className="fpicon" title={t('cfg_show_all')} onClick={() => setTaskFilter(null)}><Icon name="close" size={13} /></button>
                </div>
              )}
              {taskFilter ? (
                taskFilter.list.length
                  ? <TaskRows list={taskFilter.list} />
                  : <div className="dnote">{t('cfg_no_branch_tasks')}</div>
              ) : (<>
                {taskList === null && <div className="dnote">{t('files_loading')}</div>}
                {taskList && !taskList.length && <div className="dnote">{t('cfg_no_tasks')}</div>}
                <TaskRows list={taskList} />
              </>)}
            </div>
          )}

          {menu === 'parameter' && (
            <div className="fileslist">
              {current && (
                <button className="cfginsbtn cfgopenparam" title={t('cfg_open_in_param')}
                  onClick={() => window.dispatchEvent(new CustomEvent('analysis:open-in-param', { detail: { path: current } }))}>
                  <Icon name="edit" size={13} /> {t('cfg_open_in_param')}
                </button>
              )}
              {!edit && <div className="dnote">{t('cfg_param_hint')}</div>}
              {(() => {
                if (!edit || !editGroups) return null
                // count commented-out rows across all groups
                const offCount = editGroups.reduce((n, g) => n + g.rows.filter(([r, i]) => isOff(i, r)).length, 0)
                // rows visible right now (commented ones hidden unless toggled on)
                const visGroups = editGroups
                  .map((g) => ({ name: g.name, rows: g.rows.filter(([r, i]) => showCommented || !isOff(i, r)) }))
                  .filter((g) => g.rows.length)
                return (<>
                  {offCount > 0 && (
                    <button className={`cfgcmt-toggle ${showCommented ? 'on' : ''}`}
                      onClick={() => setShowCommented((v) => !v)}>
                      <Icon name={showCommented ? 'eye' : 'eye'} size={13} />
                      {showCommented ? t('cfg_hide_comments') : t('cfg_show_comments')} ({offCount})
                    </button>
                  )}
                  {!visGroups.length && <div className="dnote">{t('cfg_param_none')}</div>}
                  {visGroups.map((g) => (
                    <div key={g.name}>
                      <div className="cfgpghead">{g.name}</div>
                      {g.rows.map(([r, i]) => {
                        const off = isOff(i, r)
                        return (
                          <div className={`cfgprow ${off ? 'off' : ''}`} key={i}>
                            <button className={`cfgcmt ${off ? 'on' : ''}`} title={off ? t('cfg_comment_in') : t('cfg_comment_out')}
                              onClick={() => toggleOff(i, r)}>#</button>
                            <label className="cfgpname" title={(r.group ? r.group + '/' : '') + r.name}>{r.name}</label>
                            <input className="cfgpval" value={valOf(i, r)} onChange={(e) => setVal(i, e.target.value)} />
                          </div>
                        )
                      })}
                    </div>
                  ))}
                </>)
              })()}
            </div>
          )}

          {menu === 'run' && (
            <div className="fileslist">
              <div className="runhead">
                <button className="runbig" disabled={!current || (run && !RUN_DONE(run.state))}
                  onClick={startRun}>
                  <Icon name="play" size={18} weight="fill" />
                  <span>{t('cfg_run')}{current ? <span className="runbigsub">{current.split('/').pop()}</span> : ''}</span>
                </button>
                {run && !RUN_DONE(run.state) && (
                  <button className="cfginsbtn danger runstop" onClick={stopRun}><Icon name="close" size={14} /> {t('cfg_run_stop')}</button>
                )}
              </div>
              {!current && <div className="dnote">{t('cfg_run_nofile')}</div>}

              {run && (<>
                <div className={`runstate s-${run.state}`}>
                  <span className="runstatedot" />{t('cfg_run_state_' + run.state) || run.state}
                  {run.rc != null && run.state !== 'done' ? ` (rc=${run.rc})` : ''}
                </div>
                <div className="runlogbar">
                  <span className="cfgpghead" style={{ border: 0, padding: 0 }}>log</span>
                  <button className="fpicon" title={t('cfg_run_copy')}
                    onClick={() => { navigator.clipboard?.writeText((run.lines || []).join('\n')); setNote(t('cfg_run_copied')); setTimeout(() => setNote(''), 1500) }}>
                    <Icon name="copy" size={14} /> {t('cfg_run_copy')}
                  </button>
                </div>
                <pre className="runlog">{(run.lines || []).join('\n') || '…'}</pre>
                {(run.outputs || []).length > 0 && (<>
                  <div className="cfgpghead">{t('cfg_run_outputs')}</div>
                  {run.outputs.map((o) => (
                    <button key={o.path} className="filerow file" title={o.path}
                      onClick={() => downloadBlob('/api/files/download?path=' + encodeURIComponent(o.path), o.name)}>
                      <span className="fchev spacer" />
                      <span className="fileicon"><Icon name="download" size={15} /></span>
                      <span className="filename">{o.name}<span className="fowner"> · {(o.size / 1024).toFixed(0)} KB</span></span>
                    </button>
                  ))}
                </>)}
              </>)}

              {runList.length > 0 && (<>
                <div className="cfgpghead">{t('cfg_run_recent')}</div>
                {runList.map((j) => (
                  <button key={j.id} className={`filerow file ${run?.id === j.id ? 'on' : ''}`} title={j.path}
                    onClick={() => openRun(j.id)}>
                    <span className={`runstatedot s-${j.state}`} />
                    <span className="filename">{j.name}<span className="fowner"> · {t('cfg_run_state_' + j.state) || j.state}</span></span>
                  </button>
                ))}
              </>)}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
