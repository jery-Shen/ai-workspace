import { createHash } from 'node:crypto'
import { RunnerHubError } from './runner-hub.js'
import { createManagedGrant } from './runner-managed.js'
import { GatewayConfigError } from './service-errors.js'
import { CustomModelConfigError } from './custom-model-validation.js'
import { resolveUserModel } from './model-resolver.js'

function inputForTask(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RunnerHubError('任务参数无效。')
  const { deviceId, repoId, prompt, mode, toolIds, managedToolIds } = input
  return { deviceId, repoId, prompt, mode, ...(toolIds !== undefined && { toolIds }), ...(managedToolIds !== undefined && { managedToolIds }) }
}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function createRunnerTaskService({ hub, gatewayService, preferences, mcpService, defaultModel } = {}) {
  if (!hub) throw new Error('Runner hub is required')

  async function gatewayFor(user, input, images = []) {
    if (!gatewayService) {
      if (images.length) throw new RunnerHubError('图片输入需要工作台模型网关。', 409)
      return { gateway: undefined, model: defaultModel }
    }
    try {
      const [{ gateway, customModel, modelSelection }, managed] = await Promise.all([
        resolveUserModel({ user, preferences, gatewayService, defaultModel }),
        createManagedGrant(mcpService, user, input.managedToolIds),
      ])
      const connection = { ...(gateway || customModel), images, ...(managed && { managed }) }
      return { gateway: connection, model: connection.model || modelSelection || defaultModel }
    } catch (error) {
      if (error?.code === 'NO_MODEL') throw new RunnerHubError(error.message, 403)
      if (error instanceof CustomModelConfigError) throw new RunnerHubError(error.message)
      if (error instanceof RunnerHubError) throw error
      throw new RunnerHubError(error instanceof GatewayConfigError ? error.message : '无法获取 AI 网关配置。', 503)
    }
  }

  async function admit(user, input, images) {
    const taskInput = inputForTask(input)
    const resolved = await gatewayFor(user, taskInput, images)
    try {
      const prepared = hub.prepareTask(user.id, taskInput, resolved.gateway)
      const value = {
        ownerId: user.id,
        deviceId: prepared.device.id,
        deviceName: prepared.device.name,
        repoId: prepared.repo.id,
        repoName: prepared.repo.name,
        baseUrl: resolved.gateway?.baseUrl,
        managedToolIds: taskInput.managedToolIds,
        prompt: prepared.prompt,
        mode: prepared.mode,
        tools: prepared.selectedTools,
        managedBinding: resolved.gateway?.managed?.binding,
        model: resolved.model,
      }
      return {
        taskInput,
        prepared,
        gateway: resolved.gateway,
        model: resolved.model,
        fingerprint: fingerprint(value),
      }
    } catch (error) {
      resolved.gateway?.managed?.close()
      throw error
    }
  }

  async function prepare(user, input) {
    const admitted = await admit(user, input, [])
    try {
      return {
        deviceName: admitted.prepared.device.name,
        repoName: admitted.prepared.repo.name,
        model: admitted.model,
        tools: [
          ...admitted.prepared.selectedTools.map(item => item.name || item.id),
          ...(admitted.taskInput.managedToolIds || []).map(id => `Managed MCP：${id}`),
        ],
        fingerprint: admitted.fingerprint,
      }
    } finally {
      // A preview never reaches Runner, so its one-run Managed grant must not survive.
      admitted.gateway?.managed?.close()
    }
  }

  async function create(user, input, images = []) {
    const taskInput = inputForTask(input)
    const { gateway } = await gatewayFor(user, taskInput, images)
    try {
      return await hub.createTask(user.id, taskInput, gateway)
    } catch (error) {
      gateway?.managed?.close()
      throw error
    }
  }

  async function dispatch(user, input, { taskId, fingerprint: expectedFingerprint, handoff } = {}) {
    if (!taskId) throw new RunnerHubError('缺少派发任务 ID。')
    const admitted = await admit(user, input, [])
    if (typeof expectedFingerprint !== 'string' || admitted.fingerprint !== expectedFingerprint) {
      admitted.gateway?.managed?.close()
      throw new RunnerHubError('任务目标、模型或工具配置已变更，请重新确认。', 409)
    }
    let handedOff = false
    try {
      const result = await hub.dispatchTask(user.id, admitted.taskInput, admitted.gateway, taskId, handoff)
      handedOff = true
      return result
    } finally {
      if (!handedOff) admitted.gateway?.managed?.close()
    }
  }

  async function resolveGateway(user, managedToolIds, images = []) {
    return (await gatewayFor(user, { managedToolIds }, images)).gateway
  }

  return { prepare, create, dispatch, resolveGateway }
}
