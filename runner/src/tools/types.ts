export type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

export type ToolSession = {
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  call(name: string, input: Record<string, unknown>): Promise<ToolContent[]>
  /** Present while a task owns a live browser page, including between turns. */
  readonly pageClosed?: Promise<void>
  close(): Promise<void>
}
