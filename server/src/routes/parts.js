const router = require('express').Router();
const db = require('../config/database');
const { auth, scopedRead, scopedWrite } = require('../middleware/auth');
const readParts = scopedRead('parts');
const writeParts = scopedWrite('parts');
const ExcelJS = require('exceljs');

const notify = async (userId, title, message, type, relatedId = null) => {
  await db.query('INSERT INTO notifications (user_id, title, message, type, related_id) VALUES (?, ?, ?, ?, ?)', [userId, title, message, type, relatedId]);
};

router.post('/', auth, async (req, res) => {
  try {
    if (req.user.role === 'viewer') return res.status(403).json({ message: 'This account is read-only' });
    const { part_name, part_description, chassis, delivered_to, platform_name, auction_id, quantity } = req.body;
    if (!part_name) return res.status(400).json({ message: 'part_name required' });

    // Submitted by the client before the admin has actually bid/purchased it, so cost
    // fields are unknown yet — admin fills those in once the part is actually bought.
    const [result] = await db.query(
      `INSERT INTO parts_purchases (user_id, part_name, part_description, chassis, delivered_to, platform_name, auction_id, quantity, bid_price)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, part_name, part_description || null, chassis || null, delivered_to || null,
       platform_name || null, auction_id || null, quantity || 1, 0]
    );

    await notify(req.user.id, 'Parts Request Submitted', `Your request for "${part_name}" has been submitted.`, 'parts', result.insertId);

    const [part] = await db.query('SELECT * FROM parts_purchases WHERE parts_purchase_id = ?', [result.insertId]);
    res.status(201).json(part[0]);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// A 'viewer' account (e.g. Shinchuo) sees every client's purchases here instead of
// just their own — read-only, enforced by blocking POST / and never granting adminAuth.
router.get('/my', auth, async (req, res) => {
  try {
    const isViewer = req.user.role === 'viewer';
    const { status, type, billed_to_client, page = 1, limit = 15 } = req.query;
    let where = isViewer ? '1=1' : 'p.user_id = ?';
    const params = isViewer ? [] : [req.user.id];
    if (status) { where += ' AND p.status = ?'; params.push(status); }
    if (type) { where += ' AND p.type = ?'; params.push(type); }
    if (billed_to_client !== undefined) { where += ' AND p.billed_to_client = ?'; params.push(billed_to_client === 'true'); }
    const offset = (page - 1) * limit;
    const [[{ total }]] = await db.query(`SELECT COUNT(*) as total FROM parts_purchases p WHERE ${where}`, params);
    const [rows] = await db.query(
      `SELECT p.*${isViewer ? ', u.name AS user_name' : ''}
       FROM parts_purchases p JOIN users u ON u.user_id = p.user_id
       WHERE ${where} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );
    res.json({ parts: rows, total, page: parseInt(page), pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.get('/my/export', auth, async (req, res) => {
  try {
    const isViewer = req.user.role === 'viewer';
    const [rows] = await db.query(
      `SELECT p.*${isViewer ? ', u.name AS user_name' : ''}
       FROM parts_purchases p JOIN users u ON u.user_id = p.user_id
       WHERE ${isViewer ? '1=1' : 'p.user_id = ?'} ORDER BY p.created_at DESC`,
      isViewer ? [] : [req.user.id]
    );
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('My Parts Orders');
    sheet.columns = [
      ...(isViewer ? [{ header: 'Buyer', key: 'user_name', width: 20 }] : []),
      { header: 'ID',              key: 'parts_purchase_id', width: 8 },
      { header: 'Part Name',       key: 'part_name',         width: 25 },
      { header: 'Description',     key: 'part_description',  width: 35 },
      { header: 'Chassis',         key: 'chassis',           width: 18 },
      { header: 'Delivered To',    key: 'delivered_to',      width: 18 },
      { header: 'Platform',        key: 'platform_name',     width: 15 },
      { header: 'Auction ID',      key: 'auction_id',        width: 18 },
      { header: 'Qty',             key: 'quantity',           width: 8 },
      { header: 'Bid Price (¥)',   key: 'bid_price',          width: 15 },
      { header: 'Delivery (¥)',    key: 'delivery_charges',   width: 15 },
      { header: 'Commission (¥)',  key: 'commission',         width: 15 },
      { header: 'Status',          key: 'status',             width: 14 },
      { header: 'Tracking #',      key: 'tracking_no',        width: 20 },
      { header: 'Date',            key: 'created_at',         width: 20 },
    ];
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A1A2E' } };
    rows.forEach(r => sheet.addRow({ ...r, created_at: r.created_at ? new Date(r.created_at).toLocaleDateString() : '' }));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="nipponbid-parts-${Date.now()}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post('/admin-create', writeParts, async (req, res) => {
  try {
    const { user_id, part_name, part_description, chassis, delivered_to, platform_name, auction_id, quantity,
            bid_price, delivery_charges, bank_charges, shinchuo_commission, commission,
            delivery_company, tracking_no, delivery_status, status, admin_note } = req.body;
    if (!user_id || !part_name) return res.status(400).json({ message: 'user_id and part_name required' });
    const [result] = await db.query(
      `INSERT INTO parts_purchases
        (user_id, part_name, part_description, chassis, delivered_to, platform_name, auction_id, quantity,
         bid_price, delivery_charges, bank_charges, shinchuo_commission, commission,
         delivery_company, tracking_no, delivery_status, status, admin_note)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [user_id, part_name, part_description||null, chassis||null, delivered_to||null, platform_name||null, auction_id||null,
       quantity||1, bid_price||0, delivery_charges||0, bank_charges||0,
       shinchuo_commission||0, commission||0, delivery_company||null,
       tracking_no||null, delivery_status||'pending', status||'pending', admin_note||null]
    );
    const [part] = await db.query(
      `SELECT p.*, u.name AS user_name, u.email AS user_email, u.country AS user_country
       FROM parts_purchases p JOIN users u ON u.user_id = p.user_id
       WHERE p.parts_purchase_id = ?`, [result.insertId]
    );
    res.status(201).json(part[0]);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

router.get('/', readParts, async (req, res) => {
  try {
    const { status, type, user_id, billed_to_client, billed_to_shinchuo, page = 1, limit = 15 } = req.query;
    let where = '1=1';
    const params = [];
    if (status) { where += ' AND p.status = ?'; params.push(status); }
    if (type) { where += ' AND p.type = ?'; params.push(type); }
    if (user_id) { where += ' AND p.user_id = ?'; params.push(user_id); }
    if (billed_to_client !== undefined) { where += ' AND p.billed_to_client = ?'; params.push(billed_to_client === 'true'); }
    if (billed_to_shinchuo !== undefined) { where += ' AND p.billed_to_shinchuo = ?'; params.push(billed_to_shinchuo === 'true'); }
    const offset = (page - 1) * limit;
    const [[{ total }]] = await db.query(`SELECT COUNT(*) as total FROM parts_purchases p WHERE ${where}`, params);
    const [rows] = await db.query(
      `SELECT p.*, u.name AS user_name, u.email AS user_email, u.country AS user_country, u.contact_number AS user_phone
       FROM parts_purchases p JOIN users u ON u.user_id = p.user_id
       WHERE ${where} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );
    res.json({ parts: rows, total, page: parseInt(page), pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put('/:id', writeParts, async (req, res) => {
  try {
    const { status, delivery_status, tracking_no, delivery_company, admin_note,
            delivery_charges, bank_charges, shinchuo_commission, commission,
            part_name, part_description, chassis, delivered_to, platform_name, auction_id, quantity, bid_price,
            billed_to_client, billed_to_shinchuo, created_at } = req.body;
    const [existing] = await db.query('SELECT * FROM parts_purchases WHERE parts_purchase_id = ?', [req.params.id]);
    if (!existing.length) return res.status(404).json({ message: 'Parts order not found' });

    await db.query(
      `UPDATE parts_purchases SET
        status=?, delivery_status=?, tracking_no=?, delivery_company=?, admin_note=?,
        delivery_charges=?, bank_charges=?, shinchuo_commission=?, commission=?,
        part_name=?, part_description=?, chassis=?, delivered_to=?, platform_name=?, auction_id=?, quantity=?, bid_price=?,
        billed_to_client=?, billed_to_shinchuo=?, created_at=?
       WHERE parts_purchase_id=?`,
      [status || existing[0].status,
       delivery_status || existing[0].delivery_status,
       tracking_no || existing[0].tracking_no,
       delivery_company || existing[0].delivery_company,
       admin_note || existing[0].admin_note,
       delivery_charges ?? existing[0].delivery_charges,
       bank_charges ?? existing[0].bank_charges,
       shinchuo_commission ?? existing[0].shinchuo_commission,
       commission ?? existing[0].commission,
       part_name || existing[0].part_name,
       part_description ?? existing[0].part_description,
       chassis ?? existing[0].chassis,
       delivered_to ?? existing[0].delivered_to,
       platform_name ?? existing[0].platform_name,
       auction_id ?? existing[0].auction_id,
       quantity ?? existing[0].quantity,
       bid_price ?? existing[0].bid_price,
       billed_to_client ?? existing[0].billed_to_client,
       billed_to_shinchuo ?? existing[0].billed_to_shinchuo,
       created_at || existing[0].created_at,
       req.params.id]
    );

    const statusMessages = {
      processing: 'is being processed', ordered: 'has been ordered',
      shipped: 'has been shipped', delivered: 'has been delivered', cancelled: 'has been cancelled',
    };
    if (status && statusMessages[status]) {
      await notify(existing[0].user_id, `Parts Order ${status.charAt(0).toUpperCase() + status.slice(1)}`,
        `Your order for "${existing[0].part_name}" ${statusMessages[status]}.${tracking_no ? ` Tracking: ${tracking_no}` : ''}`,
        'parts', req.params.id);
    }

    const [updated] = await db.query('SELECT * FROM parts_purchases WHERE parts_purchase_id = ?', [req.params.id]);
    res.json(updated[0]);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.get('/export', readParts, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT p.*, u.name AS user_name, u.email AS user_email, u.country
       FROM parts_purchases p JOIN users u ON u.user_id = p.user_id ORDER BY p.created_at DESC`
    );

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('All Parts Orders');
    sheet.columns = [
      { header: 'ID',             key: 'parts_purchase_id', width: 8 },
      { header: 'Customer',       key: 'user_name',          width: 20 },
      { header: 'Email',          key: 'user_email',         width: 25 },
      { header: 'Country',        key: 'country',            width: 15 },
      { header: 'Part Name',      key: 'part_name',          width: 25 },
      { header: 'Chassis',        key: 'chassis',            width: 18 },
      { header: 'Delivered To',   key: 'delivered_to',       width: 18 },
      { header: 'Platform',       key: 'platform_name',      width: 15 },
      { header: 'Auction ID',     key: 'auction_id',         width: 18 },
      { header: 'Qty',            key: 'quantity',            width: 8 },
      { header: 'Bid Price (¥)',  key: 'bid_price',           width: 15 },
      { header: 'Delivery (¥)',   key: 'delivery_charges',    width: 15 },
      { header: 'Commission (¥)', key: 'commission',          width: 15 },
      { header: 'Status',         key: 'status',              width: 14 },
      { header: 'Tracking #',     key: 'tracking_no',         width: 20 },
      { header: 'Date',           key: 'created_at',          width: 20 },
    ];
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A1A2E' } };
    rows.forEach(row => sheet.addRow({ ...row, created_at: row.created_at ? new Date(row.created_at).toLocaleDateString() : '' }));

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="nipponbid-all-parts-${Date.now()}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

const n = (v) => Number(v) || 0;
// TOTAL always includes both commissions — it's the real cost of the item. The
// `includeShinchuo` flag elsewhere only controls whether that's shown as one combined
// COMMISION column (clients) or split into COMMISION + SHINCHUO COMMISION (Shinchuo's bill).
const lineTotal = (r) => n(r.bid_price) + n(r.delivery_charges) + n(r.bank_charges) + n(r.shinchuo_commission) + n(r.commission);
const rowTotal = (r) => lineTotal(r);
const totalCommission = (r) => n(r.shinchuo_commission) + n(r.commission);
const headerStyle = (row) => {
  row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A1A2E' } };
};

// Matches the hand-maintained "Parts bill.xlsx" template's exact colors/layout.
const BILL_COLORS = {
  gray: 'FF808080',
  sage: 'FF748075',
  lavender: 'FF889ACB',
  purple: 'FF8D87A8',
  tealLight: 'FF75A6AF',
  teal: 'FF63B09E',
  yellow: 'FFFFFF00',
};
const styleHeaderCell = (cell, hex) => {
  cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: hex } };
};
const BANK_DETAILS = [
  ['BANK', 'YUCHO'],
  ['BRANCH NAME :', '098'],
  ['BRANCH NO :', '098'],
  ['ACOUNT NO :', '05447551'],
  ['ACCOUNT TYPE :', 'FOTSU'],
  ['ACOUNT NAME :', 'SYED SAAD UR REHMAN'],
  ['IN CHARGE :', 'ACCOUNTS DEPT.'],
];

// Adds the two-sheet "current bill" + "Details" layout shared by the per-client
// invoice, the Shinchuo reimbursement bill, and the per-client statement. `rows` must
// carry `user_name` and must already be ordered/grouped by buyer. `includeShinchuo`
// adds the SHINCHUO COMMISION column (and folds it into TOTAL) — Shinchuo's bill only,
// never a client's. `sheetNames` lets callers avoid a name clash with their own sheets.
function addBillSheets(workbook, rows, includeShinchuo, sheetNames = { summary: 'current bill', details: 'Details' }) {
  // --- current bill: one row per purchase, grouped by buyer with a merged G.TOTAL.
  // BUYER only makes sense on the multi-client Shinchuo bill — a client's own
  // bill/statement is always just them, so the column is dropped there.
  const summary = workbook.addWorksheet(sheetNames.summary);
  const summaryHeaders = includeShinchuo
    ? ['NO', 'BUYER', 'PUT IN', 'ITEM', 'AUCIONS ID', 'TOTAL', 'G.TOTAL']
    : ['NO', 'PUT IN', 'ITEM', 'AUCIONS ID', 'TOTAL', 'G.TOTAL'];
  summary.columns = summaryHeaders.map(() => ({ width: 22 }));
  const summaryHeader = summary.getRow(1);
  summaryHeader.values = summaryHeaders;
  const totalColIdx = summaryHeaders.indexOf('TOTAL') + 1;
  const gTotalColIdx = summaryHeaders.indexOf('G.TOTAL') + 1;
  for (let c = 1; c < totalColIdx; c++) styleHeaderCell(summaryHeader.getCell(c), BILL_COLORS.gray);
  styleHeaderCell(summaryHeader.getCell(totalColIdx), BILL_COLORS.teal);
  styleHeaderCell(summaryHeader.getCell(gTotalColIdx), BILL_COLORS.teal);
  const gColLetter = String.fromCharCode(64 + gTotalColIdx);

  let r = 2;
  let grandTotal = 0;
  let i = 0;
  while (i < rows.length) {
    const buyer = rows[i].user_name;
    const startRow = r;
    let groupTotal = 0;
    while (i < rows.length && rows[i].user_name === buyer) {
      const row = summary.getRow(r);
      const total = rowTotal(rows[i]);
      groupTotal += total;
      grandTotal += total;
      row.font = { bold: true };
      row.values = includeShinchuo
        ? [r - 1, buyer, rows[i].chassis || '', rows[i].part_name, rows[i].auction_id || '', total]
        : [r - 1, rows[i].chassis || '', rows[i].part_name, rows[i].auction_id || '', total];
      row.getCell(totalColIdx).numFmt = '¥#,##0';
      i++; r++;
    }
    const endRow = r - 1;
    if (endRow > startRow) summary.mergeCells(`${gColLetter}${startRow}:${gColLetter}${endRow}`);
    const gcell = summary.getCell(`${gColLetter}${startRow}`);
    gcell.value = groupTotal;
    gcell.numFmt = '¥#,##0';
    gcell.font = { bold: true };
  }

  const totalRow = r + 1;
  summary.mergeCells(`${gColLetter}${totalRow}:${gColLetter}${totalRow + 1}`);
  const totalCell = summary.getCell(`${gColLetter}${totalRow}`);
  totalCell.value = grandTotal;
  totalCell.numFmt = '¥#,##0';
  totalCell.font = { bold: true };
  totalCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BILL_COLORS.yellow } };

  // Bank details are only relevant to Shinchuo's reimbursement bill — a client's own
  // bill/statement isn't asking them to pay into this account.
  const bankStart = totalRow + 4;
  if (includeShinchuo) BANK_DETAILS.forEach((pair, idx) => {
    const row = summary.getRow(bankStart + idx);
    row.getCell(3).value = pair[0];
    row.getCell(3).font = { bold: true };
    row.getCell(4).value = pair[1];
    row.getCell(4).font = { bold: true };
  });

  // --- Details: full line-item breakdown ---
  const details = workbook.addWorksheet(sheetNames.details);
  const headers = ['NO', 'DATE'];
  if (includeShinchuo) headers.push('BUYER');
  headers.push(
    'PARTICULAR', 'UNITS', 'SENT TO', 'ITEM', 'PUT IN', 'AUCIONS ID',
    'CARRIER', 'TRACKING', 'STATUS', 'PURCHASED PRICE', 'DELIVERY CHARGES', 'BANK CHARGES',
  );
  if (includeShinchuo) headers.push('SHINCHUO COMMISION');
  headers.push('COMMISION', 'TOTAL');

  const colorFor = (header) => ({
    'STATUS': BILL_COLORS.sage,
    'PURCHASED PRICE': BILL_COLORS.sage,
    'DELIVERY CHARGES': BILL_COLORS.lavender,
    'BANK CHARGES': BILL_COLORS.purple,
    'SHINCHUO COMMISION': BILL_COLORS.purple,
    'COMMISION': BILL_COLORS.tealLight,
    'TOTAL': BILL_COLORS.teal,
  }[header] || BILL_COLORS.gray);

  details.columns = headers.map(() => ({ width: 18 }));
  const detailsHeaderRow = details.getRow(1);
  detailsHeaderRow.values = headers;
  headers.forEach((h, idx) => styleHeaderCell(detailsHeaderRow.getCell(idx + 1), colorFor(h)));

  const moneyStartCol = headers.indexOf('PURCHASED PRICE') + 1;

  rows.forEach((row, idx) => {
    const rr = details.getRow(2 + idx);
    const values = [idx + 1, row.created_at ? new Date(row.created_at) : null];
    if (includeShinchuo) values.push(row.user_name);
    values.push(
      row.platform_name || '', row.quantity || '', row.delivered_to || '', row.part_name, row.chassis || '', row.auction_id || '',
      row.delivery_company || '', row.tracking_no || '', row.delivery_status || '',
      n(row.bid_price), n(row.delivery_charges), n(row.bank_charges),
    );
    if (includeShinchuo) {
      values.push(n(row.shinchuo_commission), n(row.commission));
    } else {
      values.push(totalCommission(row));
    }
    values.push(rowTotal(row));
    rr.values = values;
    rr.font = { bold: true };
    rr.getCell(2).numFmt = 'dd-mmm-yyyy';
    for (let c = moneyStartCol; c <= headers.length; c++) rr.getCell(c).numFmt = '¥#,##0';
  });

  return grandTotal;
}

// Generates the "Current Bill" / proforma invoice for one client — everything of theirs
// not yet billed — then marks those rows billed so they drop into history next time.
router.post('/bill-client/:userId', writeParts, async (req, res) => {
  try {
    const { userId } = req.params;
    const [[user]] = await db.query('SELECT name, email, country FROM users WHERE user_id = ?', [userId]);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const [rows] = await db.query(
      'SELECT * FROM parts_purchases WHERE user_id = ? AND billed_to_client = false ORDER BY created_at ASC',
      [userId]
    );
    if (!rows.length) return res.status(400).json({ message: 'Nothing unbilled for this client' });

    const taggedRows = rows.map(r => ({ ...r, user_name: user.name }));
    const workbook = new ExcelJS.Workbook();
    addBillSheets(workbook, taggedRows, false);
    const invoiceNo = `${(user.name || 'CLIENT').split(' ')[0].toUpperCase().slice(0, 8)}-${Date.now().toString().slice(-5)}`;

    await db.query('UPDATE parts_purchases SET billed_to_client = true WHERE user_id = ? AND billed_to_client = false', [userId]);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${invoiceNo}-current-bill.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Generates the cross-client "Current Bill" sent to Shinchuo for reimbursement —
// everything not yet billed to Shinchuo across every client — then marks it billed.
router.post('/bill-shinchuo', writeParts, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT p.*, u.name AS user_name
       FROM parts_purchases p JOIN users u ON u.user_id = p.user_id
       WHERE p.billed_to_shinchuo = false ORDER BY u.name ASC, p.created_at ASC`
    );
    if (!rows.length) return res.status(400).json({ message: 'Nothing unbilled to Shinchuo' });

    const workbook = new ExcelJS.Workbook();
    addBillSheets(workbook, rows, true);

    await db.query('UPDATE parts_purchases SET billed_to_shinchuo = true WHERE billed_to_shinchuo = false');

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="shinchuo-bill-${Date.now()}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Read-only per-client statement: "Current Bill" (everything still unbilled) plus
// "Data" (the full purchase + payment history, interleaved chronologically with a
// running balance) — mirrors the old per-client Excel workbook, generated on demand
// instead of hand-maintained. Unlike /bill-client/:userId, this never marks anything
// billed, so it can be re-run any time just to check where a client stands.
router.get('/statement/:userId', readParts, async (req, res) => {
  try {
    const { userId } = req.params;
    const [[user]] = await db.query('SELECT name FROM users WHERE user_id = ?', [userId]);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const [purchaseRows] = await db.query(
      'SELECT * FROM parts_purchases WHERE user_id = ? ORDER BY created_at ASC, parts_purchase_id ASC',
      [userId]
    );
    const [remittanceRows] = await db.query(
      'SELECT * FROM remittances WHERE user_id = ? ORDER BY tt_date ASC, remittance_id ASC',
      [userId]
    );

    const workbook = new ExcelJS.Workbook();

    // --- Current Bill + Details sheets: unbilled purchases, same layout as the client/Shinchuo bills ---
    const unbilled = purchaseRows.filter(r => !r.billed_to_client).map(r => ({ ...r, user_name: user.name }));
    if (unbilled.length) addBillSheets(workbook, unbilled, false);

    // --- Data sheet: chronological purchases + payments with a running balance ---
    const events = [
      ...purchaseRows.map(r => ({ type: 'purchase', date: r.created_at, row: r })),
      ...remittanceRows.map(r => ({ type: 'payment', date: r.tt_date, row: r })),
    ].sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));

    const data = workbook.addWorksheet('Data');
    data.columns = [
      { width: 5 }, { width: 14 }, { width: 22 }, { width: 18 }, { width: 18 }, { width: 25 },
      { width: 16 }, { width: 16 }, { width: 16 }, { width: 14 }, { width: 14 }, { width: 14 },
      { width: 14 }, { width: 14 }, { width: 14 }, { width: 14 },
    ];
    data.getRow(1).values = [
      'NO', 'DATE', 'PARTICULAR', 'CHASSIS', 'DELIVERED TO', 'ITEM', 'AUCTION ID',
      'DELIVERY COMPANY', 'TRACKING NUMBER', 'DELIVERY STATUS',
      'BID PRICE', 'DELIVERY CHARGES', 'BANK CHARGES', 'COMMISSION', 'TOTAL', 'BALANCE',
    ];
    headerStyle(data.getRow(1));

    let balance = 0;
    events.forEach((e, i) => {
      const rowNum = 2 + i;
      const row = data.getRow(rowNum);
      if (e.type === 'purchase') {
        const r = e.row;
        const total = lineTotal(r);
        balance -= total;
        row.values = [
          i + 1, r.created_at ? new Date(r.created_at) : null, '', r.chassis || '', r.delivered_to || '', r.part_name,
          r.auction_id || '', r.delivery_company || '', r.tracking_no || '', r.delivery_status || '',
          n(r.bid_price), n(r.delivery_charges), n(r.bank_charges), totalCommission(r), total, balance,
        ];
      } else {
        const r = e.row;
        const total = -n(r.deposit_amount);
        balance -= total;
        row.values = [
          i + 1, r.tt_date ? new Date(r.tt_date) : null, r.remarks || 'Payment received', '', '', '',
          '', '', '', '', '', '', '', '', total, balance,
        ];
      }
      row.getCell(2).numFmt = 'dd-mmm-yyyy';
      [11, 12, 13, 14, 15, 16].forEach(c => { row.getCell(c).numFmt = '¥#,##0'; });
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${user.name.replace(/\s+/g, '-')}-statement-${Date.now()}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
