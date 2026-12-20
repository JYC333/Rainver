import {useState} from 'react';
import {k,Notice,useOperations,type Ctx} from './viewKit';

export type Preference = {enabled:boolean; zone:string; snooze_until:string|null; item_snoozes:Record<string,string>};
export function ReminderSettings({ctx,value,refresh}:{ctx:Ctx;value?:Preference|null;refresh:()=>void}) {
  const {Button,t} = ctx.ui;
  const {command} = useOperations(ctx);
  const [busy,setBusy] = useState(false);
  const [failed,setFailed] = useState(false);
  const save = async (enabled:boolean, snooze_hours:number,zone:string) => {
    setBusy(true);
    setFailed(false);
    try {
      const result = await command<Preference>('reminder.update',{enabled,snooze_hours,zone});
      if ('status' in result && result.status === 'succeeded') refresh();
      else setFailed(true);
    } catch { setFailed(true); } finally { setBusy(false); }
  };
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const paused = value?.snooze_until && Date.parse(value.snooze_until)>Date.now();
  return <div className="flex flex-wrap items-center gap-2 text-sm">
    {value && <>
      <span>{t(k('remind_title'))} · {value.zone}</span>
      {paused && <span>{t(k('remind_until'))} {ctx.ui.formatInstant(value.snooze_until!)}</span>}
      {value.enabled && <Button size="sm" variant="outline" disabled={busy} onClick={() => save(true,paused?0:24,value.zone)}>{t(k(paused?'remind_resume':'remind_pause'))}</Button>}
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => save(!value.enabled,0,value.zone)}>{t(k(value.enabled?'remind_off':'remind_on'))}</Button>
      {local !== value.zone && !paused && <Button size="sm" variant="ghost" disabled={busy} onClick={() => save(value.enabled,0,local)}>{t(k('remind_local'))} · {local}</Button>}
    </>}
    {value===undefined && <Notice text={t(k('loading'))}/>}
    {(failed || value===null) && <><Notice tone="alert" text={t(k('load_failed'))} />
      <Button size="sm" onClick={()=>{setFailed(false);refresh();}}>{t(k('retry'))}</Button></>}
  </div>;
}
