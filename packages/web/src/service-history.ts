import { repairOrderPayTypeLabels, repairOrderStatusLabels, type RepairOrderView } from '@freedms/shared';
import { escapeHtml as e, currency } from './format';
import { signatureStatusLabel } from './signatures';

export const repairOrderLink = (r: {id: string}) => `#/service/repair-orders/${encodeURIComponent(r.id)}`;
export function serviceHistoryHtml(rows: Pick<RepairOrderView, 'id' | 'createdAt' | 'customerName' | 'concern' | 'status' | 'payType' | 'totals' | 'signatureStatus'>[]): string {
  return rows.length ? `<div class="table-wrap"><table><thead><tr><th>Date</th><th>Customer / concern</th><th>Status</th><th>Pay type</th><th>Total</th></tr></thead><tbody>${rows.map(r => `<tr><td><a href="${repairOrderLink(r)}">${e(r.createdAt.slice(0,10))}</a></td><td>${e(r.customerName)}<p>${e(r.concern)}</p></td><td>${e(repairOrderStatusLabels[r.status])}${r.signatureStatus ? ` · Authorization: ${signatureStatusLabel(r.signatureStatus)}` : ''}</td><td>${e(repairOrderPayTypeLabels[r.payType])}</td><td>${currency(r.totals.totalCents)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">No service history yet.</p>';
}
