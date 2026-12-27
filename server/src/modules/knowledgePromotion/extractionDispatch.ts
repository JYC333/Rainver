import type {ServerConfig} from '../../config.js';
import {getDbPool} from '../../db/pool.js';
import {KnowledgeExtractionService} from './extractionService.js';
export async function assertKnowledgeExtractionDispatch(config:ServerConfig,run:Parameters<KnowledgeExtractionService['assertDispatch']>[0]){
 await new KnowledgeExtractionService(getDbPool(config.databaseUrl!)).assertDispatch(run);
}
