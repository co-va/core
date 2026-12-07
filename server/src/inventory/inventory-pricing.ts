// Prices for supplier offers are for one purchasable pack; stock quantities are in item.unit.
// This module deliberately has no Nest/Prisma dependency so price rules can be tested in isolation.
type PriceValue = number | string | null | undefined;
type OfferPrice = {
  offerId?: string;
  supplier?: string;
  listPrice?: PriceValue;
  discountPercent?: PriceValue;
  actualPrice?: PriceValue;
  agreementPriced?: boolean;
  unitsPerOffer?: PriceValue;
  isActive?: boolean;
};

function validNumber(value: PriceValue): number | null {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(String(value).replace(',', '.'));
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
}

function positiveNumber(value: PriceValue): number | null {
  const numeric = validNumber(value);
  return numeric != null && numeric > 0 ? numeric : null;
}

function money(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

// A linked, agreement-priced offer follows the supplier's current price and discount.
// Legacy manual offers continue using their explicit price until the agreement is configured.
// Invoice/receipt prices remain independent snapshots of the actual purchase.
export function effectiveSupplierOfferPrice(offer: OfferPrice): number | null {
  const list = validNumber(offer.listPrice);
  if (offer.agreementPriced && list !== null) {
    const discount = validNumber(offer.discountPercent) ?? 0;
    return money(list * (1 - Math.min(discount, 100) / 100));
  }
  const actual = validNumber(offer.actualPrice);
  if (actual !== null) return money(actual);
  if (list === null) return null;
  const discount = validNumber(offer.discountPercent) ?? 0;
  return money(list * (1 - Math.min(discount, 100) / 100));
}

export function supplierOfferUnitPrice(offer: OfferPrice): number | null {
  const total = effectiveSupplierOfferPrice(offer);
  const units = positiveNumber(offer.unitsPerOffer);
  // A catalog link is valid without known pack conversion. Never invent 1.
  return total == null || units == null ? null : money(total / units);
}
