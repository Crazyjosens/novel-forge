/**
 * Verified DSH model/quota visibility for the running DSH 0.3.0-rc.5 install.
 * S0 only records these facts; nothing here calls a model or the network.
 */
export const QUOTA_VISIBILITY = Object.freeze({
  verifiedDshVersion: '0.3.0-rc.5',
  modelEntry: 'ctx.llm (adapter registry + stream(options)); ctx.modelController.catalog(); ctx.agentDefaultModel',
  balanceApi: 'ctx.deepseekAccount.getBalance(client) is an owner-visible Remote returning normal_wallets/bonus_wallets; requires a logged-in DeepSeek account grant; failures are reported as failures, never a fake zero.',
  perCallUsage: 'ctx.llm.stream yields a { type: "usage", usage: TokenUsage } chunk before finish (inputTokens/outputTokens/totalTokens/cache/reasoning).',
  sessionStats: 'The sessionStats projection exposes turns/steps/llmMs/toolMs/ttftMs/decodeMs/decodeTokens; it is not a wallet balance.',
  tokenMeter: 'ctx.tokenMeter gives context-pressure estimates and per-session measurements, not account balance.',
  hardStopSignals: ['QUOTA', 'ACCOUNT_QUOTA'],
  retryableSignal: 'RATE_LIMIT',
  exactRemaining: 'No pre-call exact remaining-quota or per-call price ceiling is exposed to the thin layer. Exact balance is only observable through getBalance for a signed-in DeepSeek account; other providers/routes may have no balance signal.',
  strategy: 'Persist every ProductionJob checkpoint before a model step. On QUOTA/ACCOUNT_QUOTA pause with reason quota; on RATE_LIMIT pause/back off within a bounded budget; never assume a precise auto-stop when the provider gives no signal. No model call happens in S0.',
})
