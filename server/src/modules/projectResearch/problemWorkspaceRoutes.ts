import {ProjectResearchReportRepository} from "./reportRepository.js";
import type { FastifyInstance } from 'fastify';
import type { ModuleContext } from '../../gateway/routeRegistry.js';
import { dbPool, HttpError, params, query, resolveIdentity, sendRouteError } from '../routeUtils/common.js';
import { ProjectOperationService } from '../projects/projectOperationService.js';
import { assertProjectReadable } from '../projects/access.js';
import { assertThreadReadable } from '../inquiry/threadAccess.js';
import { researchMetadataReadableSql } from './researchOperationMetadata.js';
export function registerProblemResearchRoutes(app: FastifyInstance, context: ModuleContext) {
    app.get('/api/v1/projects/:projectId/research/report-page',async(request,reply)=>{
      const identity=await resolveIdentity(context.config,request,reply);if(!identity)return reply;
      try {
        const { after_report_id: cursor, workflow_id: workflow } = query(request);
        if (cursor !== undefined && (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 128))
          throw new HttpError(422, 'Invalid report cursor');
        if (workflow !== undefined && (typeof workflow !== 'string' || !workflow.trim() || workflow.length > 128))
          throw new HttpError(422, 'Invalid research workflow');
        return reply.send(await new ProjectResearchReportRepository(dbPool(context.config))
          .page(identity, String(params(request).projectId), cursor ?? null, workflow ?? null));
      } catch (error) {
        return sendRouteError(reply, error);
      }
    });
    app.get('/api/v1/projects/:projectId/inquiry/threads/:threadId/research-operations', async (request, reply) => {
        const identity = await resolveIdentity(context.config, request, reply);
        if (!identity)
            return reply;
        try {
            const p = params(request), db = dbPool(context.config), project = String(p.projectId), thread = String(p.threadId);
            await assertProjectReadable(db, identity.spaceId, project, identity.userId);
            await assertThreadReadable(db, identity, project, thread, 'read_content');
            const cursor=query(request).after_operation_id;
            if(cursor!==undefined&&(typeof cursor!=='string'||!cursor.trim()||cursor.length>128))throw new HttpError(422,'Invalid operation cursor');
            if(cursor){const found=await db.query(`SELECT id FROM project_operations op WHERE id=$1 AND space_id=$2 AND project_id=$3 AND research_call_json->>'thread_id'=$4 AND ${researchMetadataReadableSql('op','$5')}`,[cursor,identity.spaceId,project,thread,identity.userId]);if(!found.rows[0])throw new HttpError(422,'Invalid operation cursor');}
            const rows = await db.query<{
                id: string;
            }>(`SELECT op.id FROM project_operations op WHERE space_id=$1 AND project_id=$2 AND research_call_json->>'thread_id'=$3 AND ($5::varchar IS NULL OR (op.created_at,op.id)<(SELECT created_at,id FROM project_operations WHERE id=$5 AND space_id=$1 AND project_id=$2 AND research_call_json->>'thread_id'=$3)) AND ${researchMetadataReadableSql('op', '$4')} ORDER BY op.created_at DESC,op.id DESC LIMIT 51`, [identity.spaceId, project, thread, identity.userId, query(request).after_operation_id ?? null]);
            const service = new ProjectOperationService(db);
            const items = [];
            for (const row of rows.rows.slice(0, 50))
                items.push(await service.get(identity, project, row.id));
            return reply.send({ items, next_cursor: rows.rows.length > 50 ? rows.rows[49]!.id : null });
        }
        catch (error) {
            return sendRouteError(reply, error);
        }
    });
}
