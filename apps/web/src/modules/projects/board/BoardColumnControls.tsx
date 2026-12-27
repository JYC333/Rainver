import { useMountedSession } from '../../../hooks/useMountedSession'
import { useRef, useState } from 'react'
import { MoreHorizontal } from 'lucide-react'
import type { ProjectBoardColumn } from '../../../types/api'
import { useAppTranslation } from '../../../i18n'
import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { Select } from '../../../components/ui/select'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '../../../components/ui/dropdown-menu'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../../../components/ui/dialog'
import { errMsg } from '../../../lib/utils'

export function BoardColumnName({column,disabled,onRename}:{column:ProjectBoardColumn;disabled:boolean;onRename:(name:string)=>Promise<boolean>}) {
  const {t}=useAppTranslation()
  const inScope = useMountedSession()
  const [editing,setEditing]=useState(false)
  const [name,setName]=useState(column.label)
  const [error,setError]=useState('')
  const renameAtStart = useRef<typeof onRename | null>(null)
  const original=useRef(column.label)
  const pending=useRef(false)
  const cancelBlur=useRef(false)
  async function finish(){
    if(pending.current||cancelBlur.current||disabled||!renameAtStart.current)return
    const next=name.trim()
    if(!next||next===original.current){setEditing(false);setError('');return}
    pending.current=true
    setError('')
    try{if (await renameAtStart.current(next) && inScope()) setEditing(false)}
    catch(e){if (inScope()) setError(errMsg(e))}
    finally{pending.current=false}
  }
  if(!editing)return <Button variant="ghost" size="sm" className="min-w-0 flex-1 justify-start truncate border border-transparent px-1 font-medium" disabled={disabled} aria-label={t('board_ui.rename_column',{name:column.label})} onClick={()=>{renameAtStart.current=onRename;original.current=column.label;cancelBlur.current=false;setName(column.label);setError('');setEditing(true)}}>{column.label}</Button>
  return <div className="min-w-0 flex-1 space-y-1">
    <Input className="h-7 min-w-0 px-1 py-0 text-xs font-medium" autoFocus maxLength={256} aria-label={t('board_ui.name')} aria-invalid={Boolean(error)} value={name} disabled={disabled}
      onFocus={event=>event.currentTarget.select()} onChange={event=>setName(event.target.value)} onBlur={()=>void finish()}
      onKeyDown={event=>{
        event.stopPropagation()
        if(event.key==='Enter'){event.preventDefault();event.currentTarget.blur()}
        if(event.key==='Escape'){event.preventDefault();cancelBlur.current=true;setEditing(false);setError('')}
      }}/>
    {error&&<p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>
}

// `disabled` holds back submitting; `saving` alone holds a dialog open, so one refused while the columns cannot be read can still be closed.
export function BoardColumnMeaning({column,revision,disabled,saving,canWrite,onChange}:{column:ProjectBoardColumn;revision:string;disabled:boolean;saving:boolean;canWrite:boolean;onChange:(status:string)=>Promise<boolean>}) {
  const {t}=useAppTranslation()
  const inScope = useMountedSession()
  const [next,setNext]=useState<{from:string; to:string; label:string; revision:string; save:()=>Promise<boolean>}|null>(null)
  const [error,setError]=useState('')
  // Confirmed against columns that have since changed: it is chosen again from the ones now drawn, never sent.
  const outdated=next!==null&&next.revision!==revision
  const choose=(to:string)=>{if(to!==column.status_key){setError('');setNext({from:column.status_key,to,label:column.label,revision,save:()=>onChange(to)})}}
  const meanings=['inbox','ready','in_progress','waiting_for_review','blocked','done'].map(value=>({value,label:t(`board_ui.${value}`)}))
  return <>
    <div className="space-y-1 text-xs text-muted-foreground"><span>{t('board_ui.meaning')}</span>{canWrite?<Select key={revision} ariaLabel={t('board_ui.meaning_for',{name:column.label})} size="sm" disabled={disabled} value={column.status_key} onChange={choose} options={meanings}/>:<span className="ml-2">{t(`board_ui.${column.status_key}`)}</span>}</div>
    <Dialog open={next!==null} onOpenChange={open=>{if(!open&&!saving)setNext(null)}}><DialogContent><DialogHeader><DialogTitle>{t('board_ui.remap_title',{name:outdated?column.label:next?.label})}</DialogTitle><DialogDescription>{t('board_ui.remap_help')}</DialogDescription></DialogHeader>
      {next&&!outdated&&<p className="text-sm">{t(`board_ui.${next.from}`)} → {t(`board_ui.${next.to}`)}</p>}
      {next&&canWrite&&outdated&&<div className="space-y-1.5"><Select ariaLabel={t('board_ui.meaning')} value="" disabled={disabled} onChange={choose} options={[{value:'',label:t('board_ui.meaning'),disabled:true},...meanings.filter(item=>item.value!==column.status_key)]}/><p role="status" className="text-xs text-muted-foreground">{t('board_ui.choose_again')}</p></div>}
      {next&&!canWrite&&<p role="alert" className="text-sm text-destructive">{t('board_ui.read_only')}</p>}
      {error&&<p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
      <div className="mt-5 flex justify-end gap-2"><Button variant="outline" disabled={saving} onClick={()=>setNext(null)}>{t('board_ui.cancel')}</Button><Button disabled={disabled||outdated||!canWrite} onClick={()=>{if(next&&!outdated)void next.save().then(saved=>{if (saved && inScope()) setNext(null)}).catch(e=>{if (inScope()) setError(errMsg(e))})}}>{t(saving?'board_ui.saving':'board_ui.save')}</Button></div>
    </DialogContent></Dialog>
  </>
}

export function BoardColumnMenu({column,disabled,canDelete,canAdd,onAdd,onDelete}:{column:ProjectBoardColumn;disabled:boolean;canDelete:boolean;canAdd:boolean;onAdd:()=>void;onDelete:()=>void}) {
  const {t}=useAppTranslation()
  const opening=useRef(false)
  return <DropdownMenu><DropdownMenuTrigger asChild><Button size="icon" variant="ghost" className="size-7 shrink-0" disabled={disabled} aria-label={t('board_ui.column_actions',{name:column.label})}><MoreHorizontal className="size-4"/></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" onCloseAutoFocus={event=>{if(opening.current){event.preventDefault();opening.current=false}}}><DropdownMenuItem disabled={!canAdd} onSelect={()=>{opening.current=true;onAdd()}}>{t('board_ui.add_after')}</DropdownMenuItem><DropdownMenuItem className="text-destructive" disabled={!canDelete} onSelect={()=>{opening.current=true;onDelete()}}>{t('board_ui.remove')}</DropdownMenuItem></DropdownMenuContent>
  </DropdownMenu>
}

export interface BoardColumnDraftFields { name: string; status: string; error: string }

// The Board holds the fields: the form moves among the columns, and is mounted again, when its neighbour is deleted.
export function BoardColumnDraft({draft:{name,status,error},onEdit,disabled,saving,onCreate,onCancel}:{draft:BoardColumnDraftFields;onEdit:(change:Partial<BoardColumnDraftFields>)=>void;disabled:boolean;saving:boolean;onCreate:()=>void;onCancel:()=>void}) {
  const {t}=useAppTranslation()
  return <form aria-label={t('board_ui.add')} className="self-start space-y-3 rounded-xl border border-border bg-card p-3" onSubmit={event=>{event.preventDefault();if(!name.trim()||disabled)return;onCreate()}}>
    <label className="block space-y-1 text-sm"><span>{t('board_ui.name')}</span><Input autoFocus maxLength={256} value={name} disabled={disabled} onChange={e=>onEdit({name:e.target.value})}/></label>
    <div className="space-y-1 text-sm"><span>{t('board_ui.meaning')}</span><Select ariaLabel={t('board_ui.meaning')} value={status} disabled={disabled} onChange={value=>onEdit({status:value})} options={['inbox','ready','in_progress','waiting_for_review','blocked','done'].map(value=>({value,label:t(`board_ui.${value}`)}))}/></div>
    <p className="text-xs text-muted-foreground">{t('board_ui.meaning_help')}</p>
    {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="flex gap-2"><Button type="submit" size="sm" disabled={disabled||!name.trim()}>{t(saving?'board_ui.saving':'board_ui.add')}</Button><Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onCancel}>{t('board_ui.cancel')}</Button></div>
  </form>
}

export function BoardColumnRemoval({column,columns,changed,disabled,saving,onDelete,onClose}:{column:ProjectBoardColumn;columns:ProjectBoardColumn[];changed:boolean;disabled:boolean;saving:boolean;onDelete:(target:string)=>Promise<void>;onClose:()=>void}) {
  const {t}=useAppTranslation()
  const inScope = useMountedSession()
  const [target,setTarget]=useState('')
  const [error,setError]=useState('')
  const destinations=columns.filter(c=>c.status_key&&c.key!==column.key)
  return <Dialog open onOpenChange={open=>{if(!open&&!saving)onClose()}}><DialogContent>
    <DialogHeader><DialogTitle>{t('board_ui.remove_named',{name:column.label})}</DialogTitle><DialogDescription>{t('board_ui.delete_help')}</DialogDescription></DialogHeader>
    <p className="mb-2 text-sm">{t('board_ui.removed',{name:column.label})}</p>
    <Select ariaLabel={t('board_ui.destination')} value={target} disabled={disabled} onChange={setTarget} options={[{value:'',label:t('board_ui.destination'),disabled:true},...destinations.map(c=>({value:c.key,label:c.label}))]}/>
    {changed&&<p role="status" className="mt-1.5 text-xs text-muted-foreground">{t('board_ui.choose_again')}</p>}
    {error&&<p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
    <div className="mt-5 flex justify-end gap-2"><Button variant="outline" disabled={saving} onClick={onClose}>{t('board_ui.cancel')}</Button><Button variant="destructive" disabled={disabled||!destinations.some(c=>c.key===target)} onClick={()=>void onDelete(target).catch(e=>{if (inScope()) setError(errMsg(e))})}>{t(saving?'board_ui.saving':'board_ui.remove')}</Button></div>
  </DialogContent></Dialog>
}
