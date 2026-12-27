import type {FastifyInstance} from 'fastify';
import type {ModuleContext} from '../../../gateway/routeRegistry.js';

import {registerOperationAdapterRoutes} from "../../systemActions/sessionOperationAdapters.js";
export const PROJECT_INGRESS_ROUTES=[
 ['PATCH','/api/v1/projects/:projectId/information-monitoring/details','project.monitoring.details.update'],
 ['PATCH','/api/v1/projects/:projectId/information-monitoring/state','project.monitoring.state.update'],
 ['POST','/api/v1/projects/:projectId/information-monitoring/source-setup','project.monitoring.source.setup'],
 ['POST','/api/v1/projects/:projectId/information-monitoring/proposals','project.monitoring.proposal.create'],
 ['POST','/api/v1/projects/:projectId/information-monitoring/reconcile','project.monitoring.reconcile'],
 ['POST','/api/v1/projects/:projectId/information-monitoring/runs','project.monitoring.run.start'],
 ['POST','/api/v1/projects/:projectId/information-monitoring/items/:itemId/feedback','project.monitoring.feedback'],
 ['POST','/api/v1/projects/:projectId/sources/propose-bind','project.source.bind.propose'],
 ['POST','/api/v1/projects/:projectId/sources/propose-setup','project.source.setup.propose'],
 ['POST','/api/v1/projects/public-summaries/feedback','project.summary.feedback'],
 ['POST','/api/v1/projects/:projectId/public-summary/draft','project.public_summary.draft.generate'],
 ['POST','/api/v1/projects/retrieval/brief','project.summary.brief.request'],
] as const;
export function registerProjectIngressOperationRoutes(app:FastifyInstance,context:ModuleContext){registerOperationAdapterRoutes(app,context,PROJECT_INGRESS_ROUTES);}
