import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api'
import { useT } from '../../i18n'
import { confirmDialog } from '../../confirm'

export default function TemplateLibrary() {
  const t = useT()
  const navigate = useNavigate()
  const [templates, setTemplates] = useState([])
  const [types, setTypes] = useState([])
  const [departments, setDepartments] = useState([])
  const [form, setForm] = useState({ name: '', contract_type: 'MSA', department_id: '', description: '' })
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)

  const load = () => api.get('/authoring/templates?include_inactive=false').then(setTemplates).catch((e) => setError(e.message))
  useEffect(() => {
    load()
    api.get('/contracts/types').then((r) => setTypes(r.types)).catch(() => {})
    api.get('/departments').then(setDepartments).catch(() => {})
  }, [])

  async function create() {
    if (!form.name.trim()) return
    setError(null)
    try {
      await api.post('/authoring/templates', {
        name: form.name.trim(), contract_type: form.contract_type || null,
        department_id: form.department_id ? Number(form.department_id) : null,
        description: form.description || null,
      })
      setForm({ name: '', contract_type: 'MSA', department_id: '', description: '' })
      setMessage(t('templates.created'))
      load()
    } catch (e) { setError(e.message) }
  }

  async function editBody(tpl) {
    // Author the template body by creating a draft from it, editing, then re-promoting.
    try {
      const d = await api.post('/authoring/drafts', {
        origin: 'template', template_id: tpl.id, title: t('templates.editTitle', { name: tpl.name }),
      })
      navigate(`/authoring/drafts/${d.id}`)
    } catch (e) { setError(e.message) }
  }

  async function remove(id) {
    if (!await confirmDialog(t('templates.deleteConfirm'))) return
    try { await api.del(`/authoring/templates/${id}`); load() } catch (e) { setError(e.message) }
  }

  return (
    <div>
      <h2>{t('templates.title')}</h2>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      <div className="card">
        <h3>{t('templates.newTemplate')}</h3>
        <div className="split">
          <div className="pane">
            <label htmlFor="templatelibrary-name">{t('templates.colName')}</label>
            <input id="templatelibrary-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={t('templates.namePlaceholder')} />
            <label htmlFor="templatelibrary-contract-type">{t('start.contractType')}</label>
            {/* Contract types are the register's own values, not labels. */}
            <input id="templatelibrary-contract-type" list="tpl-types" value={form.contract_type} onChange={(e) => setForm({ ...form, contract_type: e.target.value })} />
            <datalist id="tpl-types">
              {['MSA', 'SOW', 'NDA', 'Service Agreement', 'Purchase Agreement', 'Amendment', 'Renewal', ...types]
                .filter((v, i, a) => a.indexOf(v) === i).map((kind) => <option key={kind} value={kind} />)}
            </datalist>
          </div>
          <div className="pane">
            <label htmlFor="templatelibrary-department-optional">{t('templates.departmentOptional')}</label>
            <select id="templatelibrary-department-optional" value={form.department_id} onChange={(e) => setForm({ ...form, department_id: e.target.value })}>
              <option value="">{t('templates.any')}</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <label htmlFor="templatelibrary-description">{t('templates.colDescription')}</label>
            <input id="templatelibrary-description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </div>
        </div>
        <div style={{ marginTop: 10 }}>
          <button onClick={create} disabled={!form.name.trim()}>{t('templates.createTemplate')}</button>
          <span className="hint" style={{ marginLeft: 10 }}>{t('templates.seedHint')}</span>
        </div>
      </div>

      <div className="card">
        <h3>{t('templates.heading')}</h3>
        <table className="grid">
          <thead><tr><th>{t('templates.colName')}</th><th>{t('templates.colType')}</th>
            <th>{t('templates.colDept')}</th><th>{t('templates.colVersion')}</th>
            <th>{t('templates.colDescription')}</th><th /></tr></thead>
          <tbody>
            {templates.map((tpl) => (
              <tr key={tpl.id}>
                <td>{tpl.name}</td><td>{tpl.contract_type || '—'}</td>
                <td>{tpl.department_name || t('templates.any')}</td>
                <td>{t('templates.version', { n: tpl.version })}</td>
                <td className="hint">{tpl.description || '—'}</td>
                <td>
                  <div className="toolbar" style={{ margin: 0 }}>
                    <button className="secondary" onClick={() => editBody(tpl)}>{t('templates.editBody')}</button>
                    <button className="danger" aria-label={t('action.delete')} onClick={() => remove(tpl.id)}>×</button>
                  </div>
                </td>
              </tr>
            ))}
            {templates.length === 0 && <tr><td colSpan="6" className="hint">{t('templates.noTemplates')}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
