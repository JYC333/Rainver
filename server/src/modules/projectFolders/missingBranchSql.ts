// Missing branches are historical records, even when their saved batch was never
// closed. A newer open batch invalidates the old assessment, as in currentRetention.
export const missingBranchSql=(retention:string,openWorkAt:string)=>`(COALESCE(${retention}->>'state','')='missing'
 AND COALESCE(${retention}->>'reason','')<>'missing_acknowledged'
 AND (${openWorkAt} IS NULL OR ${retention}->>'assessed_at' IS NULL
  OR ${openWorkAt}::timestamptz <= (${retention}->>'assessed_at')::timestamptz))`;
