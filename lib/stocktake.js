const { isValidDateString } = require('./validators');
const { isWarehouseActive, isWarehouseInScope } = require('./warehouseAccess');
const { writeAuditLog } = require('./auditLog');

/**
 * 将基本单位数量格式化为易读文本（含箱+瓶换算）。
 */
function formatQtyText(qty, unit, packUnit, packSize) {
  const q = Number(qty || 0);
  const u = unit || '件';
  const ps = Number(packSize || 1);
  if (packUnit && ps > 1 && q > 0) {
    const packs = Math.floor(q / ps);
    const rem = q % ps;
    if (packs > 0) {
      return `${q} ${u} (${packs}${packUnit}${rem > 0 ? '余' + rem + u : ''})`;
    }
  }
  return `${q} ${u}`;
}

/**
 * 将有符号差异数量格式化为文本（+盘盈 / -盘亏 / 一致）。
 */
function formatSignedQtyText(diff, unit, packUnit, packSize) {
  const d = Number(diff || 0);
  if (d === 0) return '一致';
  const u = unit || '件';
  const sign = d > 0 ? '+' : '-';
  const abs = Math.abs(d);
  const ps = Number(packSize || 1);
  if (packUnit && ps > 1 && abs >= ps) {
    const packs = Math.floor(abs / ps);
    const rem = abs % ps;
    return `${sign}${abs} ${u} (${sign}${packs}${packUnit}${rem > 0 ? '余' + rem + u : ''})`;
  }
  return `${sign}${abs} ${u}`;
}

/**
 * 盘点单状态与双方认可摘要。
 */
function statusMeta(stocktake) {
  if (!stocktake) {
    return { label: '未知', badgeClass: 'status-neutral', ackSummary: '' };
  }
  if (stocktake.status === 'confirmed') {
    let ackSummary = '管理员已确认';
    if (stocktake.matched_system === 1 && !stocktake.confirmed_by) {
      ackSummary = '账实一致 · 系统自动认可';
    } else if (stocktake.confirmed_by && stocktake.confirmed_by !== stocktake.created_by) {
      ackSummary = '双方已确认';
    }
    return { label: '已确认', badgeClass: 'status-success', ackSummary };
  }
  if (stocktake.status === 'pending_admin') {
    return { label: '待管理员确认', badgeClass: 'status-warning', ackSummary: '存在差异，等待管理员确认' };
  }
  if (stocktake.status === 'pending_operator') {
    return { label: '待操作员确认', badgeClass: 'status-warning', ackSummary: '存在差异，等待操作员确认' };
  }
  if (stocktake.status === 'rejected') {
    return { label: '已驳回', badgeClass: 'status-danger', ackSummary: '未认可，已驳回' };
  }
  return { label: stocktake.status || '未知', badgeClass: 'status-neutral', ackSummary: '' };
}

/**
 * 查询当前登录用户待处理的盘点单数量。
 */
function pendingStocktakeCountForUser(db, user) {
  if (!user) return 0;
  if (user.role === 'admin') {
    return db.prepare("SELECT COUNT(*) AS c FROM inventory_stocktakes WHERE status = 'pending_admin'").get().c;
  }
  return db.prepare(`
    SELECT COUNT(*) AS c
    FROM inventory_stocktakes s
    JOIN warehouses w ON w.id = s.warehouse_id
    WHERE s.status = 'pending_operator' AND w.operator_id = ?
  `).get(user.id).c;
}

/**
 * 查询指定仓库列表各自最近一次“已确认”的盘点快照。
 */
function latestConfirmedByWarehouse(db, warehouseIds) {
  const ids = [...new Set((warehouseIds || []).map(Number).filter(id => Number.isInteger(id) && id > 0))];
  const map = {};
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT id, warehouse_id, count_date, status, matched_system, total_items, diff_items,
           created_by, created_by_name, confirmed_by, confirmed_by_name, confirmed_at
    FROM inventory_stocktakes
    WHERE status = 'confirmed' AND warehouse_id IN (${placeholders})
    ORDER BY count_date DESC, id DESC
  `).all(...ids);
  for (const row of rows) {
    if (!map[row.warehouse_id]) {
      map[row.warehouse_id] = row;
    }
  }
  return map;
}

/**
 * 读取盘点表单所需数据（显式列举非成本字段，严禁查询 cost_price / sale_price）。
 */
function loadWarehouseCountData(db, warehouseId) {
  const currentItems = db.prepare(`
    SELECT p.id AS product_id, p.sku, p.name, p.spec, p.unit, p.pack_unit, p.pack_size,
           inv.quantity AS book_quantity
    FROM inventory inv
    JOIN products p ON p.id = inv.product_id
    WHERE inv.warehouse_id = ? AND inv.quantity > 0
    ORDER BY p.name, p.id
  `).all(warehouseId);

  const zeroProducts = db.prepare(`
    SELECT p.id AS product_id, p.sku, p.name, p.spec, p.unit, p.pack_unit, p.pack_size
    FROM products p
    LEFT JOIN inventory inv ON inv.product_id = p.id AND inv.warehouse_id = ?
    WHERE COALESCE(inv.quantity, 0) = 0 AND p.sale_visible = 1
    ORDER BY p.name, p.id
  `).all(warehouseId);

  return { currentItems, zeroProducts };
}

/**
 * 解析并校验前端提交的 items_json。
 */
function parseSubmittedItems(itemsJson) {
  if (typeof itemsJson !== 'string' || !itemsJson.trim()) {
    return { error: '盘点明细数据缺失，请刷新页面后重试' };
  }
  let parsed;
  try {
    parsed = JSON.parse(itemsJson);
  } catch (_) {
    return { error: '盘点明细数据格式无效，请刷新页面后重试' };
  }
  if (!Array.isArray(parsed)) {
    return { error: '盘点明细格式错误' };
  }
  const seen = new Set();
  const items = [];
  for (let i = 0; i < parsed.length; i++) {
    const raw = parsed[i];
    if (!raw || typeof raw !== 'object') {
      return { error: `第 ${i + 1} 行盘点数据无效` };
    }
    const productId = Number(raw.product_id);
    const actualQty = Number(raw.actual_quantity);
    if (!Number.isInteger(productId) || productId <= 0) {
      return { error: `第 ${i + 1} 行商品编号无效` };
    }
    if (seen.has(productId)) {
      return { error: '盘点清单存在重复商品，请刷新页面后重试' };
    }
    if (!Number.isInteger(actualQty) || actualQty < 0) {
      return { error: '实盘数量必须是大于等于 0 的整数' };
    }
    seen.add(productId);
    const itemNote = String(raw.item_note || '').trim().slice(0, 100);
    items.push({ product_id: productId, actual_quantity: actualQty, item_note: itemNote });
  }
  return { items };
}

/**
 * 创建盘点快照（调用方应处于写事务内）。
 * 严禁修改 inventory 或写入 stock_transactions。
 */
function createStocktake(db, user, { warehouseId, countDate, note, items }) {
  const wid = Number(warehouseId);
  if (!isValidDateString(countDate)) {
    return { status: 400, error: '盘点日期无效，请使用 YYYY-MM-DD 格式的真实日期' };
  }
  if (!Number.isInteger(wid) || wid <= 0 || !isWarehouseActive(db, wid)) {
    return { status: 400, error: '所选仓库不存在或已停用，请选择启用的仓库' };
  }
  if (!isWarehouseInScope(db, user, wid)) {
    return { status: 403, error: '无权盘点非本人归属的仓库' };
  }

  const wh = db.prepare(`
    SELECT w.id, w.name, w.operator_id,
           u.name AS operator_name, u.active AS operator_active
    FROM warehouses w
    LEFT JOIN users u ON u.id = w.operator_id
    WHERE w.id = ?
  `).get(wid);
  if (!wh) {
    return { status: 404, error: '仓库不存在' };
  }

  const positiveRows = db.prepare(`
    SELECT inv.product_id, inv.quantity, p.name
    FROM inventory inv
    JOIN products p ON p.id = inv.product_id
    WHERE inv.warehouse_id = ? AND inv.quantity > 0
  `).all(wid);

  const submittedMap = new Map();
  for (const it of items) {
    submittedMap.set(it.product_id, it);
  }

  const missingNames = [];
  for (const pos of positiveRows) {
    if (!submittedMap.has(pos.product_id)) {
      missingNames.push(pos.name);
    }
  }
  if (missingNames.length > 0) {
    return {
      status: 400,
      error: `提交失败：该仓库有库存商品（${missingNames.join('、')}）未在本次盘点清单中，可能刚发生入库或调拨，请刷新页面重新核对后再提交`
    };
  }

  const getProduct = db.prepare('SELECT id, sku, name, spec, unit, pack_unit, pack_size FROM products WHERE id = ?');
  const getLiveInv = db.prepare('SELECT quantity FROM inventory WHERE product_id = ? AND warehouse_id = ?');

  const finalItems = [];
  let diffItems = 0;

  for (const it of items) {
    const product = getProduct.get(it.product_id);
    if (!product) {
      return { status: 400, error: `商品 #${it.product_id} 不存在，请刷新页面后重试` };
    }
    const invRow = getLiveInv.get(it.product_id, wid);
    const bookQty = invRow ? invRow.quantity : 0;
    const actualQty = it.actual_quantity;
    if (bookQty === 0 && actualQty === 0) {
      continue;
    }
    const diffQty = actualQty - bookQty;
    if (diffQty !== 0) diffItems++;
    finalItems.push({
      product_id: product.id,
      product_name: product.name,
      product_sku: product.sku || '',
      product_spec: product.spec || '',
      unit: product.unit || '件',
      pack_unit: product.pack_unit || '',
      pack_size: Number(product.pack_size || 1),
      book_quantity: bookQty,
      actual_quantity: actualQty,
      diff_quantity: diffQty,
      item_note: it.item_note || ''
    });
  }

  const totalItems = finalItems.length;
  const matchedSystem = diffItems === 0 ? 1 : 0;
  const snapshotStockTxId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM stock_transactions').get().id;
  const creatorName = user.name || db.prepare('SELECT name FROM users WHERE id = ?').get(user.id)?.name || '';
  const creatorRole = user.role === 'admin' ? 'admin' : 'operator';
  const cleanNote = String(note || '').trim().slice(0, 300);

  let status;
  let confirmedBy = null;
  let confirmedByName = '';
  let setConfirmedAt = false;

  if (creatorRole === 'operator') {
    if (diffItems === 0) {
      status = 'confirmed';
      confirmedBy = null;
      confirmedByName = '系统核验一致';
      setConfirmedAt = true;
    } else {
      status = 'pending_admin';
    }
  } else {
    if (!wh.operator_id || !wh.operator_active) {
      status = 'confirmed';
      confirmedBy = user.id;
      confirmedByName = creatorName;
      setConfirmedAt = true;
    } else if (diffItems === 0) {
      status = 'confirmed';
      confirmedBy = null;
      confirmedByName = '系统核验一致';
      setConfirmedAt = true;
    } else {
      status = 'pending_operator';
    }
  }

  const info = db.prepare(`
    INSERT INTO inventory_stocktakes (
      warehouse_id, count_date, status, matched_system, total_items, diff_items,
      snapshot_stock_tx_id, created_by, created_by_role, created_by_name,
      warehouse_operator_id, warehouse_operator_name,
      confirmed_by, confirmed_by_name, confirmed_at, note
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${setConfirmedAt ? "datetime('now')" : 'NULL'}, ?)
  `).run(
    wid,
    countDate,
    status,
    matchedSystem,
    totalItems,
    diffItems,
    snapshotStockTxId,
    user.id,
    creatorRole,
    creatorName,
    wh.operator_id || null,
    wh.operator_name || '',
    confirmedBy,
    confirmedByName,
    cleanNote
  );

  const stocktakeId = Number(info.lastInsertRowid);
  const insertItem = db.prepare(`
    INSERT INTO inventory_stocktake_items (
      stocktake_id, product_id, product_name, product_sku, product_spec,
      unit, pack_unit, pack_size, book_quantity, actual_quantity, diff_quantity, item_note
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of finalItems) {
    insertItem.run(
      stocktakeId,
      row.product_id,
      row.product_name,
      row.product_sku,
      row.product_spec,
      row.unit,
      row.pack_unit,
      row.pack_size,
      row.book_quantity,
      row.actual_quantity,
      row.diff_quantity,
      row.item_note
    );
  }

  const statusText = status === 'confirmed'
    ? (matchedSystem ? '账实一致，已自动确认' : '已直接确认')
    : (status === 'pending_admin' ? '存在差异，待管理员确认' : '存在差异，待操作员确认');
  const summary = `${wh.name}（${countDate}）：共 ${totalItems} 项，差异 ${diffItems} 项，${statusText}`;
  writeAuditLog(db, user, '发起库存盘点', '库存盘点', stocktakeId, summary, {
    fields: {
      仓库: wh.name,
      盘点日期: countDate,
      商品项数: totalItems,
      差异项数: diffItems,
      状态: statusText,
      备注: cleanNote
    },
    items: finalItems.filter(r => r.diff_quantity !== 0).map(r => ({
      商品: r.product_name,
      账面: r.book_quantity,
      实盘: r.actual_quantity,
      差异: r.diff_quantity,
      单位: r.unit
    }))
  });

  return { id: stocktakeId, status, diffItems, totalItems, matchedSystem };
}

/**
 * 确认认可盘点快照（调用方应处于写事务内）。
 */
function confirmStocktake(db, user, stocktakeId, confirmNote) {
  const id = Number(stocktakeId);
  const row = db.prepare(`
    SELECT s.*, w.name AS warehouse_name, w.operator_id AS current_operator_id
    FROM inventory_stocktakes s
    JOIN warehouses w ON w.id = s.warehouse_id
    WHERE s.id = ?
  `).get(id);
  if (!row) return { status: 404, error: '盘点单不存在' };

  if (row.status === 'confirmed' || row.status === 'rejected') {
    return { status: 400, error: '该盘点单已处理，不能重复确认' };
  }
  if (row.status === 'pending_admin') {
    if (user.role !== 'admin') {
      return { status: 403, error: '权限不足：该盘点存在差异，需由管理员确认' };
    }
  } else if (row.status === 'pending_operator') {
    if (user.role !== 'operator' || row.current_operator_id !== user.id) {
      return { status: 403, error: '权限不足：该盘点需由对应仓库的责任操作员确认' };
    }
  } else {
    return { status: 400, error: '当前盘点状态不支持确认操作' };
  }

  const confirmerName = user.name || db.prepare('SELECT name FROM users WHERE id = ?').get(user.id)?.name || '';
  const cleanNote = String(confirmNote || '').trim().slice(0, 200);

  db.prepare(`
    UPDATE inventory_stocktakes
    SET status = 'confirmed',
        confirmed_by = ?,
        confirmed_by_name = ?,
        confirmed_at = datetime('now'),
        confirm_note = ?
    WHERE id = ?
  `).run(user.id, confirmerName, cleanNote, id);

  writeAuditLog(
    db,
    user,
    '确认库存盘点',
    '库存盘点',
    id,
    `${row.warehouse_name}（${row.count_date}）已确认锁定快照${cleanNote ? '，备注：' + cleanNote : ''}`,
    { fields: { 仓库: row.warehouse_name, 盘点日期: row.count_date, 确认人: confirmerName, 确认备注: cleanNote } }
  );

  return { ok: true, id };
}

/**
 * 驳回盘点记录（调用方应处于写事务内）。
 */
function rejectStocktake(db, user, stocktakeId, rejectReason) {
  const id = Number(stocktakeId);
  const row = db.prepare(`
    SELECT s.*, w.name AS warehouse_name, w.operator_id AS current_operator_id
    FROM inventory_stocktakes s
    JOIN warehouses w ON w.id = s.warehouse_id
    WHERE s.id = ?
  `).get(id);
  if (!row) return { status: 404, error: '盘点单不存在' };

  if (row.status === 'confirmed' || row.status === 'rejected') {
    return { status: 400, error: '该盘点单已锁定或已驳回，不能再驳回' };
  }
  if (row.status === 'pending_admin') {
    if (user.role !== 'admin') {
      return { status: 403, error: '权限不足：仅管理员可驳回该盘点单' };
    }
  } else if (row.status === 'pending_operator') {
    if (user.role !== 'operator' || row.current_operator_id !== user.id) {
      return { status: 403, error: '权限不足：仅对应仓库责任操作员可驳回该盘点单' };
    }
  } else {
    return { status: 400, error: '当前盘点状态不支持驳回操作' };
  }

  const reason = String(rejectReason || '').trim().slice(0, 200);
  if (!reason) {
    return { status: 400, error: '请填写驳回原因' };
  }

  const rejecterName = user.name || db.prepare('SELECT name FROM users WHERE id = ?').get(user.id)?.name || '';

  db.prepare(`
    UPDATE inventory_stocktakes
    SET status = 'rejected',
        rejected_by = ?,
        rejected_by_name = ?,
        rejected_at = datetime('now'),
        reject_reason = ?
    WHERE id = ?
  `).run(user.id, rejecterName, reason, id);

  writeAuditLog(
    db,
    user,
    '驳回库存盘点',
    '库存盘点',
    id,
    `${row.warehouse_name}（${row.count_date}）已驳回，原因：${reason}`,
    { fields: { 仓库: row.warehouse_name, 盘点日期: row.count_date, 驳回人: rejecterName, 驳回原因: reason } }
  );

  return { ok: true, id };
}

/**
 * 发起人撤回待确认的盘点单（调用方应处于写事务内）。
 */
function cancelStocktake(db, user, stocktakeId) {
  const id = Number(stocktakeId);
  const row = db.prepare(`
    SELECT s.*, w.name AS warehouse_name
    FROM inventory_stocktakes s
    JOIN warehouses w ON w.id = s.warehouse_id
    WHERE s.id = ?
  `).get(id);
  if (!row) return { status: 404, error: '盘点单不存在' };
  if (!isWarehouseInScope(db, user, row.warehouse_id)) {
    return { status: 403, error: '无权操作非本人归属仓库的盘点单' };
  }
  if (row.created_by !== user.id) {
    return { status: 403, error: '只能撤回自己发起的盘点单' };
  }
  if (row.status !== 'pending_admin' && row.status !== 'pending_operator') {
    return { status: 400, error: '已确认或已驳回的盘点单不可撤回' };
  }

  db.prepare('DELETE FROM inventory_stocktakes WHERE id = ?').run(id);
  writeAuditLog(
    db,
    user,
    '撤回库存盘点',
    '库存盘点',
    id,
    `撤回待确认盘点单：${row.warehouse_name}（${row.count_date}）`,
    { fields: { 仓库: row.warehouse_name, 盘点日期: row.count_date } }
  );

  return { ok: true };
}

module.exports = {
  formatQtyText,
  formatSignedQtyText,
  statusMeta,
  pendingStocktakeCountForUser,
  latestConfirmedByWarehouse,
  loadWarehouseCountData,
  parseSubmittedItems,
  createStocktake,
  confirmStocktake,
  rejectStocktake,
  cancelStocktake
};
