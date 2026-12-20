import {markedRefusal} from '../systemActions/operations/errors.js';
import {ProjectArchivedMutationError} from '../projects/access.js';
import {AgentGroupRefusal,HostDispatchRefusal} from '../agentGroups/hostDispatchErrors.js';
import {ConversationExecutionContextError} from '../sessions/executionContextService.js';
import {ConversationTurnInProgressError} from '../sessions/conversationRuntimeSessionRepository.js';
import {ConversationInputError} from '../sessions/conversationInputService.js';
import {ConversationBackendError} from '../sessions/conversationBackendRepository.js';
import {ConversationSessionConfigError} from '../sessions/sessionConfig.js';
import {RunCreateValidationError} from '../runs/repository.js';
import {RoomMutationError} from './roomMutationError.js';

export function classifyRoomRefusal(e:unknown){
  if (e instanceof ProjectArchivedMutationError
    || e instanceof RoomMutationError
    || e instanceof HostDispatchRefusal
    || e instanceof AgentGroupRefusal
    || e instanceof ConversationTurnInProgressError
    || e instanceof ConversationInputError
    || e instanceof ConversationBackendError
    || e instanceof ConversationSessionConfigError
    || e instanceof RunCreateValidationError
    || e instanceof ConversationExecutionContextError)
    return markedRefusal(e,'rooms');
  return undefined;
}
