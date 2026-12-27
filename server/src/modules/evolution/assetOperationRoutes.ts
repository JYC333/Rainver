import type {FastifyInstance} from 'fastify';
import type {ServerConfig} from '../../config.js';
import {registerOperationAdapters} from '../systemActions/operations/routeAdapter.js';

/** Retained Evolution asset, workflow, bundle-creation and Run URLs. */
export function registerEvolutionAssetOperationRoutes(app:FastifyInstance,config:ServerConfig):void{
 const asset='/api/v1/evolution/assets/:assetId',version=`${asset}/versions/:versionId`;
 registerOperationAdapters(app,config,[
  {method:'POST',url:'/api/v1/evolution/assets',operation:'evolution.asset.create'},
  {method:'POST',url:`${asset}/versions`,operation:'evolution.asset.version.create',params:{assetId:'asset_id'}},
  {method:'PATCH',url:version,operation:'evolution.asset.version.update',params:{assetId:'asset_id',versionId:'version_id'}},
  {method:'POST',url:`${version}/transition`,operation:'evolution.asset.version.transition',params:{assetId:'asset_id',versionId:'version_id'}},
  {method:'PUT',url:`${asset}/pins/:scopeType/:scopeId`,operation:'evolution.asset.pin.set',params:{assetId:'asset_id',scopeType:'scope_type',scopeId:'scope_id'}},
  {method:'DELETE',url:`${asset}/pins/:scopeType/:scopeId`,operation:'evolution.asset.pin.archive',params:{assetId:'asset_id',scopeType:'scope_type',scopeId:'scope_id'}},
  {method:'POST',url:`${asset}/resolve`,operation:'evolution.asset.resolve',params:{assetId:'asset_id'}},
  {method:'POST',url:`${asset}/evaluation-cases`,operation:'evolution.asset.evaluation_case.create',params:{assetId:'asset_id'}},
  {method:'POST',url:`${asset}/evaluation-cases/from-run`,operation:'evolution.asset.evaluation_case.create_from_run',params:{assetId:'asset_id'}},
  {method:'POST',url:`${version}/evaluate`,operation:'evolution.asset.evaluation.record',params:{assetId:'asset_id',versionId:'version_id'}},
  {method:'POST',url:`${version}/evaluation-cases/:caseId/execute`,operation:'evolution.asset.evaluation.execute',params:{assetId:'asset_id',versionId:'version_id',caseId:'case_id'}},
  {method:'POST',url:`${version}/promote-proposal`,operation:'evolution.asset.promotion.propose',params:{assetId:'asset_id',versionId:'version_id'}},
  {method:'POST',url:'/api/v1/evolution/workflows/from-run/preview',operation:'evolution.workflow.preview'},
  {method:'POST',url:'/api/v1/evolution/workflows/from-run/save',operation:'evolution.workflow.save'},
  {method:'POST',url:'/api/v1/evolution/bundles',operation:'evolution.bundle.create'},
  {method:'POST',url:'/api/v1/evolution/targets/:targetId/run',operation:'evolution.target.run',params:{targetId:'target_id'}},
 ]);
}
