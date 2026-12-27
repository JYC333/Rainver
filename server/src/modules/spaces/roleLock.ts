import type { Queryable } from '../routeUtils/common.js';

/** A deterministic Space refusal. 403/404 are hidden by the operation core; 409/422 are typed. */
export class SpaceCommandError extends Error {
  constructor(readonly statusCode:403|404|409|422,message:string){super(message);this.name='SpaceCommandError';}
}

/**
 * The person's live role in this Space, held until commit. Users before
 * memberships (the `lockActivePerson` order), so neither an account disable nor
 * a role change or exit can interleave with the write that relied on it.
 */
export async function lockSpaceRole(db:Queryable,spaceId:string,userId:string):Promise<string>{
  const user=await db.query(`SELECT id FROM users WHERE id=$1 AND status='active' FOR SHARE`,[userId]);
  const member=await db.query<{role:string}>(`SELECT role FROM space_memberships WHERE space_id=$1 AND user_id=$2 AND status='active' FOR SHARE`,[spaceId,userId]);
  const role=member.rows[0]?.role;
  if(!user.rows.length||!role)throw new SpaceCommandError(404,'Space not found');
  return role;
}
