import { CustomModelConfigError, validateCustomModelConfig } from './custom-model-validation.js'
import { GatewayConfigError } from './service-errors.js'

export function preferredCatalogModel(models, preferred, defaultModel) {
  return models.find(({ id }) => id === preferred)?.id || models.find(({ id }) => id === defaultModel)?.id || models[0]?.id
}

export async function resolveUserModel({ user, preferences, gatewayService, defaultModel, selection, lookup }) {
  if (selection !== undefined && (typeof selection !== 'string' || !selection || selection.length > 200)) {
    throw new GatewayConfigError('MODEL_INVALID', '模型参数无效。')
  }
  // Explicit catalog selections need live authorization, not a preference lookup.
  const settings = preferences && (!selection || selection.startsWith('custom:')) ? await preferences.read(user.id) : null
  const preferred = selection ?? settings?.model
  if (preferred?.startsWith('custom:')) {
    const saved = settings?.customModels.find(({ id }) => `custom:${id}` === preferred)
    if (!saved) throw new CustomModelConfigError('CUSTOM_MODEL_MISSING', '自定义模型不存在，请重新选择模型。')
    const { model, baseUrl, apiKey, authType } = saved
    const customModel = await validateCustomModelConfig({ model, baseUrl, apiKey, authType }, { lookup })
    return { customModel, modelSelection: preferred }
  }
  if (!gatewayService) return { modelSelection: defaultModel }
  const { apiKey, baseUrl, models } = await gatewayService.getConfig(user)
  if (selection && !models.some(({ id }) => id === selection)) {
    throw new GatewayConfigError('MODEL_INVALID', '请选择服务端已开启的模型。')
  }
  const model = preferredCatalogModel(models, preferred, defaultModel)
  if (!model) throw new GatewayConfigError('NO_MODEL', '服务端尚未开启可用的对话模型。')
  return { gateway: { model, baseUrl, apiKey }, modelSelection: model }
}
