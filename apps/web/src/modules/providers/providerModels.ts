import { providersApi, type ModelProviderOut } from '../../api/client'

type ModelCatalogProvider = Pick<ModelProviderOut, 'id' | 'provider_type'>

/** MiniMax models are read live and never typed by hand: its list is the whole truth of what a key may call. */
export function modelsAreClosedList(provider: Pick<ModelProviderOut, 'provider_type'> | null | undefined): boolean {
  return provider?.provider_type === 'minimax'
}

/** The one way a picker reads a service's models, so every place offers the same list. */
export async function readProviderModels(provider: ModelCatalogProvider, spaceId?: string): Promise<string[]> {
  const result = spaceId
    ? await providersApi.models(provider.id, modelsAreClosedList(provider), { spaceId })
    : modelsAreClosedList(provider)
    ? await providersApi.models(provider.id, true)
    : await providersApi.models(provider.id)
  return result?.models ?? []
}
