import { isAccountSwitch } from '../../../api/transport'
import { useMountedSession } from '../../../hooks/useMountedSession'
import { useEffect, useState } from 'react'
import { completedCommandData } from '../../../api/operations'
import { tasksApi } from '../../../api/client'
import type { ProjectBoardCard } from '../../../types/api'
import { useAppTranslation } from '../../../i18n'
import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { Textarea } from '../../../components/ui/textarea'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../../../components/ui/dialog'
import { errMsg } from '../../../lib/utils'

export default function BoardTaskEditor({card,mode,onClose,onSaved}:{card:ProjectBoardCard;mode:'edit'|'delete';onClose:()=>void;onSaved:()=>void}) {
  const inScope = useMountedSession()
  const {t}=useAppTranslation()
  const [title,setTitle]=useState(card.title)
  const [description,setDescription]=useState('')
  const [loading,setLoading]=useState(mode==='edit')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  useEffect(() => {
    if (mode !== 'edit') return
    let current = true
    void tasksApi.get(card.id).then(task => {
      if (!current || !inScope()) return
      setTitle(task.title)
      setDescription(task.description ?? '')
      setLoading(false)
    }).catch(cause => {
      if (current && inScope() && !isAccountSwitch(cause)) setError(errMsg(cause))
    })
    return () => { current = false }
  }, [card.id, mode, inScope])

  async function save() {
    if (!inScope()) return
    setBusy(true)
    setError('')
    try {
      if (mode === 'delete') completedCommandData(await tasksApi.delete(card.id, crypto.randomUUID()))
      else await tasksApi.updateCommand(card.id, {title:title.trim(), description:description || null})
    } catch (cause) {
      if (inScope() && !isAccountSwitch(cause)) setError(errMsg(cause))
      return
    } finally {
      if (inScope()) setBusy(false)
    }
    if (inScope()) onSaved()
  }
  return <Dialog open onOpenChange={open=>{if(!open&&!busy)onClose()}}><DialogContent>
    <DialogHeader><DialogTitle>{t(mode==='delete'?'board_ui.delete_title':'board_ui.edit')}</DialogTitle><DialogDescription>{mode==='delete'?t('board_ui.delete_text',{title:card.title}):card.title}</DialogDescription></DialogHeader>
    {mode==='edit'&&<div className="space-y-3"><label className="block space-y-1 text-sm"><span>{t('board_ui.title')}</span><Input maxLength={512} value={title} disabled={loading||busy} onChange={e=>setTitle(e.target.value)}/></label><label className="block space-y-1 text-sm"><span>{t('board_ui.description')}</span><Textarea value={description} disabled={loading||busy} onChange={e=>setDescription(e.target.value)}/></label></div>}
    {error&&<p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
    <div className="mt-5 flex justify-end gap-2"><Button variant="outline" disabled={busy} onClick={onClose}>{t('board_ui.cancel')}</Button><Button variant={mode==='delete'?'destructive':'default'} disabled={loading||busy||!title.trim()} onClick={save}>{t(busy?(mode==='delete'?'board_ui.deleting':'board_ui.saving'):(mode==='delete'?'board_ui.delete':'board_ui.save'))}</Button></div>
  </DialogContent></Dialog>
}
