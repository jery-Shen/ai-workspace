import express from 'express'
import { CustomModelConfigError, validateSavedModel } from '../services/custom-model-validation.js'
import { GatewayConfigError } from '../services/service-errors.js'
import { preferredCatalogModel } from '../services/model-resolver.js'

const catalogCacheMs = 30_000
const maxModels = 50
const publicModels = (models) => models.map(({ id, name, model, baseUrl, authType }) => ({ id, name, model, baseUrl, authType }))

function findCustom(settings, id) {
  const item = settings.customModels.find((item) => item.id === id)
  if (!item) throw new CustomModelConfigError('CUSTOM_MODEL_MISSING', '自定义模型不存在，请刷新后重试。')
  return item
}

export function createModelRouter({ preferences, gatewayService, defaultModel, lookup }) {
  const router = express.Router()
  const pendingLists = new Map()
  // Concurrent status requests share only the display list, never credentials or live send authorization.
  function loadCatalogModels(user) {
    if (!pendingLists.has(user.id)) {
      pendingLists.set(user.id, gatewayService.getConfig(user)
        .then(({ models }) => models.map(({ id, name }) => ({ id, name })))
        .finally(() => pendingLists.delete(user.id)))
    }
    return pendingLists.get(user.id)
  }
  router.use(['/status', '/preferences', '/custom-models'], (_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })

  router.get('/status', async (req, res) => {
    if (!gatewayService) return res.json({ available: true, model: defaultModel, authentication: 'not_verified' })
    let settings
    try {
      settings = await preferences?.read(req.user.id)
    } catch {
      return res.status(503).json({ available: false, retryable: true, message: '无法读取模型配置，请稍后重试。' })
    }
    let models = settings?.catalogModels ?? []
    const stale = !settings?.catalogUpdatedAt || Date.now() - settings.catalogUpdatedAt >= catalogCacheMs
    const refreshing = stale && req.query.refresh !== '1' && Boolean(models.length || settings?.customModels.length)
    let failure
    if (stale && !refreshing) {
      try {
        models = await loadCatalogModels(req.user)
      } catch (error) {
        const retryable = !(error instanceof GatewayConfigError) || ['GATEWAY_READ_FAILED', 'GATEWAY_MODELS_INVALID'].includes(error.code)
        failure = { retryable, message: error instanceof GatewayConfigError ? error.message : '无法获取用户 AI 网关配置。' }
        if (!retryable) models = []
      }
      // Never refresh a stale timestamp on temporary failure, or cache gateway credentials.
      if (settings && (!failure || (!failure.retryable && settings.catalogModels.length))) {
        const catalogUpdatedAt = failure ? 0 : Date.now()
        try {
          settings = await preferences.update(req.user.id, (current) => ({ ...current, catalogModels: models, catalogUpdatedAt }), settings)
        } catch { /* The live list is still usable if a cache write fails. */ }
      }
    }
    const customModels = publicModels(settings?.customModels ?? [])
    const model = customModels.some(({ id }) => `custom:${id}` === settings.model)
      ? settings.model : preferredCatalogModel(models, settings?.model, defaultModel) || ''
    res.status(failure && !models.length && !customModels.length ? 503 : 200).json({
      available: Boolean(model), model, models, customModels,
      authentication: failure || refreshing ? 'not_verified' : 'gateway',
      ...(refreshing ? { refreshing: true } : failure ?? (!models.length ? { message: '服务端尚未开启可用的对话模型。' } : {})),
      ...((refreshing || failure) && models.length ? { cached: true } : {}),
    })
  })

  router.put('/preferences', async (req, res) => {
    const model = req.body?.model
    if (typeof model !== 'string' || !model || model.length > 200) return res.status(400).json({ error: '模型参数无效。' })
    const custom = model.startsWith('custom:')
    if (!custom) {
      try {
        const gateway = await gatewayService?.getConfig(req.user)
        if (!gateway?.models.some((item) => item.id === model)) return res.status(400).json({ error: '请选择服务端已开启的模型。' })
      } catch {
        return res.status(503).json({ saved: false, message: '暂时无法验证服务端模型，请稍后重试。' })
      }
    }
    try {
      await preferences.update(req.user.id, (current) => {
        if (custom) findCustom(current, model.slice('custom:'.length))
        return { ...current, model }
      })
      res.json({ saved: true })
    } catch (error) {
      if (error instanceof CustomModelConfigError) return res.status(400).json({ saved: false, message: error.message })
      res.json({ saved: false, message: '偏好保存失败，其他通道和下次登录不会同步本次切换。' })
    }
  })

  const modify = (change) => async (req, res) => {
    try {
      const { customModels, model } = await preferences.update(req.user.id, (current) => change(current, req))
      res.json({ customModels: publicModels(customModels), model })
    } catch (error) {
      if (!(error instanceof CustomModelConfigError)) return res.status(503).json({ error: '暂时无法保存模型配置，请稍后重试。' })
      const status = error.code === 'CUSTOM_MODEL_EXISTS' ? 409 : error.code === 'CUSTOM_MODEL_MISSING' ? 404 : 400
      res.status(status).json({ error: error.message })
    }
  }

  router.post('/custom-models', modify(async (current, req) => {
    if (current.customModels.length >= maxModels) {
      throw new CustomModelConfigError('CUSTOM_MODEL_LIMIT', '每个账号最多保存 50 个自定义模型。')
    }
    if (current.customModels.some(({ id }) => id === req.body?.id)) {
      throw new CustomModelConfigError('CUSTOM_MODEL_EXISTS', '自定义模型 ID 重复，未覆盖已有配置。')
    }
    const added = await validateSavedModel(req.body, { lookup })
    return { ...current, customModels: [...current.customModels, added], model: `custom:${added.id}` }
  }))
  router.put('/custom-models/:id', modify(async (current, req) => {
    const previous = findCustom(current, req.params.id)
    if (req.body?.id !== previous.id) throw new CustomModelConfigError('CUSTOM_MODEL_INVALID')
    const updated = await validateSavedModel(req.body, { previous, lookup })
    return { ...current, customModels: current.customModels.map((item) => item === previous ? updated : item) }
  }))
  router.delete('/custom-models/:id', modify((current, req) => {
    const removed = findCustom(current, req.params.id)
    const model = current.model === `custom:${removed.id}`
      ? preferredCatalogModel(current.catalogModels, null, defaultModel) ?? null : current.model
    return { ...current, model, customModels: current.customModels.filter((item) => item !== removed) }
  }))
  return router
}
