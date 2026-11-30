const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

async function runStocktakeTests(ok) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jxc-stocktake-'));
  const { openTenantDbByPath } = require('../lib/tenantManager');
  const { initSchema } = require('../lib/schema');
  let db = openTenantDbByPath(path.join(dir, 'tenant.db'));
  let server;

  const check = async (label, fn) => {
    try { await fn(); ok(true, label); }
    catch (err) { ok(false, `${label}: ${err.stack || err.message}`); }
  };

  try {
    db.prepare(`INSERT INTO users (username, password_hash, name, role) VALUES
      ('admin', 'unused', '张老板', 'admin'),
      ('op1', 'unused', '李一车', 'operator'),
      ('op2', 'unused', '王二车', 'operator')`).run();
    db.prepare("INSERT INTO warehouses (name, operator_id) VALUES ('总仓', NULL), ('一车', 2), ('二车', 3)").run();
    db.prepare(`INSERT INTO products (sku, name, spec, unit, pack_unit, pack_size, cost_price, cost_price_pack, sale_price, sale_price_pack, sale_visible) VALUES
      ('S1', '茅台飞天', '500ml', '瓶', '箱', 6, 1200, 7200, 1499, 8994, 1),
      ('S2', '矿泉水', '550ml', '瓶', '箱', 24, 1, 24, 2, 48, 1),
      ('S3', '新品红酒', '750ml', '瓶', '', 1, 88, NULL, 168, NULL, 1)`).run();

    // 总仓：S1=12, S2=48; 一车：S1=10, S2=24, S3=0; 二车：S1=5
    db.prepare('INSERT INTO inventory (product_id, warehouse_id, quantity) VALUES (1, 1, 12), (2, 1, 48), (1, 2, 10), (2, 2, 24), (3, 2, 0), (1, 3, 5)').run();
    db.prepare("INSERT INTO stock_transactions (product_id, warehouse_id, change_qty, type, ref_type, ref_id, user_id) VALUES (1, 2, 10, 'transfer_in', 'transfer_order', 1, 1), (2, 2, 24, 'transfer_in', 'transfer_order', 1, 1)").run();

    await check('1. 数据库迁移 v21 建表与重复初始化幂等', () => {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('inventory_stocktakes', 'inventory_stocktake_items')").all();
      assert.equal(tables.length, 2);
      const v21 = db.prepare('SELECT version, name FROM schema_migrations WHERE version = 21').get();
      assert.equal(v21.version, 21);
      initSchema(db);
      db.close();
      db = openTenantDbByPath(path.join(dir, 'tenant.db'));
      initSchema(db);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 21').get().c, 1);
    });

    const express = require('express');
    const { formatDateTime } = require('../utils/dates');
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, '..', 'views'));
    app.use(express.urlencoded({ extended: true }));
    const sessionStore = {};
    app.use((req, res, next) => {
      const uid = Number(req.headers['x-test-user']) || 1;
      const userRow = db.prepare('SELECT id, username, name, role, active, auth_version FROM users WHERE id = ?').get(uid);
      req.tenantDb = db;
      if (!sessionStore[uid]) sessionStore[uid] = {};
      req.session = sessionStore[uid];
      req.session.user = {
        id: userRow.id,
        username: userRow.username,
        name: userRow.name,
        role: userRow.role,
        authVersion: userRow.auth_version || 0
      };
      req.session.destroy = (cb) => cb && cb();
      Object.assign(res.locals, {
        csrfToken: 'test',
        currentUser: req.session.user,
        currentTenant: { name: '测试酒业', tenant_code: 'test' },
        currentPath: req.path,
        formatDateTime,
        newRequestKey: () => randomUUID(),
        flashSuccess: req.session.flashSuccess || null
      });
      if (req.method === 'GET') delete req.session.flashSuccess;
      if (req.headers['x-test-json']) res.render = (view, locals) => res.json({ view, ...locals });
      next();
    });
    app.use(require('../routes/dashboard'));
    app.use(require('../routes/inventory'));
    app.use(require('../routes/stocktakes'));
    app.use(require('../routes/warehouses'));
    app.use(require('../routes/products'));
    app.use(require('../routes/users'));
    app.use((err, req, res, next) => res.status(500).send(err.message));

    server = await new Promise(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = async (url, { body, user = 1, json = false } = {}) => {
      const response = await fetch(base + url, {
        method: body ? 'POST' : 'GET',
        redirect: 'manual',
        headers: {
          'x-test-user': String(user),
          ...(json ? { 'x-test-json': '1' } : {}),
          ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
        },
        body: body ? new URLSearchParams(body) : undefined
      });
      const text = await response.text();
      return {
        status: response.status,
        location: response.headers.get('location'),
        text,
        data: json ? JSON.parse(text) : null
      };
    };

    const invSnapshotBefore = () => db.prepare('SELECT product_id, warehouse_id, quantity FROM inventory ORDER BY warehouse_id, product_id').all();
    const txCountBefore = () => db.prepare('SELECT COUNT(*) AS c FROM stock_transactions').get().c;

    let autoConfirmedId;
    await check('2. 操作员盘点账实一致自动认可锁定，且绝不改动系统库存和流水', async () => {
      const beforeInv = invSnapshotBefore();
      const beforeTx = txCountBefore();
      const newPage = await request('/inventory/stocktakes/new', { user: 2 });
      assert.equal(newPage.status, 200);
      assert.ok(newPage.text.includes('一车'));
      assert.ok(newPage.text.includes('茅台飞天'));

      const res = await request('/inventory/stocktakes/new', {
        user: 2,
        body: {
          _request_key: randomUUID(),
          warehouse_id: '2',
          count_date: '2026-11-28',
          note: '早盘例行核对',
          items_json: JSON.stringify([
            { product_id: 1, actual_quantity: 10, item_note: '' },
            { product_id: 2, actual_quantity: 24, item_note: '' }
          ])
        }
      });
      assert.equal(res.status, 302);
      autoConfirmedId = Number(res.location.match(/\/inventory\/stocktakes\/(\d+)/)[1]);
      const row = db.prepare('SELECT * FROM inventory_stocktakes WHERE id = ?').get(autoConfirmedId);
      assert.equal(row.status, 'confirmed');
      assert.equal(row.matched_system, 1);
      assert.equal(row.diff_items, 0);
      assert.equal(row.confirmed_by, null);
      assert.equal(row.confirmed_by_name, '系统核验一致');
      assert.deepEqual(invSnapshotBefore(), beforeInv);
      assert.equal(txCountBefore(), beforeTx);
    });

    let pendingAdminId;
    await check('3. 操作员盘点有差异（含补加0库存商品）进入待管理员确认；管理员确认锁定后不可再变更且不改库存', async () => {
      const beforeInv = invSnapshotBefore();
      const beforeTx = txCountBefore();
      const res = await request('/inventory/stocktakes/new', {
        user: 2,
        body: {
          _request_key: randomUUID(),
          warehouse_id: '2',
          count_date: '2026-11-29',
          note: '含差异盘点',
          items_json: JSON.stringify([
            { product_id: 1, actual_quantity: 8, item_note: '破损2瓶' },
            { product_id: 2, actual_quantity: 24, item_note: '' },
            { product_id: 3, actual_quantity: 2, item_note: '车上多出2瓶红酒' }
          ])
        }
      });
      assert.equal(res.status, 302);
      pendingAdminId = Number(res.location.match(/\/inventory\/stocktakes\/(\d+)/)[1]);
      const row = db.prepare('SELECT * FROM inventory_stocktakes WHERE id = ?').get(pendingAdminId);
      assert.equal(row.status, 'pending_admin');
      assert.equal(row.matched_system, 0);
      assert.equal(row.diff_items, 2);
      assert.equal(row.total_items, 3);

      // 首页和列表应提醒管理员有待确认盘点
      const adminDash = await request('/', { user: 1 });
      assert.ok(adminDash.text.includes('待确认') || adminDash.text.includes('等待你确认认可'));

      // 操作员本人与无关操作员均不能自确认或代确认
      assert.equal((await request(`/inventory/stocktakes/${pendingAdminId}/confirm`, { user: 2, body: { confirm_note: '' } })).status, 403);
      assert.equal((await request(`/inventory/stocktakes/${pendingAdminId}/confirm`, { user: 3, body: { confirm_note: '' } })).status, 403);
      assert.equal((await request(`/inventory/stocktakes/${pendingAdminId}`, { user: 3 })).status, 403);

      // 管理员确认认可
      const confirmRes = await request(`/inventory/stocktakes/${pendingAdminId}/confirm`, {
        user: 1,
        body: { confirm_note: '核实无误，差异另调' }
      });
      assert.equal(confirmRes.status, 302);
      const confirmed = db.prepare('SELECT * FROM inventory_stocktakes WHERE id = ?').get(pendingAdminId);
      assert.equal(confirmed.status, 'confirmed');
      assert.equal(confirmed.confirmed_by, 1);
      assert.equal(confirmed.confirmed_by_name, '张老板');
      assert.equal(confirmed.confirm_note, '核实无误，差异另调');

      // 快照锁定后严格不可变，且系统库存与流水依旧零改动
      assert.equal((await request(`/inventory/stocktakes/${pendingAdminId}/confirm`, { user: 1, body: { confirm_note: '' } })).status, 400);
      assert.equal((await request(`/inventory/stocktakes/${pendingAdminId}/reject`, { user: 1, body: { reject_reason: '反悔' } })).status, 400);
      assert.equal((await request(`/inventory/stocktakes/${pendingAdminId}/cancel`, { user: 2, body: { _: '1' } })).status, 400);
      assert.deepEqual(invSnapshotBefore(), beforeInv);
      assert.equal(txCountBefore(), beforeTx);
    });

    await check('4. 管理员驳回需必填原因', async () => {
      const res = await request('/inventory/stocktakes/new', {
        user: 2,
        body: {
          _request_key: randomUUID(),
          warehouse_id: '2',
          count_date: '2026-11-29',
          items_json: JSON.stringify([
            { product_id: 1, actual_quantity: 9, item_note: '' },
            { product_id: 2, actual_quantity: 24, item_note: '' }
          ])
        }
      });
      const sid = Number(res.location.match(/\/inventory\/stocktakes\/(\d+)/)[1]);
      const emptyReject = await request(`/inventory/stocktakes/${sid}/reject`, { user: 1, body: { reject_reason: '   ' } });
      assert.equal(emptyReject.status, 400);
      assert.ok(emptyReject.text.includes('请填写驳回原因'));

      const okReject = await request(`/inventory/stocktakes/${sid}/reject`, { user: 1, body: { reject_reason: '漏清点后备箱' } });
      assert.equal(okReject.status, 302);
      const row = db.prepare('SELECT * FROM inventory_stocktakes WHERE id = ?').get(sid);
      assert.equal(row.status, 'rejected');
      assert.equal(row.reject_reason, '漏清点后备箱');
      assert.equal(row.rejected_by, 1);
    });

    await check('5. 发起人可撤回自己待确认的盘点单，并写入审计日志', async () => {
      const res = await request('/inventory/stocktakes/new', {
        user: 2,
        body: {
          _request_key: randomUUID(),
          warehouse_id: '2',
          count_date: '2026-11-29',
          items_json: JSON.stringify([
            { product_id: 1, actual_quantity: 7, item_note: '' },
            { product_id: 2, actual_quantity: 24, item_note: '' }
          ])
        }
      });
      const sid = Number(res.location.match(/\/inventory\/stocktakes\/(\d+)/)[1]);
      // 非发起人不能撤回
      assert.equal((await request(`/inventory/stocktakes/${sid}/cancel`, { user: 1, body: { _: '1' } })).status, 403);
      // 发起人撤回
      const cancelRes = await request(`/inventory/stocktakes/${sid}/cancel`, { user: 2, body: { _: '1' } });
      assert.equal(cancelRes.status, 302);
      assert.equal(db.prepare('SELECT * FROM inventory_stocktakes WHERE id = ?').get(sid), undefined);
      assert.equal(db.prepare("SELECT action FROM audit_logs WHERE entity_type = '库存盘点' ORDER BY id DESC LIMIT 1").get().action, '撤回库存盘点');
    });

    await check('6. 管理员发起盘点：总仓直接确认、车仓一致自动确认、车仓有差异需该车操作员确认', async () => {
      // 总仓（无操作员）有差异仍直接确认
      const mainRes = await request('/inventory/stocktakes/new', {
        user: 1,
        body: {
          _request_key: randomUUID(),
          warehouse_id: '1',
          count_date: '2026-11-30',
          items_json: JSON.stringify([
            { product_id: 1, actual_quantity: 11, item_note: '自用1瓶' },
            { product_id: 2, actual_quantity: 48, item_note: '' }
          ])
        }
      });
      const mainId = Number(mainRes.location.match(/\/inventory\/stocktakes\/(\d+)/)[1]);
      assert.equal(db.prepare('SELECT status FROM inventory_stocktakes WHERE id = ?').get(mainId).status, 'confirmed');

      // 二车（有操作员3）账实一致直接确认
      const matchRes = await request('/inventory/stocktakes/new', {
        user: 1,
        body: {
          _request_key: randomUUID(),
          warehouse_id: '3',
          count_date: '2026-11-30',
          items_json: JSON.stringify([{ product_id: 1, actual_quantity: 5, item_note: '' }])
        }
      });
      const matchId = Number(matchRes.location.match(/\/inventory\/stocktakes\/(\d+)/)[1]);
      assert.equal(db.prepare('SELECT status, matched_system FROM inventory_stocktakes WHERE id = ?').get(matchId).status, 'confirmed');

      // 二车有差异 -> 待操作员确认
      const diffRes = await request('/inventory/stocktakes/new', {
        user: 1,
        body: {
          _request_key: randomUUID(),
          warehouse_id: '3',
          count_date: '2026-11-30',
          items_json: JSON.stringify([{ product_id: 1, actual_quantity: 4, item_note: '少1瓶' }])
        }
      });
      const diffId = Number(diffRes.location.match(/\/inventory\/stocktakes\/(\d+)/)[1]);
      assert.equal(db.prepare('SELECT status FROM inventory_stocktakes WHERE id = ?').get(diffId).status, 'pending_operator');

      // 管理员本人和一车操作员不能确认二车的盘点
      assert.equal((await request(`/inventory/stocktakes/${diffId}/confirm`, { user: 1, body: { confirm_note: '' } })).status, 403);
      assert.equal((await request(`/inventory/stocktakes/${diffId}/confirm`, { user: 2, body: { confirm_note: '' } })).status, 403);

      // 二车操作员确认
      const opConfirm = await request(`/inventory/stocktakes/${diffId}/confirm`, { user: 3, body: { confirm_note: '我认可少1瓶' } });
      assert.equal(opConfirm.status, 302);
      const done = db.prepare('SELECT status, confirmed_by FROM inventory_stocktakes WHERE id = ?').get(diffId);
      assert.equal(done.status, 'confirmed');
      assert.equal(done.confirmed_by, 3);
    });

    await check('7. 完整性拦截与并发账面变动校对（防止漏盘或中途库存变化误判一致）', async () => {
      // 漏掉正库存商品 S2
      const omitRes = await request('/inventory/stocktakes/new', {
        user: 2,
        body: {
          _request_key: randomUUID(),
          warehouse_id: '2',
          count_date: '2026-11-30',
          items_json: JSON.stringify([{ product_id: 1, actual_quantity: 10, item_note: '' }])
        }
      });
      assert.equal(omitRes.status, 400);
      assert.ok(omitRes.text.includes('矿泉水'));

      // 模拟表单打开后库存实际从 10 变成 12，操作员仍提交实盘 10 -> 服务端按实时账面 12 计算出差异 -2，必须走待管理员确认
      db.prepare('UPDATE inventory SET quantity = 12 WHERE product_id = 1 AND warehouse_id = 2').run();
      const staleRes = await request('/inventory/stocktakes/new', {
        user: 2,
        body: {
          _request_key: randomUUID(),
          warehouse_id: '2',
          count_date: '2026-11-30',
          items_json: JSON.stringify([
            { product_id: 1, actual_quantity: 10, item_note: '' },
            { product_id: 2, actual_quantity: 24, item_note: '' }
          ])
        }
      });
      assert.equal(staleRes.status, 302);
      const staleId = Number(staleRes.location.match(/\/inventory\/stocktakes\/(\d+)/)[1]);
      const staleRow = db.prepare('SELECT status, diff_items FROM inventory_stocktakes WHERE id = ?').get(staleId);
      assert.equal(staleRow.status, 'pending_admin');
      assert.equal(staleRow.diff_items, 1);
      const staleItem = db.prepare('SELECT book_quantity, actual_quantity, diff_quantity FROM inventory_stocktake_items WHERE stocktake_id = ? AND product_id = 1').get(staleId);
      assert.deepEqual(staleItem, { book_quantity: 12, actual_quantity: 10, diff_quantity: -2 });
      // 恢复测试数据库存
      db.prepare('UPDATE inventory SET quantity = 10 WHERE product_id = 1 AND warehouse_id = 2').run();
    });

    await check('8. 盘点后变动追踪与流水基线跳转准确', async () => {
      // 在 pendingAdminId（快照基线之后）发生一笔一车 S1 出库 -3
      const snap = db.prepare('SELECT snapshot_stock_tx_id FROM inventory_stocktakes WHERE id = ?').get(pendingAdminId);
      db.prepare('UPDATE inventory SET quantity = 7 WHERE product_id = 1 AND warehouse_id = 2').run();
      db.prepare("INSERT INTO stock_transactions (product_id, warehouse_id, change_qty, type, ref_type, ref_id, user_id) VALUES (1, 2, -3, 'sale_out', 'sales_order', 99, 2)").run();

      const detailJson = (await request(`/inventory/stocktakes/${pendingAdminId}`, { user: 1, json: true })).data;
      const s1 = detailJson.items.find(i => i.product_id === 1);
      assert.equal(s1.book_quantity, 10);
      assert.equal(s1.actual_quantity, 8);
      assert.equal(s1.diff_quantity, -2);
      assert.equal(s1.post_change, -3);
      assert.equal(s1.live_quantity, 7);
      assert.equal(detailJson.postLogsTotal, 1);

      const logRes = await request(`/stock-log?warehouse_id=2&after_tx_id=${snap.snapshot_stock_tx_id}`, { user: 1 });
      assert.equal(logRes.status, 200);
      assert.ok(logRes.text.includes('茅台飞天'));
      assert.ok(logRes.text.includes(`流水 #${snap.snapshot_stock_tx_id}`));

      // 验证去库存调整预填页带回参数
      const adjRes = await request('/inventory/adjust?warehouse_id=2&product_id=1&new_quantity=5&reason=盘点修正', { user: 1 });
      assert.equal(adjRes.status, 200);
      assert.ok(adjRes.text.includes('value="5"'));
    });

    await check('9. 成本保密红线与仓库/商品/用户外键删除拦截', async () => {
      // 操作员在表单、详情、列表、CSV、JSON 中绝不能出现成本/毛利/售价字段
      const pages = [
        await request('/inventory/stocktakes', { user: 2 }),
        await request('/inventory/stocktakes/new', { user: 2 }),
        await request(`/inventory/stocktakes/${pendingAdminId}`, { user: 2 }),
        await request(`/inventory/stocktakes/${pendingAdminId}/export`, { user: 2 }),
        await request(`/inventory/stocktakes/${pendingAdminId}`, { user: 2, json: true })
      ];
      for (const p of pages) {
        assert.equal(p.status, 200);
        for (const forbidden of ['cost_price', 'cost_price_pack', '毛利', '7200', '1200', '8994', '1499']) {
          assert.ok(!p.text.includes(forbidden), `operator response leaked "${forbidden}"`);
        }
      }
      // 操作员详情页也不下发管理员流水追溯块
      const opDetailJson = (await request(`/inventory/stocktakes/${pendingAdminId}`, { user: 2, json: true })).data;
      assert.equal(opDetailJson.postLogs.length, 0);

      // 仓库/商品/账号被盘点单引用时删除应返回 400 友好提示
      db.prepare('UPDATE inventory SET quantity = 0 WHERE warehouse_id = 3').run();
      const delWh = await request('/warehouses/3/delete', { user: 1, body: { _: '1' } });
      assert.equal(delWh.status, 400);
      assert.ok(delWh.text.includes('库存盘点'));

      const delProd = await request('/products/3/delete', { user: 1, body: { _: '1' } });
      assert.equal(delProd.status, 400);
      assert.ok(delProd.text.includes('库存盘点'));

      db.prepare('UPDATE warehouses SET operator_id = NULL WHERE id = 3').run();
      const delUser = await request('/users/3/delete', { user: 1, body: { _: '1' } });
      assert.equal(delUser.status, 400);
    });

    await check('10. 幂等凭证防重复提交（_request_key 重放返回原单）', async () => {
      const reqKey = randomUUID();
      const body = {
        _request_key: reqKey,
        warehouse_id: '2',
        count_date: '2026-11-30',
        items_json: JSON.stringify([
          { product_id: 1, actual_quantity: 7, item_note: '' },
          { product_id: 2, actual_quantity: 24, item_note: '' }
        ])
      };
      const first = await request('/inventory/stocktakes/new', { user: 2, body });
      const second = await request('/inventory/stocktakes/new', { user: 2, body });
      assert.equal(first.status, 302);
      assert.equal(second.status, 302);
      assert.equal(first.location, second.location);
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { runStocktakeTests };
if (require.main === module) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jxc-stocktake-platform-'));
  process.env.JXC_DATA_DIR = dir;
  let failures = 0;
  runStocktakeTests((passed, label) => {
    if (!passed) failures++;
    console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${label}`);
  }).catch(err => { console.error(err); failures++; }).finally(() => {
    require('../lib/platformDb').platformDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
    process.exitCode = failures ? 1 : 0;
  });
}
