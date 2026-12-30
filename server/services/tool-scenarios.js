export const AUTO_TOOL_SCENARIO = 'auto'
export const NO_TOOLS_SCENARIO = 'none'
export const RUNNER_SCENARIO = 'runner-control'
export const RUNNER_SERVER = 'workspace-runner'

export const runnerScenario = Object.freeze({
  id: RUNNER_SCENARIO, name: '本机编码',
  description: '查看本机编码任务、进度与结果，确认后派发新任务。',
  missingCapabilities: Object.freeze([]),
})

export class ToolScenarioError extends Error {
  constructor() {
    super('工具模式无效。')
    this.code = 'TOOL_SCENARIO_INVALID'
  }
}

const toolLabels = new Map([
  ['ToolSearch', '工具搜索'],
  [`mcp__${RUNNER_SERVER}__list_targets`, '查询 Runner 设备与仓库'],
  [`mcp__${RUNNER_SERVER}__list_tasks`, '查询 Runner 任务'],
  [`mcp__${RUNNER_SERVER}__get_task`, '读取 Runner 任务'],
  [`mcp__${RUNNER_SERVER}__prepare_task`, '准备 Runner 任务卡片'],
])

// Never expose model-provided names, tool arguments or results in progress events.
export function toolLabel(name) {
  if (toolLabels.has(name)) return toolLabels.get(name)
  return 'MCP 工具'
}

export function validateToolScenario(value, fallback = AUTO_TOOL_SCENARIO) {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !value || value.length > 100) throw new ToolScenarioError()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value)) throw new ToolScenarioError()
  return value
}

export function selectToolScenario(authorizedServers, toolScenario) {
  if (toolScenario === NO_TOOLS_SCENARIO || toolScenario === RUNNER_SCENARIO) return {}
  if (toolScenario === RUNNER_SERVER) throw new ToolScenarioError()
  if (toolScenario === AUTO_TOOL_SCENARIO) {
    const { [RUNNER_SERVER]: reserved, ...servers } = authorizedServers
    return servers
  }
  if (Object.hasOwn(authorizedServers, toolScenario)) return { [toolScenario]: authorizedServers[toolScenario] }
  throw new ToolScenarioError()
}

