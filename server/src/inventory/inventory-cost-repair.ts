import { effectiveSupplierOfferPrice, supplierOfferUnitPrice } from './inventory-pricing';

type Row = Record<string, any>;
const number = (value: unknown) => value == null || value === '' ? NaN : Number(value);
const positive = (value: unknown) => Number.isFinite(number(value)) && number(value)>0;
const money = (value: number) => Math.round((value+Number.EPSILON)*10000)/10000;
const close = (a: number,b: number) => Math.abs(a-b)<=0.00011;

// Recovery of the old maxKnownUnitCostInTx bug, not general repricing.
// Current supplier evidence must reproduce the exact old residual amount.
// Actual lot allocations and the physical ledger are never rewritten here.
export function historicalFallbackCostRepair(item: Row, offers: Row[], lots: Row[], line: Row) {
  const quantity=number(line.quantity), amount=number(line.amount);
  if(line.costKnown!==true||line.direction!=='OUT'||!positive(quantity)||!Number.isFinite(amount)||amount<0)
    return {reason:'unknown-cost'} as const;
  const allocations=Array.isArray(line.allocations)?line.allocations:[];
  let allocatedQuantity=0,allocatedAmount=0;
  for(const allocation of allocations){
    const qty=number(allocation.quantity),cost=number(allocation.unitCost),total=number(allocation.amount);
    if(!positive(qty)||!Number.isFinite(cost)||cost<0||!Number.isFinite(total)||total<0||!close(total,money(qty*cost)))
      return {reason:'allocation-evidence'} as const;
    allocatedQuantity+=qty;allocatedAmount+=total;
  }
  const remaining=money(quantity-allocatedQuantity);
  if(remaining<0||amount+0.00011<allocatedAmount)return {reason:'allocation-evidence'} as const;
  const quotes=offers.filter(o=>o.isActive!==false).map(o=>{
    // Reproduce the historical quote selection exactly: actual price first,
    // before the agreement discount was made authoritative for future costs.
    const historical={...o,agreementPriced:false};
    return {offerId:String(o.offerId||''),packPrice:effectiveSupplierOfferPrice(historical),
      units:number(o.unitsPerOffer),unitPrice:supplierOfferUnitPrice(historical)};
  }).filter(o=>o.packPrice!=null&&o.packPrice>0);
  const oldRates=quotes.map(o=>o.packPrice!);
  const suspiciousAllocation=allocations.some(a=>quotes.some(q=>q.units>1&&close(number(a.unitCost),q.packPrice!)&&q.unitPrice!=null&&q.unitPrice<q.packPrice!));
  if(suspiciousAllocation)return {reason:'allocated-pack-price'} as const;
  if(remaining<=0)return {reason:'fully-allocated'} as const;
  const recordedRate=(amount-allocatedAmount)/remaining;
  const matches=quotes.filter(q=>close(amount,money(allocatedAmount+remaining*q.packPrice!)));
  if(!matches.length)return {reason:'no-matching-quote'} as const;
  if(matches.some(q=>!positive(q.units)||q.units<=1||q.unitPrice==null))
    return {reason:'ambiguous-pack-conversion'} as const;
  const known=Math.max(0,positive(item.lastPurchasePrice)?number(item.lastPurchasePrice):0,
    ...lots.filter(l=>l.costKnown!==false&&positive(l.unitCost)).map(l=>number(l.unitCost)));
  // A separately stored unit cost at the same rate can be a genuine purchase
  // or a contaminated lot; neither may be silently divided by current pack size.
  const legacyMax=Math.max(known,...oldRates);
  if(known>=legacyMax-0.00011||!close(amount,money(allocatedAmount+remaining*legacyMax)))
    return {reason:'ambiguous-historical-source'} as const;
  // Do not guess missing conversions on another positive quote.
  if(quotes.some(q=>q.unitPrice==null))return {reason:'ambiguous-pack-conversion'} as const;
  const correctedRate=Math.max(known,...quotes.map(q=>q.unitPrice!));
  const nextAmount=money(allocatedAmount+remaining*correctedRate);
  if(!(correctedRate>=0&&correctedRate<recordedRate&&nextAmount<amount-0.00011))
    return {reason:'already-normalized'} as const;
  const unitCost=money(nextAmount/quantity);
  if(!close(number(line.unitCost),money(amount/quantity)))return {reason:'inconsistent-saved-cost'} as const;
  return {reason:'candidate',quantity,allocatedQuantity,allocatedAmount,remaining,
    beforeAmount:amount,beforeUnitCost:number(line.unitCost),afterAmount:nextAmount,afterUnitCost:unitCost,
    historicalPackPrice:legacyMax,correctedFallbackRate:correctedRate,
    evidence:matches.map(q=>({offerId:q.offerId,packPrice:q.packPrice,unitsPerOffer:q.units,unitPrice:q.unitPrice}))
      .sort((a,b)=>a.offerId.localeCompare(b.offerId))} as const;
}
