export function isFinanceLedgerEnabled(): boolean {
  return process.env.FINANCE_LEDGER_ENABLED === 'true';
}

