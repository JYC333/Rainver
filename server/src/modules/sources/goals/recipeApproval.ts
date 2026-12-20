import {stableJsonStringify} from '../../evolution/hash.js';
import type {Queryable} from '../../routeUtils/common.js';

/**
 * A recipe binding runs only the Source's own approved recipe: the connection's current
 * `active_recipe_version_id`, still `active` in `source_recipe_versions` (activated through its
 * approval), with exactly the same content as the recipe the plan carries. A plan cannot author a
 * recipe inline — an unapproved or edited copy is refused when an Agent adds it and again before and
 * during every execution, so a version superseded or disabled after the plan was written stops it.
 */
export async function approvedRecipeMatches(db:Queryable,connectionId:string,recipe:unknown):Promise<boolean>{
 const row=(await db.query<{recipe_json:unknown}>(
  `SELECT v.recipe_json FROM source_connections c JOIN source_recipe_versions v ON v.id=c.active_recipe_version_id AND v.source_connection_id=c.id AND v.space_id=c.space_id
    WHERE c.id=$1 AND v.status='active'`,[connectionId])).rows[0];
 return !!row&&stableJsonStringify(row.recipe_json)===stableJsonStringify(recipe);
}

export async function requireApprovedRecipe(db:Queryable,connectionId:string,recipe:unknown){
 if(!await approvedRecipeMatches(db,connectionId,recipe))throw new Error('source_recipe_unapproved');
}
