import { validateBulkReceiptCSV } from '../shared/bulk-receipt.mjs';
import { digest } from './auth.mjs';
import { dayIST } from './operations.mjs';

const sortRows = rows => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const rowDates = rows => JSON.stringify(sortRows(rows.map(r => [r.outletId, r.itemId, r.date])));

export const bulkReceiptSubmissionDay = record => dayIST(record.recheckSubmittedAt || record.createdAt);

export async function bulkReceiptIdentity(rows) {
  const entries = sortRows(rows.map(r => [r.outletId, r.itemId, r.quantity, r.unitCostMinor]));
  const dates = rowDates(rows);
  const [fingerprint, legacyFingerprint] = await Promise.all([
    digest(JSON.stringify([entries, dates])),
    digest(JSON.stringify(entries))
  ]);
  return { fingerprint, legacyFingerprint, dates };
}

export async function hasReceivedBulkSheet(db, { fingerprint, legacyFingerprint, dates }) {
  const { results: receipts } = await db.prepare(`SELECT entity_id, json_extract(details_json, '$.operationId') AS operationId
    FROM audit_events WHERE action='bulk_receipt' AND entity_id IN (?, ?)`).bind(fingerprint, legacyFingerprint).all();
  if (receipts.some(receipt => receipt.entity_id === fingerprint)) return true;

  for (const receipt of receipts) {
    // Older audit entries preserve the original quantities and prices in the hash and the dates in stock history.
    const { results: movements } = await db.prepare(`SELECT outlet_id AS outletId, item_id AS itemId, reason
      FROM outlet_stock_history WHERE operation_id=? AND kind='receipt'`).bind(receipt.operationId).all();
    const legacyRows = movements.map(row => ({ ...row, date: row.reason.match(/\((\d{4}-\d{2}-\d{2})\)$/)?.[1] }));
    if (!legacyRows.length || legacyRows.some(row => !row.date) || rowDates(legacyRows) === dates) return true;
  }
  return false;
}

export async function findPendingBulkSheet(db, state, actor, { fingerprint, legacyFingerprint, dates }) {
  const { results } = await db.prepare(`SELECT payload_json FROM operation_records
    WHERE kind='notification' AND json_extract(payload_json, '$.eventType')='bulk_receipt_request'
      AND json_extract(payload_json, '$.status')='Pending'
      AND json_extract(payload_json, '$.fingerprint') IN (?, ?)`).bind(fingerprint, legacyFingerprint).all();

  for (const { payload_json } of results) {
    const record = JSON.parse(payload_json);
    if (record.fingerprint === fingerprint) return record;
    const { rows } = validateBulkReceiptCSV(record.csv, state, actor, bulkReceiptSubmissionDay(record));
    if (rows.length !== record.rowCount || rowDates(rows) === dates) return record;
  }
  return null;
}

export const alreadyReceivedBulkSheet = {
  error: 'This stock sheet has already been received.',
  errors: [{ row: 1, column: 'File', message: 'These receipt dates, items, outlets, quantities and prices were already received. Check Stock History for the original receipt.' }],
  unrecognizedItems: []
};
