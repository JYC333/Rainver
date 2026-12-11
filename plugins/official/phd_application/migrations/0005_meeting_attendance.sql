-- rainver:plugin-squash [["0005_interview_attendance",114],["0006_normalize_meetings",575]]
ALTER TABLE "plugin_phd_application"."application_deadlines" ADD COLUMN "attended" boolean DEFAULT false NOT NULL;
-- Preserve formal interviews and their Gmail fact keys. Reclassify only dated
-- records with an explicit meeting label and no obvious preparation/follow-up wording.
UPDATE "plugin_phd_application"."application_deadlines"
SET kind = 'meeting'
WHERE kind IN ('other', 'supervisor_contact')
  AND label ~* '(课题会谈|导师会谈|组会|会谈|面谈|面试|会议|\m(meeting|interview|research chat|supervisor chat)\M)'
  AND label !~* '(准备|材料|跟进|取消|改期|纪要|总结|预约|安排|提交|确认|\m(prep|prepare|preparation|materials?|cancel|reschedule|follow[ -]?up|notes|minutes|summary|schedule|book|arrange|confirm|submit)\M)';
