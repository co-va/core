function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function clientPaymentReceipt(value: unknown) {
  const operation = objectValue(value);
  const walletId = typeof operation.walletId === 'string' ? operation.walletId.trim() : '';
  if (!walletId) return {};
  if (walletId === 'cash') return { paymentMethod: 'cash' };
  if (walletId === 'cashless') return { paymentMethod: 'cashless' };
  const paymentDestination = typeof operation.walletName === 'string' ? operation.walletName.trim() : '';
  return { paymentMethod: 'transfer', ...(paymentDestination ? { paymentDestination } : {}) };
}

export function clientDepositReceiptHistory(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.map(value => {
    const row = objectValue(value);
    const { kind, direction, amount, occurredAt, recordedAt, origin, balanceAfter, dueToFund, grossAmount, benefitGranted, benefitReversed } = row;
    return {
      kind, direction, amount, occurredAt, recordedAt, origin, balanceAfter, dueToFund, grossAmount, benefitGranted, benefitReversed,
      ...clientPaymentReceipt(row),
    };
  });
}
