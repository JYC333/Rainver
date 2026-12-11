// @vitest-environment node
import {it,expect} from 'vitest'
import {sourceGoalErrorKind} from '../sourceGoalErrors'
it('prefers stable codes over conflicting prose and retains old response compatibility',()=>{
 expect(sourceGoalErrorKind({code:'source_goal_stopped',message:'budget exceeded',status:409})).toBe('errorStopped')
 expect(sourceGoalErrorKind({code:'source_goal_exploration_budget_exhausted',message:'Profile missing',status:429})).toBe('errorBudget')
 expect(sourceGoalErrorKind({code:'source_goal_execution_setup_required',message:'stopped'})).toBe('errorSetup')
 expect(sourceGoalErrorKind({message:'use_credential_channel',status:422})).toBe('errorCredentials')
 expect(sourceGoalErrorKind({status:403})).toBe('errorAccess')
 expect(sourceGoalErrorKind({status:503})).toBe('errorHint')
})
it('gives the isolated-conversation refusal its own recovery, never the generic conflict a reload cannot resolve',()=>{
 expect(sourceGoalErrorKind({status:409,code:'source_goal_isolated_conversation_required',message:'source_goal_isolated_conversation_required'})).toBe('errorIsolatedConversation')
 // A persisted dispatch code is classified the same way.
 expect(sourceGoalErrorKind({code:'source_goal_isolated_conversation_required'})).toBe('errorIsolatedConversation')
 expect(sourceGoalErrorKind({status:409,message:'Run conversation scope is already bound'})).toBe('errorConflict')
})
