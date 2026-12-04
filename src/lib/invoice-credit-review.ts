/** The invoice details visible when an operator reviews a credit allocation. */
export function invoiceCreditReviewKey(invoice: {
  id: string;
  number: string;
  totalCents: number;
  dueDate: Date | string;
  items?: ReadonlyArray<{ id: string; description: string; amountCents: number; productId?: string | null }>;
}) {
  return JSON.stringify({
    id: invoice.id,
    number: invoice.number,
    totalCents: invoice.totalCents,
    dueDate: new Date(invoice.dueDate).toISOString(),
    items: [...(invoice.items ?? [])].sort((a, b) => a.id.localeCompare(b.id)).map(item => ({
      id: item.id, description: item.description, amountCents: item.amountCents, productId: item.productId ?? null,
    })),
  });
}
