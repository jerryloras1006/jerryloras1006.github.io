/* LORAS FUEL — app de choferes (PWA). Sin dependencias externas. */
(function () {
  'use strict';
  var CFG = window.LORAS_FUEL_CONFIG || {};
  var STANDALONE = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  var $ = function (id) { return document.getElementById(id); };
  var LS = window.localStorage;
  var state = { context: null, products: [], receipt: null, pump: null, syncing: false };

  // ------------------------------------------------------------ utilidades
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16); crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  function deviceId() {
    var d = LS.getItem('lf_device');
    if (!d) { d = uuid(); LS.setItem('lf_device', d); }
    return d;
  }
  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function kv(parent, k, v) { var d = el('div', { class: 'kv' }); d.appendChild(el('span', null, k)); d.appendChild(el('span', null, v)); parent.appendChild(d); }
  function fmtDate(iso) { if (!iso) return ''; var d = new Date(iso); return d.toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' }); }
  function localNowInput() { var d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); }
  function money(n, c) { return (Number(n) || 0).toFixed(2) + ' ' + (c || ''); }
  var STATUS_ES = { PENDING: 'Pendiente', APPROVED: 'Aprobada', REJECTED: 'Rechazada', QUEUED: 'Por enviar' };

  var msgTimer;
  function showMsg(text, kind) {
    var m = $('msg'); m.textContent = text; m.className = 'msg show ' + (kind || 'info');
    clearTimeout(msgTimer); msgTimer = setTimeout(function () { m.className = 'msg'; }, 7000);
    window.scrollTo(0, 0);
  }

  // ------------------------------------------------------------ sesión
  function token() {
    var t = LS.getItem('lf_token'), exp = LS.getItem('lf_exp');
    if (!t || !exp || new Date(exp) <= new Date()) return null;
    return t;
  }
  function saveSession(d, loginId) { LS.setItem('lf_login', loginId); LS.setItem('lf_token', d.token); LS.setItem('lf_exp', d.expiresAt); LS.setItem('lf_must', d.mustChangePin ? '1' : '0'); LS.setItem('lf_name', d.fullName || ''); }
  function clearSession() { ['lf_token', 'lf_exp', 'lf_must'].forEach(function (k) { LS.removeItem(k); }); }

  // ------------------------------------------------------------ API
  function api(action, payload) {
    if (!CFG.API_URL || CFG.API_URL.indexOf('PEGAR_AQUI') === 0) return Promise.reject({ code: 'CONFIG', message: 'Falta configurar la URL del servidor (config.js).' });
    var body = JSON.stringify({ action: action, token: token(), payload: payload || {}, meta: { deviceId: deviceId(), userAgent: navigator.userAgent, clientVersion: CFG.CLIENT_VERSION } });
    return fetch(CFG.API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: body, redirect: 'follow' })
      .then(function (r) { return r.json(); }, function () { throw { code: 'NETWORK', message: 'Sin conexión con el servidor.' }; })
      .then(function (res) {
        if (res.ok) return res.data;
        if (res.error && res.error.code === 'AUTH_REQUIRED') clearSession();
        if (res.error && res.error.code === 'MUST_CHANGE_PIN') LS.setItem('lf_must', '1');
        throw res.error || { code: 'SERVER_ERROR', message: 'Error del servidor.' };
      });
  }

  // ------------------------------------------------------------ cola offline (IndexedDB)
  var dbp = new Promise(function (resolve, reject) {
    var r = indexedDB.open('loras-fuel', 1);
    r.onupgradeneeded = function () { r.result.createObjectStore('queue', { keyPath: 'transactionId' }); };
    r.onsuccess = function () { resolve(r.result); };
    r.onerror = function () { reject(r.error); };
  });
  function qOp(mode, fn) {
    return dbp.then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction('queue', mode), st = tx.objectStore('queue'), out;
        var req = fn(st);
        if (req) req.onsuccess = function () { out = req.result; };
        tx.oncomplete = function () { resolve(out); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }
  var qAll = function () { return qOp('readonly', function (s) { return s.getAll(); }); };
  var qPut = function (item) { return qOp('readwrite', function (s) { return s.put(item); }); };
  var qDel = function (id) { return qOp('readwrite', function (s) { return s.delete(id); }); };

  function flushQueue() {
    if (state.syncing || !navigator.onLine || !token()) return Promise.resolve();
    state.syncing = true;
    return qAll().then(function (items) {
      items.sort(function (a, b) { return a.queuedAt < b.queuedAt ? -1 : 1; });
      var sent = 0;
      var chain = Promise.resolve(true);
      items.forEach(function (it) {
        chain = chain.then(function (cont) {
          if (!cont || it.error || it.loginId !== LS.getItem('lf_login')) return cont; // solo cargas del chofer con sesión
          return api('submitTransaction', it.payload).then(function () {
            sent++; return qDel(it.transactionId).then(function () { return true; });
          }, function (err) {
            if (err.code === 'NETWORK' || err.code === 'BUSY' || err.code === 'SERVER_ERROR') return false;
            if (err.code === 'AUTH_REQUIRED' || err.code === 'MUST_CHANGE_PIN') { route(); return false; }
            it.error = err.message || err.code; // validación: se queda en cola marcada para que el chofer la vea
            return qPut(it).then(function () { return true; });
          });
        });
      });
      return chain.then(function () { if (sent) showMsg(sent === 1 ? 'Carga enviada.' : sent + ' cargas enviadas.', 'ok'); });
    }).then(function () { state.syncing = false; renderQueue(); }, function () { state.syncing = false; renderQueue(); });
  }

  // ------------------------------------------------------------ fotos y GPS
  function compress(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () {
        var max = 1600, w = img.naturalWidth, h = img.naturalHeight, s = Math.min(1, max / Math.max(w, h));
        var c = document.createElement('canvas'); c.width = Math.round(w * s); c.height = Math.round(h * s);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.7));
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('img')); };
      img.src = url;
    });
  }
  function bindPhoto(inputId, prevId, key) {
    $(inputId).addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) return;
      compress(f).then(function (d) { state[key] = d; var p = $(prevId); p.src = d; p.classList.remove('hidden'); }, function () { showMsg('No se pudo leer la foto. Tómala otra vez.', 'err'); });
    });
  }
  function getGps() {
    return new Promise(function (resolve) {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition(function (p) { resolve({ lat: p.coords.latitude, lng: p.coords.longitude }); }, function () { resolve(null); }, { enableHighAccuracy: true, timeout: 8000, maximumAge: 120000 });
    });
  }

  // ------------------------------------------------------------ vistas
  var VIEWS = ['login', 'pin', 'home', 'new', 'list', 'detail', 'profile'];
  function show(v) {
    VIEWS.forEach(function (x) { $('v-' + x).classList.toggle('hidden', x !== v); });
    $('nav').classList.toggle('hidden', v === 'login' || v === 'pin');
    Array.prototype.forEach.call(document.querySelectorAll('nav button'), function (b) { b.classList.toggle('active', b.getAttribute('data-v') === v); });
    if (v === 'home') renderHome();
    if (v === 'new') prepareNew();
    if (v === 'list') renderList();
    if (v === 'profile') renderProfile();
  }
  function route() {
    if (!token()) return show('login');
    if (LS.getItem('lf_must') === '1') return show('pin');
    show('home');
  }

  function loadContext() {
    return api('getContext').then(function (c) { state.context = c; LS.setItem('lf_ctx', JSON.stringify(c)); return c; }, function (e) {
      var cached = LS.getItem('lf_ctx'); if (cached) state.context = JSON.parse(cached);
      if (e.code !== 'NETWORK') throw e;
      return state.context;
    });
  }

  function renderHome() {
    $('h-name').textContent = 'Hola, ' + (LS.getItem('lf_name') || '');
    var box = $('h-assign'); box.textContent = '';
    var c = state.context;
    if (!c) { box.appendChild(el('p', { class: 'muted' }, 'Cargando información de tu unidad…')); }
    else if (!c.assignment) { box.appendChild(el('p', { class: 'muted' }, 'No tienes unidad asignada. No puedes registrar cargas hasta que administración te asigne una.')); }
    else {
      var a = c.assignment;
      kv(box, 'Unidad', a.truck ? a.truck.unitNumber : '-');
      kv(box, 'Tarjeta', a.provider ? a.provider.name + (a.card && a.card.last4 ? ' ****' + a.card.last4 : '') : '-');
      if (a.truck && a.truck.lastOdometerMiles) kv(box, 'Último odómetro', a.truck.lastOdometerMiles + ' mi');
    }
    renderQueue();
  }

  function mine(items) { var me = LS.getItem('lf_login'); return items.filter(function (i) { return i.loginId === me; }); }
  function renderQueue() {
    qAll().then(mine).then(function (items) {
      var p = $('h-queue'); p.textContent = '';
      if (!items.length) { p.textContent = 'Ninguna.'; return; }
      items.forEach(function (it) {
        var d = el('div', { class: 'item' });
        var top = el('div', { class: 'top' });
        top.appendChild(el('span', null, (it.payload.stationName || '') + ' · ' + it.payload.entryQuantity + ' ' + it.payload.entryUnit));
        top.appendChild(el('span', { class: 'badge ' + (it.error ? 'REJECTED' : 'QUEUED') }, it.error ? 'Con error' : 'Por enviar'));
        d.appendChild(top);
        d.appendChild(el('div', { class: 'muted' }, fmtDate(it.payload.purchaseAt)));
        if (it.error) {
          d.appendChild(el('div', { class: 'muted' }, it.error));
          var b = el('button', { class: 'secondary small' }, 'Eliminar de la cola');
          b.onclick = function () { if (window.confirm('¿Eliminar esta carga? Tendrás que capturarla otra vez.')) qDel(it.transactionId).then(renderQueue); };
          d.appendChild(b);
        }
        p.appendChild(d);
      });
    });
  }

  // ------------------------------------------------------------ nueva carga
  function prepareNew() {
    var c = state.context;
    if (c && c.assignment && c.assignment.truck) $('n-truck').textContent = 'Unidad ' + c.assignment.truck.unitNumber + (c.assignment.truck.tankCapacityGallons ? ' · tanque ' + c.assignment.truck.tankCapacityGallons + ' gal' : '');
    else $('n-truck').textContent = 'Sin unidad asignada: la carga será rechazada si no tienes asignación.';
    if (!$('n-date').value) $('n-date').value = localNowInput();
    var pumpReq = c && c.settings && String(c.settings.PUMP_PHOTO_REQUIRED).toUpperCase() === 'TRUE';
    $('n-pump-label').textContent = 'Foto de la bomba' + (pumpReq ? ' (obligatoria)' : ' (opcional)');
  }

  function addProduct() {
    if (state.products.length >= 5) return showMsg('Máximo 5 productos.', 'err');
    var p = { productLineId: uuid() };
    state.products.push(p);
    var box = el('div', { class: 'product' });
    box.innerHTML = '<div class="row"><div><label>Producto</label><select data-f="productType"><option value="DEF">DEF</option><option value="OTHER">Otro</option></select></div>' +
      '<div><label>Importe</label><input data-f="amount" type="number" inputmode="decimal" step="0.01" min="0"></div></div>' +
      '<div data-desc class="hidden"><label>Descripción</label><input data-f="productDescription" maxlength="100"></div>' +
      '<div class="row"><div><label>Cantidad</label><input data-f="entryQuantity" type="number" inputmode="decimal" step="0.001" min="0"></div>' +
      '<div><label>Unidad</label><select data-f="entryUnit"><option value="GAL">Galones</option><option value="L">Litros</option></select></div></div>';
    var rm = el('button', { class: 'secondary small' }, 'Quitar');
    rm.onclick = function () { state.products = state.products.filter(function (x) { return x !== p; }); box.remove(); };
    box.appendChild(rm);
    box.querySelector('[data-f=productType]').addEventListener('change', function (e) { box.querySelector('[data-desc]').classList.toggle('hidden', e.target.value !== 'OTHER'); });
    p.box = box;
    $('n-products').appendChild(box);
  }

  function readProducts() {
    return state.products.map(function (p) {
      var g = function (f) { return p.box.querySelector('[data-f=' + f + ']').value; };
      return { productLineId: p.productLineId, productType: g('productType'), productDescription: g('productDescription').trim(), entryQuantity: parseFloat(g('entryQuantity')), entryUnit: g('entryUnit'), amount: parseFloat(g('amount')) };
    });
  }

  function resetNew() {
    ['n-station', 'n-address', 'n-city', 'n-state', 'n-qty', 'n-odo', 'n-diesel', 'n-total', 'n-comments', 'n-receipt', 'n-pump', 'n-date'].forEach(function (id) { $(id).value = ''; });
    $('n-full').checked = false;
    $('n-products').textContent = '';
    state.products = []; state.receipt = null; state.pump = null;
    $('n-receipt-prev').classList.add('hidden'); $('n-pump-prev').classList.add('hidden');
  }

  function saveNew() {
    var c = state.context || {};
    var dateVal = $('n-date').value;
    var purchaseAt = dateVal ? new Date(dateVal) : null;
    var products = readProducts();
    var p = {
      transactionId: uuid(), purchaseAt: purchaseAt ? purchaseAt.toISOString() : '', capturedAt: new Date().toISOString(),
      stationName: $('n-station').value.trim(), stationAddress: $('n-address').value.trim(), stationCity: $('n-city').value.trim(),
      stationState: $('n-state').value.trim().toUpperCase(), stationCountry: $('n-country').value,
      entryQuantity: parseFloat($('n-qty').value), entryUnit: $('n-unit').value, odometerMiles: Number($('n-odo').value),
      isFullTank: $('n-full').checked, dieselAmount: parseFloat($('n-diesel').value), ticketTotal: parseFloat($('n-total').value),
      currency: $('n-cur').value, receiptImage: state.receipt, pumpPhoto: state.pump, comments: $('n-comments').value.trim(), products: products
    };
    var err = null;
    var maxDays = c.settings ? parseFloat(c.settings.MAX_BACKDATE_DAYS) || 3 : 3;
    if (!purchaseAt || isNaN(purchaseAt)) err = 'Indica la fecha y hora del ticket.';
    else if (purchaseAt > new Date(Date.now() + 600000)) err = 'La fecha del ticket no puede ser futura.';
    else if (Date.now() - purchaseAt > maxDays * 86400000) err = 'El ticket tiene más de ' + maxDays + ' días. Entrégalo a administración.';
    else if (!p.stationName || !p.stationCity || !p.stationState) err = 'Completa estación, ciudad y estado.';
    else if (!(p.entryQuantity > 0)) err = 'Indica el diésel cargado.';
    else if (!(p.odometerMiles > 0) || Math.floor(p.odometerMiles) !== p.odometerMiles) err = 'Indica el odómetro en millas, sin decimales.';
    else if (!(p.dieselAmount > 0)) err = 'Indica el importe del diésel.';
    else if (!(p.ticketTotal >= p.dieselAmount)) err = 'El total del ticket no puede ser menor al importe del diésel.';
    else if (!p.receiptImage) err = 'Toma la foto del recibo.';
    else if (c.settings && String(c.settings.PUMP_PHOTO_REQUIRED).toUpperCase() === 'TRUE' && !p.pumpPhoto) err = 'Toma la foto de la bomba.';
    else {
      for (var i = 0; i < products.length; i++) {
        var pr = products[i];
        if (!(pr.entryQuantity > 0) || !(pr.amount >= 0)) { err = 'Producto ' + (i + 1) + ': completa cantidad e importe.'; break; }
        if (pr.productType === 'OTHER' && !pr.productDescription) { err = 'Producto ' + (i + 1) + ': describe el producto.'; break; }
      }
    }
    if (err) return showMsg(err, 'err');

    $('n-save').disabled = true;
    getGps().then(function (g) {
      if (g) { p.gpsLat = g.lat; p.gpsLng = g.lng; }
      return qPut({ transactionId: p.transactionId, loginId: LS.getItem('lf_login'), queuedAt: new Date().toISOString(), payload: p });
    }).then(function () {
      resetNew();
      showMsg(navigator.onLine ? 'Carga guardada. Enviando…' : 'Carga guardada en el teléfono. Se enviará cuando haya señal.', 'info');
      show('home');
      return flushQueue();
    }).catch(function () { showMsg('No se pudo guardar la carga en el teléfono.', 'err'); })
      .then(function () { $('n-save').disabled = false; });
  }

  // ------------------------------------------------------------ mis cargas y detalle
  function renderList() {
    var box = $('l-items'); box.textContent = '';
    box.appendChild(el('p', { class: 'muted' }, 'Cargando…'));
    Promise.all([qAll().then(mine), api('listMyTransactions').catch(function (e) { return { items: [], error: e }; })]).then(function (r) {
      box.textContent = '';
      var queued = r[0], server = r[1];
      if (server.error) box.appendChild(el('p', { class: 'muted' }, server.error.code === 'NETWORK' ? 'Sin señal: solo se muestran las cargas por enviar.' : server.error.message));
      var all = queued.map(function (q) { return { q: true, payload: q.payload, error: q.error }; }).concat(server.items.map(function (s) { return { s: s }; }));
      if (!all.length) box.appendChild(el('p', { class: 'muted' }, 'Aún no tienes cargas.'));
      all.forEach(function (x) {
        var d = el('div', { class: 'item' }), top = el('div', { class: 'top' });
        var src = x.q ? x.payload : x.s;
        var st = x.q ? 'QUEUED' : x.s.reviewStatus;
        top.appendChild(el('span', null, src.stationName + ' · ' + src.entryQuantity + ' ' + src.entryUnit));
        top.appendChild(el('span', { class: 'badge ' + st }, STATUS_ES[st] || st));
        d.appendChild(top);
        d.appendChild(el('div', { class: 'muted' }, fmtDate(src.purchaseAt) + ' · ' + money(src.dieselAmount, src.currency)));
        if (x.s && x.s.reviewStatus === 'REJECTED' && x.s.rejectionReason) d.appendChild(el('div', { class: 'muted' }, 'Motivo: ' + x.s.rejectionReason));
        if (x.s) { var b = el('button', { class: 'secondary small' }, 'Ver detalle'); b.onclick = function () { openDetail(x.s.transactionId); }; d.appendChild(b); }
        box.appendChild(d);
      });
    });
  }

  function openDetail(id) {
    show('detail');
    var box = $('d-body'); box.textContent = 'Cargando…';
    api('getTransaction', { transactionId: id }).then(function (t) {
      box.textContent = '';
      kv(box, 'Estatus', STATUS_ES[t.reviewStatus] || t.reviewStatus);
      if (t.rejectionReason) kv(box, 'Motivo', t.rejectionReason);
      kv(box, 'Fecha del ticket', fmtDate(t.purchaseAt));
      kv(box, 'Estación', t.stationName);
      kv(box, 'Lugar', t.stationCity + ', ' + t.stationState + ' (' + t.stationCountry + ')');
      kv(box, 'Diésel', t.entryQuantity + ' ' + t.entryUnit + ' (' + t.gallons.toFixed(3) + ' gal / ' + t.liters.toFixed(3) + ' L)');
      kv(box, 'Odómetro', t.odometerMiles + ' mi');
      kv(box, 'Tanque lleno', t.isFullTank ? 'Sí' : 'No');
      kv(box, 'Importe diésel', money(t.dieselAmount, t.currency));
      kv(box, 'Total ticket', money(t.ticketTotal, t.currency));
      (t.products || []).forEach(function (p) { kv(box, p.productType === 'DEF' ? 'DEF' : (p.productDescription || 'Otro'), p.entryQuantity + ' ' + p.entryUnit + ' · ' + money(p.amount, t.currency)); });
      kv(box, 'Foto del recibo', t.hasReceipt ? 'Recibida' : 'No');
      if (t.comments) kv(box, 'Comentarios', t.comments);
    }, function (e) { box.textContent = e.message || 'No se pudo cargar.'; });
  }

  function renderProfile() {
    var box = $('p-body'); box.textContent = '';
    var c = state.context;
    kv(box, 'Nombre', LS.getItem('lf_name') || '');
    if (c && c.user) { kv(box, 'Nº de empleado', c.user.employeeId); if (c.user.deviceTag) kv(box, 'Código de este teléfono', c.user.deviceTag); }
    kv(box, 'Sesión vence', fmtDate(LS.getItem('lf_exp')));
    $('p-ver').textContent = 'Versión ' + CFG.CLIENT_VERSION;
  }

  // ------------------------------------------------------------ eventos
  function doLogin() {
    var id = $('li-id').value.trim(), pin = $('li-pin').value.trim();
    if (!id || !/^\d{6}$/.test(pin)) return showMsg('Escribe tu número de empleado y tu PIN de 6 dígitos.', 'err');
    $('li-btn').disabled = true;
    api('login', { loginId: id, pin: pin }).then(function (d) {
      saveSession(d, id); $('li-pin').value = '';
      if (d.mustChangePin) { $('cp-cur').value = pin; return show('pin'); }
      return loadContext().then(function () { show('home'); flushQueue(); });
    }, function (e) {
      if (e.code === 'DEVICE_PENDING') { $('li-pin').value = ''; return showMsg(e.message, 'info'); }
      showMsg(e.message || 'No se pudo iniciar sesión.', 'err');
    })
      .then(function () { $('li-btn').disabled = false; });
  }

  function doChangePin() {
    var cur = $('cp-cur').value.trim(), n1 = $('cp-new').value.trim(), n2 = $('cp-new2').value.trim();
    if (!/^\d{6}$/.test(n1)) return showMsg('El PIN nuevo debe tener 6 dígitos.', 'err');
    if (n1 !== n2) return showMsg('Los PIN nuevos no coinciden.', 'err');
    $('cp-btn').disabled = true;
    api('changePin', { currentPin: cur, newPin: n1 }).then(function () {
      LS.setItem('lf_must', '0'); ['cp-cur', 'cp-new', 'cp-new2'].forEach(function (i) { $(i).value = ''; });
      showMsg('PIN actualizado.', 'ok');
      return loadContext().then(function () { show('home'); flushQueue(); });
    }, function (e) { showMsg(e.message || 'No se pudo cambiar el PIN.', 'err'); if (e.code === 'AUTH_REQUIRED') route(); })
      .then(function () { $('cp-btn').disabled = false; });
  }

  function init() {
    $('li-btn').onclick = doLogin;
    $('li-pin').addEventListener('keydown', function (e) { if (e.key === 'Enter') doLogin(); });
    $('cp-btn').onclick = doChangePin;
    $('h-new').onclick = function () { show('new'); };
    $('h-sync').onclick = function () { if (!navigator.onLine) return showMsg('Sin señal. Se enviará automáticamente al reconectar.', 'info'); flushQueue(); };
    $('n-addprod').onclick = addProduct;
    $('n-save').onclick = saveNew;
    $('n-cancel').onclick = function () { resetNew(); show('home'); };
    $('d-back').onclick = function () { show('list'); };
    $('p-pin').onclick = function () { show('pin'); };
    $('p-logout').onclick = function () {
      api('logout').catch(function () {}).then(function () { clearSession(); show('login'); });
    };
    Array.prototype.forEach.call(document.querySelectorAll('nav button'), function (b) { b.onclick = function () { show(b.getAttribute('data-v')); }; });
    bindPhoto('n-receipt', 'n-receipt-prev', 'receipt');
    bindPhoto('n-pump', 'n-pump-prev', 'pump');

    function net() { var on = navigator.onLine; $('net').textContent = on ? 'En línea' : 'Sin señal'; $('net').classList.toggle('off', !on); if (on) flushQueue(); }
    window.addEventListener('online', net); window.addEventListener('offline', net); net();

    var cached = LS.getItem('lf_ctx'); if (cached) { try { state.context = JSON.parse(cached); } catch (e) { /* ignorar */ } }
    if (!STANDALONE) $('li-install').classList.remove('hidden');
    route();
    if (token() && LS.getItem('lf_must') !== '1') loadContext().then(function () { if (!$('v-home').classList.contains('hidden')) renderHome(); }, function (e) { if (e.code === 'AUTH_REQUIRED' || e.code === 'MUST_CHANGE_PIN') route(); });

    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () {});
  }

  document.addEventListener('DOMContentLoaded', init);
})();
