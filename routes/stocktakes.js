const express = require('express');
const { requireLogin } = require('../middleware/auth');
const { requireMutationKey, completeMutation } = require('../lib/mutation');
const { todayLocalDate, formatDateTime } = require('../utils/dates');
const { isValidDateString } = require('../lib/validators');
const { sendCsv } = require('../utils/csv');
const { warehousesForUser, isWarehouseInScope, isWarehouseActive } = require('../lib/warehouseAccess');
const {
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
} = require('../lib/stocktake');

const router = express.Router();

const STOCK_TX_TYPE_LABELS = {
  purchase_in: '采购入库',
  sale_out: '销售出库',
  transfer_out: '调拨调出',
  transfer_in: '调拨调入',
  adjust: '库存调整',
  sale_return: '销售退货入库'
};

function sourceRefLink(refType, refId) {
  if (refId) {
    if (refType === 'sales_order' || refType === 'sales_order_unapprove') {
      return { label: `销售单 #${refId}`, url: `/sales/${refId}` };
    }
    if (refType === 'return_order' || refType === 'return_order_cancel') {
      return { label: `退货单 #${refId}`, url: `/returns/${refId}` };
    }
    if (refType === 'transfer_order' || refType === 'transfer_order_unapprove') {
      return { label: `调拨单 #${refId}`, url: `/transfers/${refId}` };
    }
    if (refType === 'purchase_order') {
      return { label: `采购单 #${refId}`, url: `/purchases/${refId}` };
    }
  }
  if (refType === 'purchase_order_delete') return { label: `采购删单冲销 #${refId || ''}`, url: null };
  if (refType === 'manual_adjust') return { label: '库存调整', url: null };
  if (refType === 'import') return { label: '盘点导入', url: null };
  return { label: refType || '系统变动', url: null };
}

function renderStocktakeForm(res, db, user, { selectedWarehouseId, countDate, note, error, statusCode = 200 }) {
  const warehouses = warehousesForUser(db, user, false);
  let selectedWarehouse = null;
  let currentItems = [];
  let zeroProducts = [];
  let latestSnapshot = null;

  if (selectedWarehouseId && isWarehouseActive(db, selectedWarehouseId) && isWarehouseInScope(db, user, selectedWarehouseId)) {
    selectedWarehouse = warehouses.find(w => w.id === Number(selectedWarehouseId)) || null;
    if (selectedWarehouse) {
      const data = loadWarehouseCountData(db, selectedWarehouse.id);
      currentItems = data.currentItems;
      zeroProducts = data.zeroProducts;
      latestSnapshot = latestConfirmedByWarehouse(db, [selectedWarehouse.id])[selectedWarehouse.id] || null;
    }
  }

  return res.status(statusCode).render('stocktake_form', {
    warehouses,
    selectedWarehouseId: selectedWarehouse ? selectedWarehouse.id : '',
    selectedWarehouse,
    latestSnapshot,
    countDate,
    today: todayLocalDate(),
    note: note || '',
    currentItemsJson: JSON.stringify(currentItems).replace(/</g, '\\u003c'),
    zeroProductsJson: JSON.stringify(zeroProducts).replace(/</g, '\\u003c'),
    isAdmin: user.role === 'admin',
    error: error || null
  });
}

// 盘点列表
router.get('/inventory/stocktakes', requireLogin, (req, res) => {
  const db = req.tenantDb;
  const user = req.session.user;
  const isAdmin = user.role === 'admin';
  const warehouses = warehousesForUser(db, user, true);

  const requestedWarehouseId = req.query.warehouse_id || '';
  const warehouseId = requestedWarehouseId && isWarehouseInScope(db, user, requestedWarehouseId)
    ? String(Number(requestedWarehouseId))
    : '';
  const validStatuses = ['pending_me', 'confirmed', 'pending_admin', 'pending_operator', 'rejected'];
  const statusFilter = validStatuses.includes(req.query.status) ? req.query.status : '';
  const start = isValidDateString(req.query.start) ? req.query.start : '';
  const end = isValidDateString(req.query.end) ? req.query.end : '';

  let sql = `
    SELECT s.*, w.name AS warehouse_name, w.active AS warehouse_active, w.operator_id AS current_operator_id
    FROM inventory_stocktakes s
    JOIN warehouses w ON w.id = s.warehouse_id
    WHERE 1=1
  `;
  const params = [];
  if (!isAdmin) {
    sql += ' AND w.operator_id = ?';
    params.push(user.id);
  }
  if (warehouseId) {
    sql += ' AND s.warehouse_id = ?';
    params.push(Number(warehouseId));
  }
  if (statusFilter === 'pending_me') {
    if (isAdmin) {
      sql += " AND s.status = 'pending_admin'";
    } else {
      sql += " AND s.status = 'pending_operator' AND w.operator_id = ?";
      params.push(user.id);
    }
  } else if (statusFilter) {
    sql += ' AND s.status = ?';
    params.push(statusFilter);
  }
  if (start) {
    sql += ' AND s.count_date >= ?';
    params.push(start);
  }
  if (end) {
    sql += ' AND s.count_date <= ?';
    params.push(end);
  }
  sql += ' ORDER BY s.count_date DESC, s.id DESC LIMIT 100';

  const stocktakes = db.prepare(sql).all(...params).map(s => ({
    ...s,
    meta: statusMeta(s)
  }));
  const pendingForMe = pendingStocktakeCountForUser(db, user);
  const latestByWarehouse = latestConfirmedByWarehouse(db, warehouses.map(w => w.id));

  res.render('stocktakes', {
    stocktakes,
    warehouses,
    filters: { warehouseId, status: statusFilter, start, end },
    pendingForMe,
    latestByWarehouse,
    isAdmin,
    user,
    formatQtyText
  });
});

// 发起盘点表单
router.get('/inventory/stocktakes/new', requireLogin, (req, res) => {
  const db = req.tenantDb;
  const user = req.session.user;
  const warehouses = warehousesForUser(db, user, false);
  const requestedWarehouseId = req.query.warehouse_id || '';
  let selectedWarehouseId = '';
  if (requestedWarehouseId && isWarehouseActive(db, requestedWarehouseId) && isWarehouseInScope(db, user, requestedWarehouseId)) {
    selectedWarehouseId = Number(requestedWarehouseId);
  } else if (!requestedWarehouseId && warehouses.length === 1) {
    selectedWarehouseId = warehouses[0].id;
  }
  const countDate = isValidDateString(req.query.count_date) ? req.query.count_date : todayLocalDate();

  return renderStocktakeForm(res, db, user, {
    selectedWarehouseId,
    countDate,
    note: '',
    error: null
  });
});

// 提交盘点
router.post('/inventory/stocktakes/new', requireLogin, requireMutationKey, (req, res) => {
  const db = req.tenantDb;
  const user = req.session.user;
  const warehouseId = Number(req.body.warehouse_id);
  const countDate = String(req.body.count_date || '').trim() || todayLocalDate();
  const note = String(req.body.note || '').trim();

  if (!Number.isInteger(warehouseId) || warehouseId <= 0) {
    return renderStocktakeForm(res, db, user, {
      selectedWarehouseId: '',
      countDate,
      note,
      error: '请先选择要盘点的仓库',
      statusCode: 400
    });
  }
  if (!isValidDateString(countDate)) {
    return renderStocktakeForm(res, db, user, {
      selectedWarehouseId: warehouseId,
      countDate: todayLocalDate(),
      note,
      error: '盘点日期无效，请使用 YYYY-MM-DD 格式的真实日期',
      statusCode: 400
    });
  }

  const parsed = parseSubmittedItems(req.body.items_json);
  if (parsed.error) {
    return renderStocktakeForm(res, db, user, {
      selectedWarehouseId: warehouseId,
      countDate,
      note,
      error: parsed.error,
      statusCode: 400
    });
  }

  return completeMutation(req, res, () => {
    const created = createStocktake(db, user, {
      warehouseId,
      countDate,
      note,
      items: parsed.items
    });
    if (created.error) return created;

    let flashSuccess = '盘点单已保存。';
    if (created.status === 'confirmed' && created.matchedSystem === 1) {
      flashSuccess = '盘点完成：实盘数量与系统库存完全一致，系统已自动认可并锁定快照。';
    } else if (created.status === 'confirmed') {
      flashSuccess = '盘点完成：该仓库盘点快照已确认锁定（系统账面库存未改动）。';
    } else if (created.status === 'pending_admin') {
      flashSuccess = '盘点已提交：存在库存差异，已提交管理员确认。';
    } else if (created.status === 'pending_operator') {
      flashSuccess = '盘点已提交：存在库存差异，已提交对应操作员确认。';
    }

    return {
      redirect: `/inventory/stocktakes/${created.id}`,
      flashSuccess
    };
  });
});

// 盘点详情与盘点后变动追踪
router.get('/inventory/stocktakes/:id', requireLogin, (req, res) => {
  const db = req.tenantDb;
  const user = req.session.user;
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).send('盘点单不存在');

  const stocktake = db.prepare(`
    SELECT s.*, w.name AS warehouse_name, w.active AS warehouse_active,
           w.operator_id AS current_operator_id, wu.name AS current_operator_name
    FROM inventory_stocktakes s
    JOIN warehouses w ON w.id = s.warehouse_id
    LEFT JOIN users wu ON wu.id = w.operator_id
    WHERE s.id = ?
  `).get(id);
  if (!stocktake) return res.status(404).send('盘点单不存在');
  if (!isWarehouseInScope(db, user, stocktake.warehouse_id)) {
    return res.status(403).render('error', { message: '权限不足：无权查看非本人归属仓库的盘点单' });
  }

  const rawItems = db.prepare(`
    SELECT *
    FROM inventory_stocktake_items
    WHERE stocktake_id = ?
    ORDER BY (diff_quantity != 0) DESC, product_name ASC, id ASC
  `).all(id);

  const liveRows = db.prepare('SELECT product_id, quantity FROM inventory WHERE warehouse_id = ?').all(stocktake.warehouse_id);
  const liveMap = new Map(liveRows.map(r => [r.product_id, r.quantity]));

  const postChangeRows = db.prepare(`
    SELECT product_id, COALESCE(SUM(change_qty), 0) AS net_change, COUNT(*) AS tx_count
    FROM stock_transactions
    WHERE warehouse_id = ? AND id > ?
    GROUP BY product_id
  `).all(stocktake.warehouse_id, stocktake.snapshot_stock_tx_id);
  const postChangeMap = new Map(postChangeRows.map(r => [r.product_id, r]));

  const itemProductIds = new Set();
  const items = rawItems.map(it => {
    itemProductIds.add(it.product_id);
    const liveQty = liveMap.has(it.product_id) ? liveMap.get(it.product_id) : 0;
    const post = postChangeMap.get(it.product_id);
    const postChange = post ? post.net_change : 0;
    const postTxCount = post ? post.tx_count : 0;
    return {
      ...it,
      live_quantity: liveQty,
      post_change: postChange,
      post_tx_count: postTxCount
    };
  });

  // 盘点之后才进入该仓库的新品（当时账面和实盘都为 0 未入快照清单，但后续产生了流水或正库存）
  const extraIds = new Set();
  for (const r of postChangeRows) {
    if (!itemProductIds.has(r.product_id)) extraIds.add(r.product_id);
  }
  for (const r of liveRows) {
    if (r.quantity > 0 && !itemProductIds.has(r.product_id)) extraIds.add(r.product_id);
  }
  let extraPostItems = [];
  if (extraIds.size > 0) {
    const idList = [...extraIds];
    const placeholders = idList.map(() => '?').join(',');
    const extraProds = db.prepare(`
      SELECT id, sku, name, spec, unit, pack_unit, pack_size
      FROM products
      WHERE id IN (${placeholders})
      ORDER BY name, id
    `).all(...idList);
    extraPostItems = extraProds.map(p => {
      const post = postChangeMap.get(p.id);
      return {
        product_id: p.id,
        product_name: p.name,
        product_sku: p.sku || '',
        product_spec: p.spec || '',
        unit: p.unit || '件',
        pack_unit: p.pack_unit || '',
        pack_size: Number(p.pack_size || 1),
        live_quantity: liveMap.has(p.id) ? liveMap.get(p.id) : 0,
        post_change: post ? post.net_change : 0,
        post_tx_count: post ? post.tx_count : 0
      };
    });
  }

  const isAdmin = user.role === 'admin';
  let postLogs = [];
  let postLogsTotal = 0;
  if (isAdmin && stocktake.status === 'confirmed') {
    postLogsTotal = db.prepare(
      'SELECT COUNT(*) AS c FROM stock_transactions WHERE warehouse_id = ? AND id > ?'
    ).get(stocktake.warehouse_id, stocktake.snapshot_stock_tx_id).c;
    if (postLogsTotal > 0) {
      postLogs = db.prepare(`
        SELECT st.id, st.product_id, st.change_qty, st.type, st.ref_type, st.ref_id, st.created_at,
               p.name AS product_name, p.unit, u.name AS user_name
        FROM stock_transactions st
        JOIN products p ON p.id = st.product_id
        LEFT JOIN users u ON u.id = st.user_id
        WHERE st.warehouse_id = ? AND st.id > ?
        ORDER BY st.id DESC
        LIMIT 50
      `).all(stocktake.warehouse_id, stocktake.snapshot_stock_tx_id).map(l => ({
        ...l,
        type_label: STOCK_TX_TYPE_LABELS[l.type] || l.type,
        ref_link: sourceRefLink(l.ref_type, l.ref_id)
      }));
    }
  }

  const canConfirm = (
    (stocktake.status === 'pending_admin' && isAdmin) ||
    (stocktake.status === 'pending_operator' && user.role === 'operator' && stocktake.current_operator_id === user.id)
  );
  const canCancel = (
    (stocktake.status === 'pending_admin' || stocktake.status === 'pending_operator') &&
    stocktake.created_by === user.id
  );
  const onlyDiff = req.query.diff === '1';

  res.render('stocktake_detail', {
    stocktake,
    meta: statusMeta(stocktake),
    items,
    extraPostItems,
    postLogs,
    postLogsTotal,
    canConfirm,
    canCancel,
    onlyDiff,
    isAdmin,
    user,
    formatQtyText,
    formatSignedQtyText,
    formatDateTime
  });
});

// 确认认可盘点快照
router.post('/inventory/stocktakes/:id/confirm', requireLogin, (req, res) => {
  const db = req.tenantDb;
  const result = db.transaction(() => confirmStocktake(db, req.session.user, req.params.id, req.body.confirm_note)).immediate();
  if (result.error) return res.status(result.status).send(result.error);
  req.session.flashSuccess = '已确认认可，该库存盘点快照已锁定。';
  res.redirect(`/inventory/stocktakes/${result.id}`);
});

// 驳回盘点记录
router.post('/inventory/stocktakes/:id/reject', requireLogin, (req, res) => {
  const db = req.tenantDb;
  const result = db.transaction(() => rejectStocktake(db, req.session.user, req.params.id, req.body.reject_reason)).immediate();
  if (result.error) return res.status(result.status).send(result.error);
  req.session.flashSuccess = '已驳回该次盘点记录。';
  res.redirect(`/inventory/stocktakes/${result.id}`);
});

// 发起人撤回待确认盘点单
router.post('/inventory/stocktakes/:id/cancel', requireLogin, (req, res) => {
  const db = req.tenantDb;
  const result = db.transaction(() => cancelStocktake(db, req.session.user, req.params.id)).immediate();
  if (result.error) return res.status(result.status).send(result.error);
  req.session.flashSuccess = '已撤回该待确认盘点单。';
  res.redirect('/inventory/stocktakes');
});

// 导出盘点快照 CSV（严禁包含任何成本或价格列）
router.get('/inventory/stocktakes/:id/export', requireLogin, (req, res) => {
  const db = req.tenantDb;
  const user = req.session.user;
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).send('盘点单不存在');

  const stocktake = db.prepare(`
    SELECT s.*, w.name AS warehouse_name
    FROM inventory_stocktakes s
    JOIN warehouses w ON w.id = s.warehouse_id
    WHERE s.id = ?
  `).get(id);
  if (!stocktake) return res.status(404).send('盘点单不存在');
  if (!isWarehouseInScope(db, user, stocktake.warehouse_id)) {
    return res.status(403).send('权限不足：无权导出非本人归属仓库的盘点单');
  }

  const items = db.prepare(`
    SELECT *
    FROM inventory_stocktake_items
    WHERE stocktake_id = ?
    ORDER BY (diff_quantity != 0) DESC, product_name ASC, id ASC
  `).all(id);

  const liveMap = new Map(
    db.prepare('SELECT product_id, quantity FROM inventory WHERE warehouse_id = ?').all(stocktake.warehouse_id)
      .map(r => [r.product_id, r.quantity])
  );
  const postMap = new Map(
    db.prepare(`
      SELECT product_id, COALESCE(SUM(change_qty), 0) AS net_change
      FROM stock_transactions
      WHERE warehouse_id = ? AND id > ?
      GROUP BY product_id
    `).all(stocktake.warehouse_id, stocktake.snapshot_stock_tx_id)
      .map(r => [r.product_id, r.net_change])
  );

  const headers = ['商品', 'SKU', '规格', '基本单位', '盘点账面数量', '实盘数量', '盘点差异', '盘点后净变动', '当前系统库存', '备注'];
  const rows = items.map(it => [
    it.product_name,
    it.product_sku || '',
    it.product_spec || '',
    it.unit,
    it.book_quantity,
    it.actual_quantity,
    it.diff_quantity,
    postMap.get(it.product_id) || 0,
    liveMap.get(it.product_id) || 0,
    it.item_note || ''
  ]);

  sendCsv(res, `库存盘点_${stocktake.warehouse_name}_${stocktake.count_date}_#${stocktake.id}.csv`, headers, rows);
});

module.exports = router;
