import type {FastifyInstance} from 'fastify';
import type {ModuleContext} from '../../gateway/routeRegistry.js';
import {registerOperationAdapters} from '../systemActions/operations/routeAdapter.js';

export function registerSourceSubscriptionOperationRoutes(app: FastifyInstance, context: ModuleContext) {
  registerOperationAdapters(app, context.config, [
    {
      method: 'POST',
      url: '/api/v1/sources/channels/:channelId/subscription',
      operation: 'source.channel.set_subscription',
      params: {channelId: 'source_channel_id'},
    },
    {
      method: 'POST',
      url: '/api/v1/sources/recommendations/:channelId/decision',
      operation: 'source.recommendation.decide',
      params: {channelId: 'source_channel_id'},
    },
  ]);
}
