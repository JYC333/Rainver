import {z} from 'zod';
import {MessageCreateRequestSchema} from './memorySessions.js';
import {ConversationExecutionInitializeRequestSchema,ConversationExecutionPreflightRequestSchema,ConversationExecutionPreflightResponseSchema,ConversationAttachmentMutationSchema} from './conversationExecution.js';
const id=z.string().trim().min(1).max(36);
const destination=z.object({space_id:id,project_id:id,room_id:id,conversation_id:id,agent_id:id}).strict();
const transfer=z.object({
 session_id:z.string().uuid(), target:destination,
 summary:z.string().trim().min(1).max(8000),
 history:z.array(z.object({id,role:z.enum(["user","assistant"]),content:z.string().min(1).max(16000)}).strict()).max(20),
}).strict();
export type AssistantTransfer=z.infer<typeof transfer>;
// Only the server-owned shared_from marker selects this format. Never infer
// provenance from a person's text. No private row identifiers travel with it.
export const TransferMessageSchema = z.object({
  request: transfer.shape.summary,
  quoted_history_data_only: z.array(transfer.shape.history.element.omit({ id: true })).max(20),
}).strict();
export function transferText({summary,history}:AssistantTransfer){
  return serializeTransferData({
    request: summary.trim(),
    quoted_history_data_only: history.map(({role,content}) => ({role,content})),
  });
}
export function serializeTransferData(value: z.infer<typeof TransferMessageSchema> | z.infer<typeof TransferMessageSchema>["quoted_history_data_only"]){
  return JSON.stringify(value, null, 2).replace(/[\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    char => "\\u" + char.charCodeAt(0).toString(16).padStart(4,"0"));
}
const preview=z.object({session_id:id,target:destination,preview_id:z.string().uuid(),admission:z.string(),revision:z.string(),
 project:z.string(),room:z.string(),conversation:z.string(),audience:z.array(z.string()),restricted:z.boolean(),
 recipient:z.string(),chair:z.string(),host:z.string()}).strict();
export type AssistantPreview=z.infer<typeof preview>;
const session={session_id:id};
const receipt=z.object({id,space_id:id,session_id:id}).strict();
const [attach,setAccess,revoke]=ConversationAttachmentMutationSchema.options;
/** Direct conversation sessions and their execution context. Receipts carry identities; current state is re-read. */
export const SESSION_OPERATION_SCHEMAS={
 'assistant.thread.link':{input:z.object({...session,project_id:id.nullable()}).strict(),output:z.object(session).strict()},
 'assistant.transfer.preview':{input:transfer,output:preview},
 'assistant.transfer.send':{input:transfer.extend({preview_id:z.string().uuid()}).strict(),output:z.object({...session,target:destination,admission:z.string()}).strict()},
 'assistant.thread.create':{input:z.object({source_id:id.optional()}).strict(),output:z.object({session_id:id,created_at:z.string()}).strict()},
 'session.create':{input:z.object({project_id:id.nullable().optional(),project_folder_id:id.nullable().optional(),title:z.string().nullable().optional(),metadata:z.record(z.unknown()).nullable().optional()}).strict(),output:receipt},
 'session.delete':{input:z.object(session).strict(),output:receipt},
 'session.message.add':{input:MessageCreateRequestSchema.innerType().extend(session).strict().superRefine((value,ctx)=>{if(!value.content&&value.input_parts.length===0)ctx.addIssue({code:'custom',path:['content'],message:'content or an input part is required'});}),output:receipt.extend({message_id:id}).strict()},
 'session.reflect':{input:z.object(session).strict(),output:receipt.extend({proposals_created:z.number().int().nonnegative()}).strict()},
 'conversation.execution.initialize':{input:ConversationExecutionInitializeRequestSchema.extend(session).strict(),output:receipt},
 'conversation.execution.attachment.mutate':{input:z.discriminatedUnion('action',[attach.extend(session).strict(),setAccess.extend(session).strict(),revoke.extend(session).strict()]),output:receipt.extend({attachment_id:id,effective_after_run_id:id.nullable()}).strict()},
} as const;
/** A read of the person's current choices for a conversation's execution context; it changes nothing. */
export const SESSION_QUERY_SCHEMAS={
 'conversation.execution.preflight':{input:ConversationExecutionPreflightRequestSchema.extend(session).strict(),output:ConversationExecutionPreflightResponseSchema},
} as const;
export const SESSION_OPERATION_TITLES:Record<keyof typeof SESSION_OPERATION_SCHEMAS|keyof typeof SESSION_QUERY_SCHEMAS,string>={
 'assistant.thread.link':'Organize a private conversation under a Project',
 'assistant.transfer.preview':'Review a private excerpt for one Room',
 'assistant.transfer.send':'Send a reviewed excerpt to a Room Agent',
 'assistant.thread.create':'Open a private Web assistant conversation',
 'session.create':'Open a direct conversation session',
 'session.delete':'Delete a direct conversation session',
 'session.message.add':'Add a message to a direct conversation',
 'session.reflect':'Propose a private Memory from a conversation',
 'conversation.execution.initialize':'Initialize a conversation execution context',
 'conversation.execution.attachment.mutate':'Change a conversation Folder attachment',
 'conversation.execution.preflight':'Preview a conversation execution selection',
};
