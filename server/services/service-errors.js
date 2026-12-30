export class GatewayConfigError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export class McpConfigError extends Error {}
