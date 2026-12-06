import { canonicalInventoryUnit } from './inventory-usage';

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
type ItemPrice = {
  referencePrice?: PriceValue;
  packageQuantity?: PriceValue;
  unit?: string | null;
  receiptUnit?: string | null;
  nominalUnit?: string | null;
  nominalQuantity?: PriceValue;
  grossWeight?: PriceValue;
  tareWeight?: PriceValue;
  primaryOfferId?: string | null;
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

// Base price is always comparable: price per nominal item package, not arbitrary supplier pack.
// When the nominated primary offer has no price, the manually entered reference price remains the fallback.
export function resolveInventoryBasePricing(item: ItemPrice, offers: OfferPrice[] = []) {
  // A single card already records its receipt contents. Use that documented
  // stock quantity when a linked quote has no separate pack conversion.
  // Never infer density or assume an unspecified commercial pack contains one.
  const stockUnit = canonicalInventoryUnit(item.unit);
  const gross = positiveNumber(item.grossWeight);
  const tare = validNumber(item.tareWeight);
  const net = stockUnit === 'г' && gross != null && tare != null && gross > tare
    ? gross - tare : null;
  const nominalUnits = positiveNumber(item.packageQuantity) ?? net
    ?? (stockUnit && canonicalInventoryUnit(item.nominalUnit) === stockUnit
      ? positiveNumber(item.nominalQuantity) : null)
    ?? (stockUnit === 'шт.' && canonicalInventoryUnit(item.receiptUnit) === 'шт.' ? 1 : null);
  const primary = offers.find((offer) => offer.isActive !== false && offer.offerId === item.primaryOfferId);
  const primaryPackPrice = primary ? effectiveSupplierOfferPrice(primary) : null;
  const primaryUnits = primary ? positiveNumber(primary.unitsPerOffer) ?? nominalUnits : null;
  if (primary && primaryPackPrice !== null) {
    // The catalog article already identifies the product being purchased.
    // Show its actual supplier quote independently of stock-unit conversions.
    // A consumption-unit cost is calculated separately, only when verified.
    return {
      basePrice: primaryPackPrice,
      baseUnitPrice: primaryUnits === null ? null : money(primaryPackPrice / primaryUnits),
      basePriceSource: 'primary-offer',
      primarySupplier: primary.supplier || '',
    };
  }
  const reference = validNumber(item.referencePrice);
  return {
    basePrice: reference == null ? null : money(reference),
    baseUnitPrice: reference == null || nominalUnits == null ? null : money(reference / nominalUnits),
    basePriceSource: reference == null ? 'unset' : 'reference',
    primarySupplier: primary?.supplier || '',
  };
}
