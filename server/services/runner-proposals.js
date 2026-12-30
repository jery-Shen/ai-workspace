import { randomUUID } from 'node:crypto'
import { RunnerHubError } from './runner-hub.js'
import { AUTO_TOOL_SCENARIO, RUNNER_SCENARIO } from './tool-scenarios.js'

// Called under the chat thread lease. Only a pending proposal can cross the dispatch boundary.
export async function updateRunnerProposal({ store, tasks, hub, user, threadId, id, action }) {
  if (action !== 'confirm' && action !== 'cancel') throw new RunnerHubError('卡片操作无效。')
  const thread = await store.get(threadId, user.id)
  if (!thread) throw new RunnerHubError('会话不存在或已过期。', 404)
  if (thread.channel === 'external' || ![RUNNER_SCENARIO, AUTO_TOOL_SCENARIO].includes(thread.toolScenario)) {
    throw new RunnerHubError('该会话不能派发 Runner 任务。', 403)
  }
  // Only the bot supplies this verifier. Never accept channel or authorization from HTTP input.
  const card = thread.messages.find(message => message.runnerCard?.kind === 'proposal' && message.runnerCard.id === id)?.runnerCard
  if (!card) throw new RunnerHubError('任务卡片不存在。', 404)
  const save = async () => {
    thread.updatedAt = Date.now()
    await store.save(thread)
    return card
  }
  const created = task => {
    card.state = 'created'
    card.status = task.status
    delete card.error
    thread.runnerContext = { taskId: task.id }
    return save()
  }
  if (action === 'confirm' && card.state === 'created') return card
  if (action === 'cancel' && card.state === 'cancelled') return card
  if (action === 'confirm' && card.state === 'dispatching') {
    // The first request may have lost its final save. Never retry the actual run.
    let result
    try { result = await hub.getTask(user.id, card.taskId) }
    catch { return card }
    return created(result.task)
  }
  const proposal = thread.runnerProposal
  if (card.state !== 'pending' || proposal?.id !== id) throw new RunnerHubError('卡片已失效，请查看最新任务卡片。', 409)
  if (Date.now() >= card.expiresAt) throw new RunnerHubError('任务卡片已过期，请重新生成。', 409)
  delete thread.runnerProposal
  if (action === 'cancel') {
    card.state = 'cancelled'
    return save()
  }
  card.state = 'dispatching'
  card.taskId = randomUUID()
  card.error = '派发结果待核实，请重新核实或前往本机编码查看。'
  await save()
  let result
  try {
    result = await tasks.dispatch(user, proposal.input, { taskId: card.taskId, fingerprint: proposal.fingerprint })
  } catch (error) {
    if (!(error instanceof RunnerHubError)) return card
    card.state = 'failed'
    card.error = error.message
    delete card.taskId
    return save()
  }
  return created(result.task)
}
