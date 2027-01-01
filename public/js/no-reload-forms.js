/* Save tanpa reload — klien global GobesNet Billing.
   Mencegat form POST save/tambah/edit/hapus, mengirim FormData
   utuh (checkbox tidak dicentang tetap tidak terkirim, file
   ikut), tombol terkunci, toast hasil, lalu nilai/tabel terbaru
   diambil dari halaman server yang sama tanpa memindahkan
   scroll/tab/pencarian/filter. Form yang sudah ditangani JS
   halaman (preventDefault lebih dulu) dan tindakan wajib
   reload/restart/navigasi tidak diganggu. */
(function () {
  'use strict';
  if (window.__gobesNoReloadForms) return;
  window.__gobesNoReloadForms = true;

  var RELOAD_REQUIRED = [
    /\/backup\/(?:restore|upload-restore)(?:\/|$)/i,
    /\/admin\/update(?:\/|$)/i,
    /\/radius\/restart(?:\/|$)/i,
    /\/whatsapp\/reset(?:\/|$)/i,
    /\/(?:login|logout|register)(?:\/|$)/i,
    /login-otp/i,
    /\/payment(?:\/|$)/i,
    /topup/i,
    /\/qris(?:\/|$)/i,
    /pay-invoice/i,
    /sell-voucher/i,
  /create-payment/i,
  /proof/i,
  /check-billing/i,
  /voucher\/forgot/i,
  /^\/isolated$/i,
  /reconnect/i,
  /\/pay(?:\/|$)/i,
  /qris-(?:assign|clear)/i,
  /collector-payments/i,
  /payment-request/i,
  /unpay/i,
  /\/(?:paid|bulk-paid|approve|bulk-approve)(?:\/|$)/i,
  /whatsapp\/broadcast/i,
    /\/(?:print|cetak|export|download)(?:\/|$)/i,
    /\/api\//i
  ];

  function pathnameOf(raw) {
    try { return new URL(String(raw || ''), window.location.href).pathname; }
    catch (e) { return String(raw || '').split('?')[0]; }
  }
  function isReloadRequired(action) {
    var p = pathnameOf(action);
    return RELOAD_REQUIRED.some(function (re) { return re.test(p); });
  }
  function fieldChanged(form, name) {
    var el = form.querySelector('[name="' + name + '"]');
    return Boolean(el && String(el.value || '') !== String(el.defaultValue || ''));
  }
  function shouldHandle(form, submitter) {
    if (!form || String(form.method || 'get').toLowerCase() !== 'post') return false;
    if (form.dataset.noReload === 'off' || form.dataset.reloadRequired === '1') return false;
    if (form.target && form.target !== '_self') return false;
    if (submitter && submitter.formTarget && submitter.formTarget !== '_self') return false;
    var action = (submitter && submitter.formAction) || form.action || window.location.href;
    if (isReloadRequired(action)) return false;
    /* Ganti username/password admin atau port server: sesi/
       layanan berubah, reload jujur tetap dipakai. */
    if (pathnameOf(action) === '/admin/settings' &&
        (fieldChanged(form, 'admin_username') ||
         fieldChanged(form, 'admin_password') ||
         fieldChanged(form, 'server_port'))) return false;
    return true;
  }

  function toast(message, type) {
    var box = document.getElementById('gobes-save-toasts');
    if (!box) {
      box = document.createElement('div');
      box.id = 'gobes-save-toasts';
      box.setAttribute('aria-live', 'polite');
      box.style.cssText = 'position:fixed;z-index:2147483005;right:16px;bottom:calc(16px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:8px;max-width:min(420px,calc(100vw - 32px))';
      document.body.appendChild(box);
    }
    var ok = !/error|danger|gagal/i.test(String(type || ''));
    var warn = /warn/i.test(String(type || ''));
    var el = document.createElement('div');
    el.setAttribute('role', ok ? 'status' : 'alert');
    el.style.cssText = 'display:flex;gap:10px;align-items:flex-start;padding:12px 14px;border-radius:12px;' +
      'background:' + (ok ? (warn ? '#713f12' : '#14532d') : '#7f1d1d') + ';color:#fff;' +
      'font:600 14px/1.45 system-ui,sans-serif;box-shadow:0 14px 36px rgba(0,0,0,.35)';
    var text = document.createElement('span');
    text.style.flex = '1';
    text.textContent = message || (ok ? 'Tersimpan.' : 'Gagal menyimpan.');
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Tutup pemberitahuan');
    close.style.cssText = 'background:none;border:0;color:#fff;font-size:20px;line-height:1;cursor:pointer;padding:0 2px';
    close.addEventListener('click', function () { el.remove(); });
    el.appendChild(text);
    el.appendChild(close);
    box.appendChild(el);
    while (box.children.length > 3) box.firstChild.remove();
    setTimeout(function () { if (el.parentNode) el.remove(); }, ok ? 6000 : 12000);
    return el;
  }

  function captureState() {
    var searches = [];
    document.querySelectorAll('input[type="search"],input[name="search"],input[name="q"],input[id*="search" i],input[id*="filter" i]').forEach(function (el) {
      searches.push({ id: el.id || '', name: el.name || '', value: el.value });
    });
    var scroller = document.querySelector('.mw,.page,main');
    return { x: window.scrollX || 0, y: window.scrollY || 0,
      scroller: scroller, scrollerY: scroller ? scroller.scrollTop : 0,
      searches: searches };
  }
  function restoreState(state) {
    if (!state) return;
    state.searches.forEach(function (s) {
      var el = (s.id && document.getElementById(s.id)) ||
        (s.name && document.querySelector('input[name="' + s.name + '"]'));
      if (el && el.value !== s.value) {
        el.value = s.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (el && s.value) {
        /* Tabel baru dari server belum tersaring pencarian klien. */
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    if (Math.abs((window.scrollY || 0) - state.y) > 2) {
      window.scrollTo(state.x, state.y);
    }
    if (state.scroller && Math.abs(state.scroller.scrollTop - state.scrollerY) > 2) {
      state.scroller.scrollTop = state.scrollerY;
    }
  }

  function syncControl(cur, fresh) {
    if (!cur || !fresh) return;
    var type = String(cur.type || '').toLowerCase();
    if (type === 'file') return;
    if (type === 'checkbox' || type === 'radio') {
      cur.checked = fresh.checked;
      cur.defaultChecked = fresh.checked;
      return;
    }
    if (cur.tagName === 'SELECT') {
      var freshValues = Array.prototype.map.call(fresh.selectedOptions || [], function (o) { return o.value; });
      Array.prototype.forEach.call(cur.options, function (o) {
        o.selected = freshValues.indexOf(o.value) >= 0;
        o.defaultSelected = o.selected;
      });
      return;
    }
    /* Password tidak ditimpa dari halaman segar; yang diketik
       admin tetap, default diperbarui agar deteksi berubah benar. */
    if (type === 'hidden' && !fresh.value && cur.value) return;
    if (type !== 'password') cur.value = fresh.value;
    cur.defaultValue = fresh.value;
  }
  function syncFormFields(form, freshDoc) {
    if (!form || !freshDoc) return;
    var freshForm = null;
    if (form.id) freshForm = freshDoc.getElementById(form.id);
    if (!freshForm) {
      var actionPath = pathnameOf(form.action);
      var mine = Array.prototype.filter.call(document.forms, function (f) {
        return pathnameOf(f.action) === actionPath;
      });
      var theirs = Array.prototype.filter.call(freshDoc.forms, function (f) {
        return pathnameOf(f.action) === actionPath;
      });
      freshForm = theirs[mine.indexOf(form)] || theirs[0] || null;
    }
    if (!freshForm) return;
    var counters = {};
    Array.prototype.forEach.call(form.elements, function (cur) {
      if (!cur.name) return;
      var idx = counters[cur.name] || 0;
      counters[cur.name] = idx + 1;
      var candidates = freshForm.querySelectorAll('[name="' + CSS.escape(cur.name) + '"]');
      syncControl(cur, candidates[idx] || candidates[0]);
    });
  }
  function applyValues(form, values) {
    if (!form || !values || typeof values !== 'object') return;
    Object.keys(values).forEach(function (name) {
      form.querySelectorAll('[name="' + CSS.escape(name) + '"]').forEach(function (el) {
        var type = String(el.type || '').toLowerCase();
        if (type === 'checkbox' || type === 'radio') {
          el.checked = Boolean(values[name]);
          el.defaultChecked = el.checked;
        } else if (type !== 'file' && type !== 'password') {
          el.value = values[name] == null ? '' : String(values[name]);
          el.defaultValue = el.value;
        }
      });
    });
  }
  function outermost(elements) {
    return elements.filter(function (el) {
      return !elements.some(function (other) { return other !== el && other.contains(el); });
    });
  }
  function refreshRegions(freshDoc, form) {
    var selector = '[data-no-reload-refresh],.table-wrap,.table-responsive,table,.tc-messages,.chat-messages,#tcMessages,#msgs';
    var mine = outermost(Array.prototype.slice.call(document.querySelectorAll(selector)))
      .filter(function (el) {
        if (el.closest('form')) return false;
        /* Wilayah refresh besar berisi form setting tidak diganti
           (scroll/isian/listener utuh); tabel berisi form hapus
           inline justru wajib diganti agar baris terbaru tampil. */
        if (form && el.contains(form) &&
            el.hasAttribute('data-no-reload-refresh')) return false;
        return true;
      });
    var theirs = outermost(Array.prototype.slice.call(freshDoc.querySelectorAll(selector)));
    mine.forEach(function (el, i) {
      var fresh = (el.id && freshDoc.getElementById(el.id)) || theirs[i];
      if (!fresh || fresh.tagName !== el.tagName) return;
      var myBody = el.tagName === 'TABLE' ? el.querySelector('tbody') : el.querySelector('table tbody');
      var freshBody = fresh.tagName === 'TABLE' ? fresh.querySelector('tbody') : fresh.querySelector('table tbody');
      if (myBody && freshBody && !el.hasAttribute('data-no-reload-refresh')) {
        /* Node tbody dipertahankan: pager/filter gobes-ui yang
           mengamati tbody yang sama menerapkan ulang halamannya. */
        myBody.innerHTML = freshBody.innerHTML;
      } else {
        el.innerHTML = fresh.innerHTML;
      }
    });
    /* Angka ringkasan/status ber-id diperbarui di tempat. */
    document.querySelectorAll('[id]').forEach(function (el) {
      if (!/(stat|summary|count|total|badge|status|balance|saldo|omzet)/i.test(el.id)) return;
      if (/^(INPUT|SELECT|TEXTAREA|FORM|SCRIPT|STYLE)$/.test(el.tagName)) return;
      if (el.querySelector('form,canvas,table') || (form && el.contains(form))) return;
      if (el.children.length > 3) return;
      var fresh = freshDoc.getElementById(el.id);
      if (fresh && fresh.tagName === el.tagName && !fresh.querySelector('form')) {
        el.innerHTML = fresh.innerHTML;
      }
    });
    /* Pratinjau gambar (logo/QRIS) mengikuti server terbaru. */
    var freshImgs = freshDoc.querySelectorAll('img');
    document.querySelectorAll('img').forEach(function (img, i) {
      var fresh = (img.id && freshDoc.getElementById(img.id)) || freshImgs[i];
      if (fresh && fresh.getAttribute('src') &&
          (img.alt === fresh.alt || img.id)) {
        var src = fresh.getAttribute('src');
        if (img.getAttribute('src') !== src) img.src = src;
      }
    });
  }
  function refreshFrom(url, form, state) {
    var target;
    try { target = new URL(url || window.location.href, window.location.href); }
    catch (e) { return Promise.resolve(false); }
    if (target.origin !== window.location.origin) return Promise.resolve(false);
    /* Selalu halaman saat ini dengan query-nya: filter/pencarian/
       halaman yang sedang aktif tidak hilang oleh redirect
       server yang biasanya tanpa query. */
    target = new URL(window.location.href);
    return fetch(target.href, {
      credentials: 'same-origin',
      headers: { 'X-Gobes-Refresh': '1' }
    }).then(function (res) {
      if (!res.ok) return false;
      return res.text().then(function (html) {
        var freshDoc = new DOMParser().parseFromString(html, 'text/html');
        syncFormFields(form, freshDoc);
        refreshRegions(freshDoc, form);
        restoreState(state);
        return true;
      });
    }).catch(function () { return false; });
  }

  function closeModal(form) {
    var modal = form.closest('.mo,.modal,.modal-wrapper,.ap-modal,[role="dialog"]');
    if (!modal) return;
    if (window.bootstrap && window.bootstrap.Modal) {
      var inst = window.bootstrap.Modal.getInstance(modal);
      if (inst) { inst.hide(); return; }
    }
    /* Tombol tutup asli agar cleanup halaman ikut jalan
       (reset peta, hapus reveal password, reset form). */
    var closeBtn = modal.querySelector(
      '.mc,.ap-modal-close,[data-bs-dismiss="modal"],[aria-label="Tutup"]');
    if (closeBtn) { closeBtn.click(); return; }
    modal.classList.remove('show', 'open', 'active');
    if (modal.classList.contains('modal-wrapper')) modal.style.display = 'none';
    else modal.style.display = '';
    modal.setAttribute('aria-hidden', 'true');
    document.querySelectorAll('.modal-backdrop').forEach(function (b) { b.remove(); });
    document.body.classList.remove('modal-open');
    document.body.style.overflow = '';
  }
  function focusProblem(form, data) {
    var el = null;
    if (data && data.field) {
      el = form.querySelector('[name="' + CSS.escape(String(data.field)) + '"]');
    }
    if (!el && data && data.message) {
      var msg = String(data.message).toLowerCase();
      Array.prototype.some.call(form.elements, function (candidate) {
        if (!candidate.name) return false;
        var label = candidate.id &&
          form.querySelector('label[for="' + CSS.escape(candidate.id) + '"]');
        var labelText = label ? label.textContent.trim().toLowerCase() : '';
        if ((labelText && msg.indexOf(labelText) >= 0) ||
            msg.indexOf(candidate.name.toLowerCase()) >= 0) {
          el = candidate;
          return true;
        }
        return false;
      });
    }
    if (!el) el = form.querySelector(':invalid');
    if (el) {
      el.setAttribute('aria-invalid', 'true');
      el.focus({ preventScroll: false });
      el.addEventListener('input', function clear() {
        el.removeAttribute('aria-invalid');
        el.removeEventListener('input', clear);
      });
    }
  }
  function extractMessage(html) {
    try {
      var doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
      var alert = doc.querySelector('.alert,[role="alert"],.error,.danger');
      var text = alert ? alert.textContent.replace(/\s+/g, ' ').trim() : '';
      return text && text.length <= 600 ? text : '';
    } catch (e) { return ''; }
  }

  var buttonStates = new WeakMap();
  var controlStates = new WeakMap();
  document.addEventListener('submit', function (event) {
    var form = event.target;
    if (!form || !form.querySelectorAll) return;
    controlStates.set(form, Array.prototype.map.call(
      form.querySelectorAll('input,select,textarea,button'),
      function (el) { return { el: el, disabled: el.disabled }; }));
    buttonStates.set(form, Array.prototype.map.call(
      form.querySelectorAll('button[type="submit"],input[type="submit"],button:not([type])'),
      function (b) {
        return { el: b, html: b.innerHTML, value: b.value, disabled: b.disabled };
      }));
  }, true);

  document.addEventListener('submit', function (event) {
    var form = event.target;
    if (event.defaultPrevented) return; /* sudah ditangani JS halaman */
    if (!shouldHandle(form, event.submitter)) return;
    event.preventDefault();
    if (form.dataset.gobesSaving === '1') return;
    form.dataset.gobesSaving = '1';

    var submitter = event.submitter ||
      form.querySelector('button[type="submit"],input[type="submit"]');
    var buttons = Array.prototype.slice.call(
      form.querySelectorAll('button[type="submit"],input[type="submit"],button:not([type])'));
    var originals = buttonStates.get(form) || buttons.map(function (b) {
      return { el: b, html: b.innerHTML, value: b.value, disabled: b.disabled };
    });
    buttons.forEach(function (b) { b.disabled = true; });
    if (submitter) {
      if (submitter.tagName === 'INPUT') submitter.value = 'Menyimpan…';
      else submitter.innerHTML = 'Menyimpan…';
    }
    var state = captureState();
    var action = (submitter && submitter.formAction) || form.action || window.location.href;
    var fd;
    try { fd = new FormData(form, submitter || undefined); }
    catch (e) {
      fd = new FormData(form);
      if (submitter && submitter.name) fd.append(submitter.name, submitter.value || '');
    }
    /* FormData selalu multipart; handler lama membaca
       urlencoded. Tanpa file terpilih kirim URLSearchParams
       (kunci berulang + checkbox absen tetap persis), dengan
       file/enctype multipart tetap FormData untuk multer. */
    var body = fd;
    if (String(form.enctype || '').toLowerCase() !== 'multipart/form-data') {
      body = new URLSearchParams();
      fd.forEach(function (value, key) {
        if (typeof value === 'string') body.append(key, value);
      });
    }
    var controller = window.AbortController ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 180000) : null;

    fetch(action, {
      method: 'POST',
      body: body,
      credentials: 'same-origin',
      signal: controller ? controller.signal : undefined,
      headers: {
        'Accept': 'application/json',
        'X-Requested-With': 'fetch',
        'X-Gobes-No-Reload': '1'
      }
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = JSON.parse(text); } catch (e) { /* HTML lama */ }
        if (!data) {
          if (/\/login(?:\/|\?|$)/.test(res.url || '')) {
            window.location.href = res.url;
            return null;
          }
          data = {
            ok: res.ok,
            type: res.ok ? 'success' : 'error',
            message: extractMessage(text) ||
              (res.ok ? 'Tersimpan.' : 'Gagal menyimpan (HTTP ' + res.status + '). Isian Anda tetap utuh.')
          };
        }
        data.__status = res.status;
        return data;
      });
    }).then(function (data) {
      if (!data) return;
      if (data.reload && data.redirect) {
        toast(data.message || 'Memuat ulang halaman…', data.type);
        window.location.href = data.redirect;
        return;
      }
      var ok = data.ok !== false && data.success !== false && data.__status < 400;
      toast(data.message || data.error || (ok ? 'Tersimpan.' : 'Gagal menyimpan.'), data.type || (ok ? 'success' : 'error'));
      if (!ok) {
        focusProblem(form, data);
        restoreState(state);
        document.dispatchEvent(new CustomEvent('gobes:form-failed', {
          detail: { action: action, data: data }
        }));
        return;
      }
      applyValues(form, data.values);
      var isDelete = /delete|hapus|remove/i.test(pathnameOf(action));
      var row = isDelete ? form.closest('tr') : null;
      return refreshFrom(data.redirect || window.location.href, form, state)
        .then(function (refreshed) {
          if (!refreshed && row && row.parentNode) row.remove();
          if (pathnameOf(action) !== '/admin/settings') closeModal(form);
          var isAdd = /(?:^|\/)(?:add|create|tambah)(?:\/|$)/i.test(pathnameOf(action)) ||
            /add|tambah/i.test(form.id || '');
          if (isAdd && form.closest('.mo,.modal,.modal-wrapper,.ap-modal,[role="dialog"]')) {
            form.reset();
          }
          restoreState(state);
          document.dispatchEvent(new CustomEvent('gobes:form-saved', {
            detail: { action: action, data: data }
          }));
        });
    }).catch(function (err) {
      toast('Gagal menyimpan: ' + (err && err.name === 'AbortError'
        ? 'server terlalu lama menjawab. Periksa dulu apakah data sudah berubah sebelum mencoba lagi.'
        : 'koneksi ke server gagal. Isian Anda tetap utuh; coba lagi.'),
        'error');
      restoreState(state);
      document.dispatchEvent(new CustomEvent('gobes:form-failed', {
        detail: { action: action, error: String(err && err.message || err) }
      }));
    }).finally(function () {
      if (timer) clearTimeout(timer);
      delete form.dataset.gobesSaving;
      delete form.dataset.submitted;
      originals.forEach(function (o) {
        o.el.disabled = o.disabled;
        if (o.el.tagName === 'INPUT') o.el.value = o.value;
        else o.el.innerHTML = o.html;
      });
      (controlStates.get(form) || []).forEach(function (o) {
        o.el.disabled = o.disabled;
      });
      /* Kunci idempotency baru untuk tambah berikutnya. */
      form.querySelectorAll('input[name="idempotency_key"]').forEach(function (el) {
        if (window.crypto && crypto.randomUUID) {
          el.value = 'web-' + crypto.randomUUID();
        }
      });
    });
  });

  window.GobesNoReload = {
    toast: toast,
    shouldHandle: shouldHandle,
    isReloadRequired: isReloadRequired,
    refreshCurrent: function () {
      return refreshFrom(window.location.href, null, captureState());
    }
  };
})();
