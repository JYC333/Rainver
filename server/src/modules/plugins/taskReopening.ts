// The canonical Task flow history distinguishes a reopen from a date or title edit.
export const reopenedTaskAt = `(SELECT e.occurred_at::text FROM project_work_events e
  WHERE (e.space_id,e.project_id,e.subject_id)=(tasks.space_id,tasks.project_id,tasks.id)
    AND e.subject_type='task' AND e.event_kind='task.flow_changed'
    AND e.data_json->>'from' IN ('done','cancelled') AND e.data_json->>'to' NOT IN ('done','cancelled')
  ORDER BY e.occurred_at DESC,e.seq DESC LIMIT 1) AS reopened_at`;
