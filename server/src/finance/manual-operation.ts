export function prepaymentArticleRoute(timing:unknown,positionType:unknown){
 return timing==='prepayment'&&positionType==='procedure'?'SERVICE_PREPAYMENT':'';
}
