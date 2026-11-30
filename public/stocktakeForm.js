document.addEventListener('DOMContentLoaded', () => {
  const boot = window.__STOCKTAKE_BOOT__;
  if (!boot) return;

  const whSelect = document.getElementById('stocktakeWarehouseSelect');
  const dateInput = document.getElementById('stocktakeDateInput');
  const hiddenDate = document.getElementById('stocktakeHiddenDate');
  const form = document.getElementById('stocktakeForm');
  const itemsJsonInput = document.getElementById('stocktakeItemsJson');
  const itemsListEl = document.getElementById('stocktakeItemsList');
  const searchInput = document.getElementById('stocktakeSearch');
  const onlyDiffCheckbox = document.getElementById('stocktakeOnlyDiff');
  const resetAllBtn = document.getElementById('stocktakeResetAllBtn');
  const filterStatsEl = document.getElementById('stocktakeFilterStats');
  const zeroFilterInput = document.getElementById('zeroProductFilter');
  const zeroSelect = document.getElementById('zeroProductSelect');
  const addZeroBtn = document.getElementById('addZeroProductBtn');
  const zeroCard = document.getElementById('stocktakeAddZeroCard');
  const summaryCountEl = document.getElementById('stocktakeSummaryCount');
  const summaryHintEl = document.getElementById('stocktakeSummaryHint');

  const items = (boot.currentItems || []).map(item => ({
    product_id: Number(item.product_id),
    sku: item.sku || '',
    name: item.name || '',
    spec: item.spec || '',
    unit: item.unit || '件',
    pack_unit: item.pack_unit || '',
    pack_size: Number(item.pack_size || 1),
    book_quantity: Number(item.book_quantity || 0),
    actual_quantity: Number(item.book_quantity || 0),
    item_note: '',
    is_added_zero: false,
    note_open: false
  }));

  const zeroPool = (boot.zeroProducts || []).map(item => ({
    product_id: Number(item.product_id),
    sku: item.sku || '',
    name: item.name || '',
    spec: item.spec || '',
    unit: item.unit || '件',
    pack_unit: item.pack_unit || '',
    pack_size: Number(item.pack_size || 1)
  }));

  function formatQty(qty, item) {
    const q = Number(qty || 0);
    const u = item.unit || '件';
    const ps = item.pack_size;
    if (item.pack_unit && ps > 1 && q > 0) {
      const packs = Math.floor(q / ps);
      const rem = q % ps;
      if (packs > 0) {
        return `${q} ${u} (${packs}${item.pack_unit}${rem > 0 ? '余' + rem + u : ''})`;
      }
    }
    return `${q} ${u}`;
  }

  function formatSignedDiff(diff, item) {
    if (diff === 0) return '一致';
    const sign = diff > 0 ? '+' : '-';
    const abs = Math.abs(diff);
    const u = item.unit || '件';
    const ps = item.pack_size;
    const prefix = diff > 0 ? '盘盈 ' : '盘亏 ';
    if (item.pack_unit && ps > 1 && abs >= ps) {
      const packs = Math.floor(abs / ps);
      const rem = abs % ps;
      return `${prefix}${sign}${abs} ${u} (${sign}${packs}${item.pack_unit}${rem > 0 ? '余' + rem + u : ''})`;
    }
    return `${prefix}${sign}${abs} ${u}`;
  }

  function syncHiddenPayload() {
    if (hiddenDate && dateInput) {
      hiddenDate.value = dateInput.value;
    }
    const payload = items.map(it => ({
      product_id: it.product_id,
      actual_quantity: it.actual_quantity,
      item_note: it.item_note || ''
    }));
    itemsJsonInput.value = JSON.stringify(payload);
    updateSummary();
  }

  function updateSummary() {
    const total = items.length;
    const diffCount = items.filter(it => it.actual_quantity !== it.book_quantity).length;
    summaryCountEl.textContent = `共 ${total} 项 · 差异 ${diffCount} 项`;
    if (diffCount === 0) {
      summaryHintEl.textContent = '账实一致，提交即自动认可并锁定快照';
    } else if (boot.isAdmin) {
      summaryHintEl.textContent = boot.warehouseHasOperator
        ? '存在差异，提交后需对应操作员确认'
        : '无归属操作员，提交后将直接锁定快照';
    } else {
      summaryHintEl.textContent = '存在差异，提交后需管理员确认';
    }
  }

  function refreshZeroSelect() {
    if (!zeroSelect || !zeroCard) return;
    const activeIds = new Set(items.map(it => it.product_id));
    const keyword = (zeroFilterInput ? zeroFilterInput.value : '').trim().toLowerCase();
    const available = zeroPool.filter(p => !activeIds.has(p.product_id));
    const filtered = keyword
      ? available.filter(p => `${p.name} ${p.sku} ${p.spec}`.toLowerCase().includes(keyword))
      : available;

    zeroSelect.replaceChildren();
    if (available.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无可补加的 0 库存商品';
      zeroSelect.appendChild(opt);
      zeroSelect.disabled = true;
      if (addZeroBtn) addZeroBtn.disabled = true;
      return;
    }

    zeroSelect.disabled = false;
    if (addZeroBtn) addZeroBtn.disabled = filtered.length === 0;

    if (filtered.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '没有匹配的 0 库存商品';
      zeroSelect.appendChild(opt);
      return;
    }

    for (const p of filtered.slice(0, 100)) {
      const opt = document.createElement('option');
      opt.value = String(p.product_id);
      opt.textContent = `${p.name}${p.spec ? '（' + p.spec + '）' : ''}${p.sku ? ' · ' + p.sku : ''} [${p.unit}]`;
      zeroSelect.appendChild(opt);
    }
  }

  function applyFiltersToCards() {
    const query = (searchInput ? searchInput.value : '').trim().toLowerCase();
    const onlyDiff = Boolean(onlyDiffCheckbox && onlyDiffCheckbox.checked);
    let shown = 0;

    for (const card of itemsListEl.querySelectorAll('.stocktake-item-card')) {
      const pid = Number(card.dataset.productId);
      const item = items.find(it => it.product_id === pid);
      if (!item) continue;
      const matchesSearch = !query || `${item.name} ${item.sku} ${item.spec}`.toLowerCase().includes(query);
      const matchesDiff = !onlyDiff || item.actual_quantity !== item.book_quantity;
      const visible = matchesSearch && matchesDiff;
      card.hidden = !visible;
      if (visible) shown++;
    }

    if (filterStatsEl) {
      if (items.length === 0) {
        filterStatsEl.textContent = '该仓库当前账面库存全部为 0，可直接提交空盘点快照或下方补加商品。';
      } else {
        filterStatsEl.textContent = `当前显示 ${shown} / ${items.length} 项`;
      }
    }
  }

  function updateCardVisual(card, item) {
    const diff = item.actual_quantity - item.book_quantity;
    const badge = card.querySelector('.stocktake-diff-badge');
    const resetBtn = card.querySelector('.stocktake-item-reset');
    const totalHint = card.querySelector('.stocktake-actual-total');
    const noteWrap = card.querySelector('.stocktake-item-note-wrap');

    card.classList.toggle('is-diff', diff !== 0);
    badge.className = 'stocktake-diff-badge ' + (diff === 0 ? 'diff-zero' : (diff > 0 ? 'diff-plus' : 'diff-minus'));
    badge.textContent = formatSignedDiff(diff, item);

    if (resetBtn) {
      resetBtn.hidden = diff === 0;
    }
    if (totalHint) {
      totalHint.textContent = `实盘合计：${item.actual_quantity} ${item.unit}`;
    }
    if (noteWrap) {
      noteWrap.hidden = diff === 0 && !item.note_open && !item.item_note;
    }
  }

  function buildItemCard(item) {
    const card = document.createElement('div');
    card.className = 'card stocktake-item-card';
    card.dataset.productId = String(item.product_id);

    const head = document.createElement('div');
    head.className = 'stocktake-item-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'stocktake-item-title-wrap';
    const title = document.createElement('strong');
    title.className = 'stocktake-item-name';
    title.textContent = item.name;
    titleWrap.appendChild(title);

    const sub = document.createElement('div');
    sub.className = 'muted stocktake-item-sub';
    const subParts = [item.spec || '常规规格'];
    if (item.sku) subParts.push(item.sku);
    if (item.is_added_zero) subParts.push('补加0库存');
    sub.textContent = subParts.join(' · ');
    titleWrap.appendChild(sub);

    const badge = document.createElement('span');
    badge.className = 'stocktake-diff-badge diff-zero';

    head.appendChild(titleWrap);
    head.appendChild(badge);
    card.appendChild(head);

    const body = document.createElement('div');
    body.className = 'stocktake-item-body';

    const bookBox = document.createElement('div');
    bookBox.className = 'stocktake-book-box';
    const bookLabel = document.createElement('small');
    bookLabel.className = 'muted';
    bookLabel.textContent = '系统账面';
    const bookVal = document.createElement('div');
    bookVal.className = 'stocktake-book-val';
    bookVal.textContent = formatQty(item.book_quantity, item);
    bookBox.appendChild(bookLabel);
    bookBox.appendChild(bookVal);
    body.appendChild(bookBox);

    const actualBox = document.createElement('div');
    actualBox.className = 'stocktake-actual-box';
    const actualLabel = document.createElement('small');
    actualLabel.className = 'muted';
    actualLabel.textContent = '实盘数量';
    actualBox.appendChild(actualLabel);

    const hasPack = Boolean(item.pack_unit && item.pack_size > 1);
    if (hasPack) {
      const packRow = document.createElement('div');
      packRow.className = 'stocktake-pack-inputs';

      const packInput = document.createElement('input');
      packInput.type = 'number';
      packInput.inputMode = 'numeric';
      packInput.min = '0';
      packInput.step = '1';
      packInput.className = 'st-pack-input';
      packInput.setAttribute('aria-label', `${item.name} 实盘${item.pack_unit}数`);
      packInput.value = String(Math.floor(item.actual_quantity / item.pack_size));

      const packUnitSpan = document.createElement('span');
      packUnitSpan.className = 'stocktake-unit-label';
      packUnitSpan.textContent = item.pack_unit;

      const remInput = document.createElement('input');
      remInput.type = 'number';
      remInput.inputMode = 'numeric';
      remInput.min = '0';
      remInput.step = '1';
      remInput.className = 'st-rem-input';
      remInput.setAttribute('aria-label', `${item.name} 实盘散${item.unit}数`);
      remInput.value = String(item.actual_quantity % item.pack_size);

      const remUnitSpan = document.createElement('span');
      remUnitSpan.className = 'stocktake-unit-label';
      remUnitSpan.textContent = item.unit;

      const syncFromPackInputs = () => {
        const pVal = packInput.value.trim() === '' ? 0 : Number(packInput.value);
        const rVal = remInput.value.trim() === '' ? 0 : Number(remInput.value);
        if (!Number.isInteger(pVal) || pVal < 0 || !Number.isInteger(rVal) || rVal < 0) return;
        item.actual_quantity = pVal * item.pack_size + rVal;
        updateCardVisual(card, item);
        syncHiddenPayload();
        applyFiltersToCards();
      };

      packInput.addEventListener('input', syncFromPackInputs);
      remInput.addEventListener('input', syncFromPackInputs);

      packRow.appendChild(packInput);
      packRow.appendChild(packUnitSpan);
      packRow.appendChild(remInput);
      packRow.appendChild(remUnitSpan);
      actualBox.appendChild(packRow);

      const totalHint = document.createElement('div');
      totalHint.className = 'muted stocktake-actual-total';
      actualBox.appendChild(totalHint);
    } else {
      const qtyRow = document.createElement('div');
      qtyRow.className = 'stocktake-qty-stepper';

      const minusBtn = document.createElement('button');
      minusBtn.type = 'button';
      minusBtn.className = 'btn btn-secondary btn-sm st-step-btn';
      minusBtn.textContent = '−';
      minusBtn.setAttribute('aria-label', `减少 ${item.name} 数量`);

      const qtyInput = document.createElement('input');
      qtyInput.type = 'number';
      qtyInput.inputMode = 'numeric';
      qtyInput.min = '0';
      qtyInput.step = '1';
      qtyInput.className = 'st-qty-input';
      qtyInput.setAttribute('aria-label', `${item.name} 实盘${item.unit}数`);
      qtyInput.value = String(item.actual_quantity);

      const plusBtn = document.createElement('button');
      plusBtn.type = 'button';
      plusBtn.className = 'btn btn-secondary btn-sm st-step-btn';
      plusBtn.textContent = '+';
      plusBtn.setAttribute('aria-label', `增加 ${item.name} 数量`);

      const unitSpan = document.createElement('span');
      unitSpan.className = 'stocktake-unit-label';
      unitSpan.textContent = item.unit;

      const setSingleQty = (nextVal) => {
        const clean = Math.max(0, nextVal);
        item.actual_quantity = clean;
        qtyInput.value = String(clean);
        updateCardVisual(card, item);
        syncHiddenPayload();
        applyFiltersToCards();
      };

      minusBtn.addEventListener('click', () => setSingleQty(item.actual_quantity - 1));
      plusBtn.addEventListener('click', () => setSingleQty(item.actual_quantity + 1));
      qtyInput.addEventListener('input', () => {
        const val = qtyInput.value.trim() === '' ? 0 : Number(qtyInput.value);
        if (!Number.isInteger(val) || val < 0) return;
        item.actual_quantity = val;
        updateCardVisual(card, item);
        syncHiddenPayload();
        applyFiltersToCards();
      });

      qtyRow.appendChild(minusBtn);
      qtyRow.appendChild(qtyInput);
      qtyRow.appendChild(plusBtn);
      qtyRow.appendChild(unitSpan);
      actualBox.appendChild(qtyRow);
    }

    body.appendChild(actualBox);
    card.appendChild(body);

    const actions = document.createElement('div');
    actions.className = 'stocktake-item-actions';

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn btn-secondary btn-sm stocktake-item-reset';
    resetBtn.textContent = '恢复账面';
    resetBtn.addEventListener('click', () => {
      item.actual_quantity = item.book_quantity;
      if (hasPack) {
        card.querySelector('.st-pack-input').value = String(Math.floor(item.book_quantity / item.pack_size));
        card.querySelector('.st-rem-input').value = String(item.book_quantity % item.pack_size);
      } else {
        card.querySelector('.st-qty-input').value = String(item.book_quantity);
      }
      updateCardVisual(card, item);
      syncHiddenPayload();
      applyFiltersToCards();
    });

    const noteToggleBtn = document.createElement('button');
    noteToggleBtn.type = 'button';
    noteToggleBtn.className = 'stocktake-note-toggle';
    noteToggleBtn.textContent = '备注';
    noteToggleBtn.addEventListener('click', () => {
      item.note_open = !item.note_open;
      updateCardVisual(card, item);
      if (item.note_open) {
        card.querySelector('.st-item-note-input')?.focus();
      }
    });

    actions.appendChild(resetBtn);
    actions.appendChild(noteToggleBtn);
    if (item.is_added_zero) {
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'stocktake-note-toggle is-danger';
      removeBtn.textContent = '移除';
      removeBtn.addEventListener('click', () => {
        const idx = items.findIndex(it => it.product_id === item.product_id);
        if (idx >= 0) items.splice(idx, 1);
        card.remove();
        refreshZeroSelect();
        syncHiddenPayload();
        applyFiltersToCards();
      });
      actions.appendChild(removeBtn);
    }
    card.appendChild(actions);

    const noteWrap = document.createElement('div');
    noteWrap.className = 'stocktake-item-note-wrap';
    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.maxLength = 100;
    noteInput.className = 'st-item-note-input';
    noteInput.placeholder = '差异原因或备注（可选，例如：破损2瓶 / 车上少1箱）';
    noteInput.value = item.item_note;
    noteInput.addEventListener('input', () => {
      item.item_note = noteInput.value;
      syncHiddenPayload();
    });
    noteWrap.appendChild(noteInput);
    card.appendChild(noteWrap);

    updateCardVisual(card, item);
    return card;
  }

  function renderAllCards() {
    itemsListEl.replaceChildren();
    for (const item of items) {
      itemsListEl.appendChild(buildItemCard(item));
    }
    refreshZeroSelect();
    syncHiddenPayload();
    applyFiltersToCards();
  }

  if (whSelect) {
    whSelect.addEventListener('change', () => {
      if (!whSelect.value) return;
      const params = new URLSearchParams({ warehouse_id: whSelect.value });
      if (dateInput && dateInput.value) params.set('count_date', dateInput.value);
      window.location.href = '/inventory/stocktakes/new?' + params.toString();
    });
  }

  if (dateInput && hiddenDate) {
    dateInput.addEventListener('change', () => {
      hiddenDate.value = dateInput.value;
    });
  }

  if (searchInput) searchInput.addEventListener('input', applyFiltersToCards);
  if (onlyDiffCheckbox) onlyDiffCheckbox.addEventListener('change', applyFiltersToCards);
  if (zeroFilterInput) zeroFilterInput.addEventListener('input', refreshZeroSelect);

  if (resetAllBtn) {
    resetAllBtn.addEventListener('click', () => {
      const hasDiff = items.some(it => it.actual_quantity !== it.book_quantity);
      if (hasDiff && !window.confirm('确认将所有商品实盘数量恢复为系统账面数量？')) return;
      for (const it of items) {
        it.actual_quantity = it.book_quantity;
      }
      renderAllCards();
    });
  }

  if (addZeroBtn && zeroSelect) {
    addZeroBtn.addEventListener('click', () => {
      const pid = Number(zeroSelect.value);
      if (!pid) return;
      const found = zeroPool.find(p => p.product_id === pid);
      if (!found || items.some(it => it.product_id === pid)) return;
      const added = {
        ...found,
        book_quantity: 0,
        actual_quantity: 0,
        item_note: '',
        is_added_zero: true,
        note_open: false
      };
      items.push(added);
      const card = buildItemCard(added);
      itemsListEl.appendChild(card);
      refreshZeroSelect();
      syncHiddenPayload();
      applyFiltersToCards();
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const firstInput = card.querySelector('input[type="number"]');
      if (firstInput) firstInput.focus();
    });
  }

  if (form) {
    // 使用 capture 阶段先校验并同步 payload，避免 csrf.js 先把提交按钮置为 disabled
    form.addEventListener('submit', (event) => {
      if (dateInput && !dateInput.value) {
        event.preventDefault();
        window.alert('请选择盘点日期');
        dateInput.focus();
        return;
      }
      for (const card of itemsListEl.querySelectorAll('.stocktake-item-card')) {
        for (const numInput of card.querySelectorAll('input[type="number"]')) {
          const raw = numInput.value.trim();
          const num = raw === '' ? 0 : Number(raw);
          if (!Number.isInteger(num) || num < 0) {
            event.preventDefault();
            window.alert('实盘数量必须是非负整数，请检查输入');
            numInput.focus();
            return;
          }
        }
      }
      syncHiddenPayload();
    }, true);
  }

  renderAllCards();
});
