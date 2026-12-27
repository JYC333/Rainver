import {z} from 'zod';
import {AgentInitialRuntimeSchema,AgentRuntimeProfileCreateBodySchema,AgentRuntimeProfileUpdateBodySchema,SpaceAgentRuntimeDefaultWriteSchema} from './agents.js';
import {CliAccountChoiceSaveSchema,ConversationAccountModelSchema,IdleSummarySaveSchema} from './conversationAccounts.js';
import {ChatTurnAcceptedSchema,ChatTurnRequestSchema,ConversationRetryRequestSchema,ConversationRetryResponseSchema,ConversationCloneConfigSchema,ConversationSessionConfigSaveSchema} from './memorySessions.js';

const id=z.string().trim().min(1).max(36);
const agent={agent_id:id};
const text=z.string().nullable().optional();
const record=z.record(z.unknown()).nullable().optional();
/** Same Agent definition fields the retained REST bodies accept; domain helpers keep their trimming and value rules. */
const definition={
 description:text,system_prompt:text,
 context_policy_json:record,memory_policy_json:record,tool_policy_json:record,
 output_policy_json:record,schedule_config_json:record,output_schema_json:record,
 execution_constraints:z.unknown().optional(),
};
export const AgentReceiptSchema=z.object({id,space_id:id,agent_id:id}).strict();
/**
 * A definition write's receipt names the version its own transaction created.
 * Optional only so a receipt stored before receipts named it still replays
 * under its idempotency key; every new transaction must name it (the domain
 * handler refuses to commit a definition write without a current version).
 */
export const AgentDefinitionReceiptSchema=AgentReceiptSchema.extend({created_version_id:id.optional()}).strict();
export const AgentRuntimeProfileReceiptSchema=z.object({id,space_id:id,agent_id:id,profile_id:id}).strict();
const runCreate={
 mode:z.string().nullable().optional(),run_type:z.string().nullable().optional(),session_id:id.nullable().optional(),
 project_folder_id:id.nullable().optional(),project_id:id.nullable().optional(),prompt:z.string().nullable().optional(),
 instruction:z.string().nullable().optional(),scheduled_at:z.string().nullable().optional(),parent_run_id:id.nullable().optional(),
 runtime_profile_id:id.nullable().optional(),capability_id:z.string().nullable().optional(),capabilities_json:z.array(z.unknown()).nullable().optional(),
};
export const AgentSystemResourcesSchema=z.object({
 skills:z.array(z.string().trim().min(1).max(128)).max(4),
 data_packs:z.array(z.string().trim().min(1).max(64)).max(8),
}).strict();
export type AgentSystemResources=z.infer<typeof AgentSystemResourcesSchema>;

const conversationSettings=ConversationSessionConfigSaveSchema.extend({
 ...agent,
 allow_quota_auto_continue:z.boolean().optional(),
 /** Which accounts this conversation's Agent, or every Agent on its CLI, may use. */
 account_choice:CliAccountChoiceSaveSchema.optional(),
 /** Fix this conversation's Agent to an account and use a model that account offers. */
 account_model:ConversationAccountModelSchema.optional(),
 idle_summary:IdleSummarySaveSchema.optional(),
 /** What this Agent's clones use in this conversation; null follows the Agent. */
 clone_config:ConversationCloneConfigSchema.nullable().optional(),
}).partial({runtime_profile_id:true,session_config:true}).strict().refine(body=>
 body.account_choice!==undefined||body.account_model!==undefined||body.idle_summary!==undefined||body.clone_config!==undefined
  ? Object.keys(body).filter(key=>body[key as keyof typeof body]!==undefined).length===3
  : body.model_source!==undefined
  ? body.runtime_profile_id!==undefined && body.session_config===undefined && body.adopt_backend===undefined && body.allow_quota_model_switch===undefined && body.allow_quota_auto_continue===undefined
  : body.adopt_backend!==undefined
  ? body.runtime_profile_id!==undefined && body.session_config===undefined && body.allow_quota_model_switch===undefined && body.allow_quota_auto_continue===undefined
  : body.allow_quota_auto_continue===undefined
  ? body.runtime_profile_id!==undefined && body.session_config!==undefined
  : body.runtime_profile_id===undefined && body.session_config===undefined && body.allow_quota_model_switch===undefined,
 {message:'Save one of: runtime configuration, a confirmed backend switch, a confirmed model-source switch, the account choice, an account with its model, the idle summary setting, the clone setting, or the conversation auto-continue preference'});

/**
 * `runtime`: the person's own choice. Otherwise the Space's default decides, and
 * `expected_default_runtime` is the default they were shown: the creation is
 * refused (409) when it changed or its runtime is not installed. Without either,
 * as before, an Agent may be bound to a Server runtime still being installed.
 */
const initialRuntime={runtime:AgentInitialRuntimeSchema.optional(),expected_default_runtime:AgentInitialRuntimeSchema.optional()};

export const AGENT_OPERATION_SCHEMAS={
 'agent.create':{input:z.object({project_id:id.nullable().optional(),name:z.string(),role_instruction:text,capabilities_json:z.array(z.unknown()).nullable().optional(),tool_permissions_json:record,...initialRuntime,...definition}).strict(),output:AgentReceiptSchema},
 'agent.role.instantiate':{input:z.object({role_id:z.string().trim().min(1).max(128),role_version_id:z.string().nullable().optional(),project_id:id.nullable().optional(),name:z.string().nullable().optional(),...initialRuntime,...definition}).strict(),output:AgentReceiptSchema},
 'agent.update':{input:z.object({...agent,note_grant:z.object({mode:z.enum(['off','read','write']),folder_id:id.nullable(),revision:z.number().int().nonnegative()}).strict().optional(),name:z.string().optional(),role_instruction:text,status:z.string().optional(),...definition}).strict(),output:AgentReceiptSchema.extend({created_version_id:id.optional()}).strict()},
 /** `expected_current_version_id`: the version this edit was built on, checked on the locked Agent row (409 when it moved). */
 'agent.config.update':{input:z.object({...agent,name:z.string().nullable().optional(),expected_current_version_id:id.optional(),system_resources:AgentSystemResourcesSchema.optional(),...definition}).strict(),output:AgentDefinitionReceiptSchema},
 'agent.version.restore':{input:z.object({...agent,version_id:id}).strict(),output:AgentDefinitionReceiptSchema.extend({version_id:id}).strict()},
 'agent.runtime_default.set':{input:SpaceAgentRuntimeDefaultWriteSchema,output:z.object({id,space_id:id}).strict()},
 'agent.assistant_settings.update':{input:z.object({project_id:id.nullable().optional(),response_style:z.string().nullable().optional(),verbosity:z.string().nullable().optional(),default_context_toggles_json:z.record(z.unknown()).nullable().optional(),default_project_id:id.nullable().optional(),proposal_style:z.string().nullable().optional(),model_preferences_json:z.record(z.unknown()).nullable().optional()}).strict(),output:z.object({id,space_id:id,project_id:id.nullable()}).strict()},
 'agent.runtime_profile.create':{input:AgentRuntimeProfileCreateBodySchema.extend(agent).strict(),output:AgentRuntimeProfileReceiptSchema},
 'agent.runtime_profile.update':{input:AgentRuntimeProfileUpdateBodySchema.extend({...agent,profile_id:id}).strict(),output:AgentRuntimeProfileReceiptSchema},
 'agent.runtime_profile.ensure_host':{input:z.object({...agent,execution_host_id:id,workspace_location_id:id.nullable().optional(),workspace_mode:z.enum(['location','managed']),runtime_key:z.string().trim().min(1),runtime_installation:z.string().trim().min(1)}).strict(),output:AgentRuntimeProfileReceiptSchema},
 'conversation.session_config.save':{input:conversationSettings,output:z.object({id,space_id:id,agent_id:id,session_id:id}).strict()},
 'agent.run.create':{input:z.object({...agent,...runCreate}).strict(),output:z.object({id,space_id:id,agent_id:id,run_id:id}).strict()},
 'agent.chat.reset_context':{input:z.object({...agent,
  // The person's own direct conversation (Project or not): the Host container its turns use is reset — its own
  // for a Project conversation or one that may read private data (ADR 0032), else the person's direct one, which is also reset without it.
  session_id:id.optional()}).strict(),output:z.object({id,space_id:id,agent_id:id,session_reset:z.literal(true),thread_id:id,workspace_mode:z.enum(['location','managed'])}).strict()},
} as const;
export const AGENT_OPERATION_TITLES:Record<keyof typeof AGENT_OPERATION_SCHEMAS,string>={
 'agent.create':'Create an Agent',
 'agent.role.instantiate':'Create an Agent from a role',
 'agent.update':'Edit an Agent',
 'agent.config.update':'Append an Agent configuration version',
 'agent.version.restore':'Restore an earlier Agent configuration version',
 'agent.runtime_default.set':'Set the Space default for future Agent Runtime Profiles',
 'agent.assistant_settings.update':'Change managed Assistant preferences',
 'agent.runtime_profile.create':'Create an Agent Runtime Profile',
 'agent.runtime_profile.update':'Change an Agent Runtime Profile',
 'agent.runtime_profile.ensure_host':'Bind an Agent to a Host installation',
 'conversation.session_config.save':'Save a conversation runtime session configuration',
 'agent.run.create':'Queue an Agent Run',
 'agent.chat.reset_context':'Reset a direct Agent conversation context',
};

/** Direct conversation turns: the existing request bodies; receipts are the existing acceptance views plus their Space. */
export const AGENT_CHAT_OPERATION_SCHEMAS={
 'agent.chat.send':{input:ChatTurnRequestSchema.innerType().extend(agent).strict().superRefine((value,ctx)=>{if(!value.message&&value.input_parts.length===0)ctx.addIssue({code:'custom',path:['message'],message:'message or an input part is required'});}),output:ChatTurnAcceptedSchema.extend({space_id:id}).strict()},
 'agent.chat.retry':{input:ConversationRetryRequestSchema.extend(agent).strict(),output:ConversationRetryResponseSchema.omit({reused:true}).extend({space_id:id}).strict()},
} as const;
export const AGENT_CHAT_OPERATION_TITLES:Record<keyof typeof AGENT_CHAT_OPERATION_SCHEMAS,string>={
 'agent.chat.send':'Send a direct Agent conversation turn',
 'agent.chat.retry':'Retry a failed direct Agent conversation turn',
};
