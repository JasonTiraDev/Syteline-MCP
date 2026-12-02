/**
 * Diagnostic logging. Always stderr: on the stdio transport, stdout carries
 * the JSON-RPC stream and any stray write there corrupts the protocol.
 */
export function log(message: string, ...details: unknown[]): void {
  console.error(`[syteline-mcp] ${message}`, ...details);
}
