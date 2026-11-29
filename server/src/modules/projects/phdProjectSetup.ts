import type {OperationActor} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import type {Queryable} from '../routeUtils/common.js';
import {instantiateAgentRole} from '../agentRoles/instantiate.js';
import {bindPluginProject} from '../plugins/projectBindings.js';
import {SpaceAssistantService} from '../agents/spaceAssistantService.js';
import {RoomRosterService} from '../rooms/rosterService.js';
import {PgRoomRepository} from '../rooms/repository.js';
import {PgSessionRepository} from '../sessions/repository.js';

/** Runs in the Project creation transaction. The new mainline cannot yet have
 * other members, an assistant or a draft. Use the normal Role, Room and
 * conversation writers so runtime preflight and audience checks stay in place. */
export async function provisionPhdProject(db: Queryable, config: ServerConfig, actor: OperationActor, projectId: string) {
  const spaceId = actor.space_id;
  const userId = actor.on_behalf_of_user_id!;
  await bindPluginProject(db, config, actor, 'phd_application', projectId);
  const agent = await instantiateAgentRole(db, config, {spaceId, userId, projectId, visibility: 'space_shared'}, 'phd_application.assistant', {});
  const rooms = new PgRoomRepository(db);
  const mainline = await rooms.getMainlineRoom(spaceId, projectId);
  if (!mainline) throw new Error('New Project mainline missing');
  const identity = {spaceId, userId};
  const preparation = await SpaceAssistantService.prepareForRoomCreator(db, config, identity);
  const manager = await new SpaceAssistantService(db, db).ensureForRoomCreator(identity, preparation, projectId);
  await rooms.addAgentMember({space_id: spaceId, room_id: mainline.id, agent_id: manager.id, role: 'manager'});
  await rooms.addAgentMember({space_id: spaceId, room_id: mainline.id, agent_id: agent.id, role: 'member'});
  const room = await rooms.getMainlineRoom(spaceId, projectId);
  await new RoomRosterService(db).saveConversationDefaults(identity, mainline.id, [{
    agent_id: agent.id, participating: false, runtime_profile_id: null, session_config: [],
  }], room!.roster_revision);
  await new PgSessionRepository(db).createRoomConversation({
    space_id: spaceId, room_id: mainline.id, project_id: projectId, project_folder_id: null,
    title: 'PhD Application', metadata: {execution_setup_started: true},
  });
}
