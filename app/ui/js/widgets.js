'use strict';
// Reusable pieces: big switches, sliders, price steppers, meters, buttons, toasts, dialogs and pop-up menus.
(function () {
  const { h, setText, show, num, clamp, debounce } = FC;
  const ui = (FC.ui = {});
  let uid = 0;
  const nextId = (prefix) => `${prefix}-${++uid}`;

  // The logo in four pieces that come together, then glow (styles.css .logo-pieces). Screen readers hear `label`.
  ui.logoPieces = function ({ src, cls, width, height, label = 'FastCompute' }) {
    const img = (c) => h('img', { class: c, src, alt: '', width, height, draggable: false });
    return h('div', { class: `logo-pieces ${cls || ''}`.trim(), role: 'img', aria: { label } },
      img('logo-piece p1'), img('logo-piece p2'), img('logo-piece p3'), img('logo-piece p4'), img('logo-whole'));
  };

  // After the user touches a control we ignore incoming state for a moment, so a state push that was
  // already on its way does not flick the control back.
  const HOLD_MS = 1800;

  function holder(apply) {
    let until = 0;
    let timer = 0;
    return {
      active: () => Date.now() < until,
      start(ms) {
        until = Date.now() + ms;
        clearTimeout(timer);
        timer = setTimeout(apply, ms + 20);
      },
      clear() {
        until = 0;
        clearTimeout(timer);
      },
    };
  }

  async function runChange(fn, value) {
    if (!fn) return true;
    try {
      return (await fn(value)) !== false;
    } catch (_) {
      return false;
    }
  }

  // ---------------------------------------------------------------- big ON/OFF switch
  ui.toggle = function ({ label, sub, icon, id, compact, onChange, confirmOn = false, confirmOff = false }) {
    const swId = id || nextId('switch');
    const sw = h(
      'button',
      { class: 'switch', type: 'button', id: swId, role: 'switch', aria: { checked: 'false' } },
      h('span', { class: 'switch-word switch-on', text: 'ON', aria: { hidden: 'true' } }),
      h('span', { class: 'switch-word switch-off', text: 'OFF', aria: { hidden: 'true' } }),
      h('span', { class: 'switch-knob', aria: { hidden: 'true' } }),
    );
    const subEl = h('span', { class: 'toggle-sub', text: sub || '', hidden: !sub });
    const texts = h(
      'label',
      { class: compact ? 'sr-only' : 'toggle-texts', htmlFor: swId },
      h('span', { class: 'toggle-title' },
        icon && FC.hasIcon(icon) ? h('span', { class: 'toggle-icon' }, FC.icon(icon)) : null,
        h('span', { text: label })),
      subEl,
    );
    const el = h('div', { class: compact ? 'toggle-compact' : 'toggle-row' }, texts, sw);

    let on = false;
    let latest = false;
    let confirming = false;
    let disabled = false;
    const paint = () => {
      sw.setAttribute('aria-checked', on ? 'true' : 'false');
      el.classList.toggle('is-on', on);
    };
    const hold = holder(() => applyLatest());
    function applyLatest() {
      if (confirming || hold.active() || on === latest) return;
      on = latest;
      paint();
    }

    sw.addEventListener('click', async () => {
      if (sw.disabled) return;
      const next = !on;
      if (next ? confirmOn : confirmOff) {
        // Setup can outlast any optimistic hold. Paint only what the engine reports.
        hold.clear();
        confirming = true;
        sw.disabled = true;
        sw.setAttribute('aria-busy', 'true');
        await runChange(onChange, next);
        confirming = false;
        sw.disabled = disabled;
        sw.removeAttribute('aria-busy');
        applyLatest();
        return;
      }
      on = next;
      paint();
      hold.start(60000);
      const ok = await runChange(onChange, next);
      if (!ok) {
        hold.clear();
        on = !next;
        paint();
        return;
      }
      latest = next;
      hold.start(HOLD_MS);
    });

    return {
      el,
      button: sw,
      set(value, opts) {
        if (opts) {
          if ('disabled' in opts) {
            disabled = !!opts.disabled;
            sw.disabled = confirming || disabled;
            el.classList.toggle('is-disabled', !!opts.disabled);
          }
          if (opts.sub !== undefined) {
            setText(subEl, opts.sub);
            show(subEl, !!opts.sub);
          }
        }
        latest = !!value;
        applyLatest();
      },
      get: () => on,
    };
  };

  // ---------------------------------------------------------------- numbers people type
  // "1.50", "1,50", "1,234.50" and "1.234,50" are numbers. Everything else is null ('', 'abc', '-5', '1e5', '1.2.3'), and
  // so is "1,234", which can mean two things. Never guess with money: the caller keeps the old number.
  FC.readNumber = function (text) {
    const s = String(text === undefined || text === null ? '' : text).trim();
    let plain = s.replace(',', '.');
    if (/^\d{1,3}(,\d{3})+\.\d+$/.test(s)) plain = s.replace(/,/g, '');
    else if (/^\d{1,3}(\.\d{3})+,\d+$/.test(s)) plain = s.replace(/\./g, '').replace(',', '.');
    else if (/^[1-9]\d{0,2},\d{3}$/.test(s)) return null;
    return /^(\d+\.?\d*|\.\d+)$/.test(plain) ? Number(plain) : null;
  };

  // ---------------------------------------------------------------- number field (no sliders anywhere)
  // problem(value, typing) says why a number can't be used ('' = it can). value is null when the text is no number;
  // typing: the person is not done yet. A wrong number is never saved: the last good one comes back.
  // (A text box on purpose: a number box turns "1,5" into 15 and gives no text for "abc".)
  ui.numberField = function ({ id, label, sub, unit, min = 0, decimals = 0, onCommit, problem, compact }) {
    const inputId = id || nextId('num');
    const input = h('input', { class: 'text-input num-input', type: 'text', inputMode: 'decimal', autocomplete: 'off', id: inputId });
    const hint = h('span', { class: 'field-error num-hint', id: `${inputId}-hint`, role: 'alert', hidden: true });
    const fmtVal = (v) => (decimals ? num(v).toFixed(decimals) : String(Math.round(num(v))));
    const el = h('div', { class: compact ? 'field field-compact' : 'field-row' },
      h('label', { class: 'field-texts', htmlFor: inputId },
        h('span', { class: 'field-label', text: label }),
        sub ? h('span', { class: 'field-sub', text: sub }) : null),
      h('div', { class: 'num-wrap' }, input, unit ? h('span', { class: 'num-unit', text: unit }) : null),
      hint);
    let latest = num(min);
    const hold = holder(() => applyLatest());
    function applyLatest() {
      if (hold.active() || document.activeElement === input) return;
      if (input.value !== fmtVal(latest)) input.value = fmtVal(latest);
    }
    const tell = (why, red) => {
      setText(hint, why);
      show(hint, !!why);
      input.setAttribute('aria-invalid', red ? 'true' : 'false');
    };
    input.addEventListener('input', () => {
      hold.start(HOLD_MS);
      const why = problem(FC.readNumber(input.value), true);
      tell(why, !!why);
    });
    input.addEventListener('change', async () => {
      const typed = FC.readNumber(input.value);
      const why = problem(typed, false);
      tell(why, false); // (not red: a good number is back in the field; the hint stays until the next key)
      if (why) {
        hold.clear();
        input.value = fmtVal(latest);
        return;
      }
      const f = Math.pow(10, decimals);
      const v = Math.round(typed * f) / f;
      input.value = fmtVal(v);
      if (!onCommit) {
        latest = v;
        return;
      }
      hold.start(60000);
      const ok = await runChange(onCommit, v);
      if (!ok) {
        hold.clear();
        input.value = fmtVal(latest);
        return;
      }
      latest = v;
      hold.start(HOLD_MS);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
    });
    input.value = fmtVal(latest);
    return {
      el,
      input,
      set(v, opts) {
        if (opts && 'disabled' in opts) input.disabled = !!opts.disabled;
        if (v !== undefined && v !== null && v !== '') latest = num(v);
        applyLatest();
      },
      get: () => latest,
    };
  };

  // ---------------------------------------------------------------- dropdown field with a label
  ui.selectField = function ({ id, label, sub, onCommit, compact }) {
    const selId = id || nextId('sel');
    const select = h('select', { class: 'select', id: selId });
    const el = h('div', { class: compact ? 'field field-compact' : 'field-row' },
      h('label', { class: 'field-texts', htmlFor: selId },
        h('span', { class: 'field-label', text: label }),
        sub ? h('span', { class: 'field-sub', text: sub }) : null),
      h('div', { class: 'select-wrap' }, select));
    let optKey = '';
    let latest = '';
    const hold = holder(() => applyLatest());
    function applyLatest() {
      if (hold.active()) return;
      if (latest !== '' && select.value !== String(latest)) select.value = String(latest);
    }
    select.addEventListener('change', async () => {
      const v = select.value;
      if (!onCommit) {
        latest = v;
        return;
      }
      hold.start(60000);
      const ok = await runChange(onCommit, v);
      if (!ok) {
        hold.clear();
        applyLatest();
        return;
      }
      latest = v;
      hold.start(HOLD_MS);
    });
    return {
      el,
      select,
      set(v, opts) {
        if (opts && opts.options) {
          const key = JSON.stringify(opts.options);
          if (key !== optKey) {
            optKey = key;
            select.replaceChildren(...opts.options.map((o) => h('option', { value: String(o.value), text: o.label })));
          }
        }
        if (opts && 'disabled' in opts) select.disabled = !!opts.disabled;
        if (v !== undefined && v !== null) latest = String(v);
        applyLatest();
      },
      get: () => select.value,
    };
  };

  // ---------------------------------------------------------------- segmented control (categories)
  // Works like tabs: one Tab stop, Left/Right (and Home/End) move to the next choice and pick it.
  ui.segmented = function ({ id, options, value, onChange, label }) {
    const el = h('div', { class: 'segmented', id, role: 'tablist', aria: label ? { label } : null });
    const pick = (b) => {
      if (b.getAttribute('aria-selected') === 'true') return;
      api.set(b.dataset.value);
      if (onChange) onChange(b.dataset.value);
    };
    const buttons = options.map((o) => {
      const b = h('button', { class: 'segmented-item', type: 'button', role: 'tab', id: `${id}-${o.value}`, data: { value: o.value }, text: o.label });
      b.addEventListener('click', () => {
        api.set(o.value);
        if (onChange) onChange(o.value);
      });
      el.appendChild(b);
      return b;
    });
    el.addEventListener('keydown', (e) => {
      const i = buttons.indexOf(document.activeElement);
      if (i < 0) return;
      let next = -1;
      if (e.key === 'ArrowRight') next = (i + 1) % buttons.length;
      else if (e.key === 'ArrowLeft') next = (i - 1 + buttons.length) % buttons.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = buttons.length - 1;
      if (next < 0) return;
      e.preventDefault();
      buttons[next].focus();
      pick(buttons[next]);
    });
    const api = {
      el,
      set(v) {
        for (const b of buttons) {
          const on = b.dataset.value === v;
          b.setAttribute('aria-selected', on ? 'true' : 'false');
          b.tabIndex = on ? 0 : -1;
        }
        if (!buttons.some((b) => b.tabIndex === 0) && buttons[0]) buttons[0].tabIndex = 0;
      },
    };
    api.set(value);
    return api;
  };
  // ---------------------------------------------------------------- price stepper  [-] 1.20 [+]
  ui.stepper = function ({ label, unit, id, step = 0.05, min = 0.01, max = 100, decimals = 2, onCommit }) {
    const valueEl = h('span', { class: 'step-value', text: (0).toFixed(decimals) });
    const minus = h('button', { class: 'step-btn', type: 'button', text: '−', aria: { label: `Lower: ${label}` } });
    const plus = h('button', { class: 'step-btn', type: 'button', text: '+', aria: { label: `Higher: ${label}` } });
    const el = h(
      'div',
      { class: 'stepper', id },
      h('div', { class: 'stepper-texts' },
        h('span', { class: 'stepper-label', text: label }),
        h('span', { class: 'stepper-unit', text: unit })),
      h('div', { class: 'stepper-controls' },
        minus,
        h('span', { class: 'step-display', aria: { live: 'polite' } },
          valueEl,
          null),
        plus),
    );

    const factor = Math.pow(10, decimals);
    const round = (v) => Math.round(v * factor) / factor;
    let value = 0;
    let latest = 0;
    let disabled = false;
    const paint = () => {
      setText(valueEl, value.toFixed(decimals));
      minus.disabled = disabled || value <= min;
      plus.disabled = disabled || value >= max;
    };
    const hold = holder(() => applyLatest());
    function applyLatest() {
      if (hold.active()) return;
      value = latest;
      paint();
    }
    const commit = debounce(async () => {
      const v = value;
      hold.start(60000);
      const ok = await runChange(onCommit, v);
      if (!ok) {
        hold.clear();
        applyLatest();
        return;
      }
      latest = v;
      hold.start(HOLD_MS);
    }, 650);

    function bump(dir) {
      if (disabled) return;
      const next = clamp(round(value + dir * step), min, max);
      if (next === value) return;
      value = next;
      hold.start(60000);
      paint();
      commit();
    }

    // Mouse: press once to step, keep holding to repeat. Keyboard / programmatic clicks have detail 0.
    for (const [btn, dir] of [[minus, -1], [plus, 1]]) {
      let delay = 0;
      let repeat = 0;
      const stop = () => {
        clearTimeout(delay);
        clearInterval(repeat);
      };
      btn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        bump(dir);
        delay = setTimeout(() => {
          repeat = setInterval(() => bump(dir), 90);
        }, 420);
      });
      for (const ev of ['pointerup', 'pointerleave', 'pointercancel', 'blur']) btn.addEventListener(ev, stop);
      btn.addEventListener('click', (e) => {
        if (e.detail === 0) bump(dir);
      });
    }
    paint();

    return {
      el,
      set(v, opts) {
        if (opts && 'disabled' in opts) {
          disabled = !!opts.disabled;
          el.classList.toggle('is-disabled', disabled);
        }
        latest = round(num(v));
        if (hold.active()) paint();
        else applyLatest();
      },
      get: () => value,
    };
  };

  // ---------------------------------------------------------------- checkbox
  ui.checkbox = function ({ label, sub, id, checked, onChange }) {
    const inputId = id || nextId('check');
    const input = h('input', { class: 'check-input', type: 'checkbox', id: inputId });
    input.checked = !!checked;
    input.addEventListener('change', () => {
      if (onChange) onChange(input.checked);
    });
    const el = h(
      'label',
      { class: 'check-row', htmlFor: inputId },
      input,
      h('span', { class: 'check-box', aria: { hidden: 'true' } }),
      h('span', { class: 'check-texts' },
        h('span', { class: 'check-label', text: label }),
        sub ? h('span', { class: 'check-sub', text: sub }) : null),
    );
    return {
      el,
      input,
      set(v) {
        if (input.checked !== !!v) input.checked = !!v;
      },
      get: () => input.checked,
    };
  };

  // ---------------------------------------------------------------- select (dropdown)
  ui.select = function ({ id, options, value, onChange, label }) {
    const sel = h('select', { class: 'select', id, aria: label ? { label } : null });
    for (const o of options || []) sel.appendChild(h('option', { value: o.value, text: o.label }));
    if (value !== undefined) sel.value = value;
    sel.addEventListener('change', () => {
      if (onChange) onChange(sel.value);
    });
    return { el: h('div', { class: 'select-wrap' }, sel), select: sel };
  };

  // Do not round or clamp a spending decision on blur. Validate the value the renter typed: whole credits, 1 to 1,000,000.
  // (A text box: a number box turned "1,5" into 15 without a word.)
  ui.creditField = function (id, label, value) {
    const input = h('input', { class: 'text-input num-input', type: 'text', inputMode: 'numeric', autocomplete: 'off', id,
      pattern: '0*(1000000|[1-9][0-9]{0,5})', required: true, value: value ?? '', placeholder: 'Credits' });
    Object.defineProperty(input, 'valueAsNumber', { get: () => Number(input.value) });
    input.addEventListener('invalid', () => input.setCustomValidity('Please type a whole number, like 50.'));
    input.addEventListener('input', () => input.setCustomValidity(''));
    const el = h('div', { class: 'field-row' }, h('label', { class: 'field-label', htmlFor: id, text: label }), input);
    return { el, input };
  };

  ui.computerLimit = function (id, previous) {
    const field = ui.creditField(`${id}-credits`, 'Stop after this many credits', previous);
    const check = ui.checkbox({
      id, label: 'Set a spending limit for this computer', checked: previous != null,
      sub: 'Stops this PC and its attached GPUs, not storage. Your Wallet limit still applies.',
      onChange: (on) => {
        show(field.el, on);
        if (on) field.input.focus();
      },
    });
    show(field.el, check.get());
    const el = h('div', { class: 'form' }, check.el, field.el);
    return {
      el,
      valid: () => el.hidden || !check.get() || field.input.reportValidity(),
      get: () => (!el.hidden && check.get() ? field.input.valueAsNumber : null),
    };
  };

  // ---------------------------------------------------------------- meter / progress
  ui.meter = function ({ label, icon }) {
    const fill = h('span', { class: 'meter-fill' });
    const valueEl = h('span', { class: 'meter-value' });
    const el = h(
      'div',
      { class: 'meter' },
      h('div', { class: 'meter-head' },
        h('span', { class: 'meter-label', text: label }),
        valueEl),
      h('div', { class: 'meter-track' }, fill),
    );
    return {
      el,
      set(pct, text) {
        const p = clamp(num(pct), 0, 100);
        fill.style.width = `${p}%`;
        setText(valueEl, text);
        el.classList.toggle('is-full', p >= 90);
      },
    };
  };

  // Engine status line: null | { text, kind: 'info'|'busy'|'warn'|'error', progress?: 0..100 }
  const STATUS_ICONS = { info: 'info', busy: '', warn: 'alert', error: 'x-circle' };
  ui.status = function (opts) {
    const icon = h('span', { class: 'status-icon', aria: { hidden: 'true' } });
    const labelEl = opts && opts.label ? h('span', { class: 'status-label', text: opts.label }) : null;
    const text = h('span', { class: 'status-text' });
    const pct = h('span', { class: 'status-pct' });
    const fill = h('span', { class: 'progress-fill' });
    const bar = h('div', { class: 'progress' }, fill);
    const el = h('div', { class: 'status-box', id: opts && opts.id, role: 'status', hidden: true },
      h('div', { class: 'status-top' }, icon, labelEl, text, pct), bar);
    return {
      el,
      set(status) {
        const s = status && typeof status === 'object' && status.text ? status : null;
        show(el, !!s);
        if (!s) return;
        const kind = Object.prototype.hasOwnProperty.call(STATUS_ICONS, s.kind) ? s.kind : 'info';
        if (el.dataset.kind !== kind) el.dataset.kind = kind;
        if (icon.dataset.kind !== kind) { icon.dataset.kind = kind; icon.replaceChildren(...(STATUS_ICONS[kind] ? [FC.icon(STATUS_ICONS[kind])] : [])); }
        const t = String(s.text);
        setText(text, t);
        const hasProgress = s.progress !== undefined && s.progress !== null && Number.isFinite(Number(s.progress));
        const p = hasProgress ? clamp(num(s.progress), 0, 100) : 0;
        show(bar, hasProgress);
        fill.style.width = `${p}%`;
        setText(pct, hasProgress && !/\d\s*%\s*$/.test(t) ? `${Math.round(p)}%` : '');
      },
    };
  };

  ui.badge = function () {
    const el = h('span', { class: 'badge' });
    return {
      el,
      set(text, tone) {
        setText(el, text);
        if (el.dataset.tone !== (tone || 'grey')) el.dataset.tone = tone || 'grey';
      },
    };
  };

  // ---------------------------------------------------------------- buttons
  ui.button = function (label, opts) {
    const o = opts || {};
    const cls = ['btn', `btn-${o.kind || 'soft'}`];
    if (o.size) cls.push(`btn-${o.size}`);
    if (o.block) cls.push('btn-block');
    const b = h(
      'button',
      { class: cls.join(' '), type: 'button', id: o.id, title: o.title, data: o.data },
      o.icon && FC.hasIcon(o.icon) ? h('span', { class: 'btn-icon' }, FC.icon(o.icon)) : null,
      h('span', { class: 'btn-label', text: label }),
    );
    if (o.onClick) b.addEventListener('click', o.onClick);
    return b;
  };

  ui.setLabel = function (btn, label) {
    const l = btn.querySelector('.btn-label');
    if (l) setText(l, label);
  };

  // Runs work() while the button shows a spinner. Clicking again while busy does nothing.
  ui.busy = async function (btn, work, busyLabel) {
    if (!btn) return work();
    if (btn.classList.contains('is-busy')) return undefined;
    const labelEl = btn.querySelector('.btn-label');
    const old = labelEl ? labelEl.textContent : '';
    btn.classList.add('is-busy');
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    if (busyLabel && labelEl) labelEl.textContent = busyLabel;
    try {
      return await work();
    } finally {
      btn.classList.remove('is-busy');
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
      if (busyLabel && labelEl) labelEl.textContent = old;
    }
  };

  // ---------------------------------------------------------------- cards and empty states
  ui.card = function ({ icon, title, sub, className, id, extra }) {
    const body = h('div', { class: 'card-body' });
    const head = h(
      'div',
      { class: 'card-head' },
      icon && FC.hasIcon(icon) ? h('div', { class: 'card-icon' }, FC.icon(icon)) : null,
      h('div', { class: 'card-titles' },
        h('h2', { class: 'card-title', text: title }),
        sub ? h('p', { class: 'card-sub', text: sub }) : null),
      extra ? h('div', { class: 'card-head-extra' }, extra) : null,
    );
    const el = h('section', { class: `card ${className || ''}`.trim(), id }, head, body);
    return { el, head, body };
  };

  // A "Details" link that shows or hides extra numbers (closed at first). Put them in .body.
  ui.details = function ({ id, label = 'Details', className } = {}) {
    const body = h('div', { class: 'details-body' });
    const el = h('details', { class: `details ${className || ''}`.trim(), id },
      h('summary', { class: 'details-summary' },
        h('span', { text: label }),
        h('span', { class: 'details-chev', aria: { hidden: 'true' } }, FC.icon('chevron', 12))),
      body);
    return { el, body };
  };

  ui.empty = function ({ icon, title, text, actions, className }) {
    return h(
      'div',
      { class: `empty ${className || ''}`.trim() },
      h('div', { class: 'empty-icon' }, FC.icon(icon && FC.hasIcon(icon) ? icon : 'inbox', 24)),
      h('div', { class: 'empty-title', text: title }),
      text ? h('div', { class: 'empty-text', text }) : null,
      actions && actions.length ? h('div', { class: 'empty-actions' }, actions) : null,
    );
  };

  // Grey placeholder rows that shimmer while a list loads. Screen readers hear "Loading…" (also kept in the text, so
  // code that waits for "Loading" to go away still works).
  ui.skeleton = function (rows, opts) {
    const o = opts || {};
    const list = [];
    for (let i = 0; i < (rows || 3); i++) {
      list.push(h('div', { class: 'skel-row', aria: { hidden: 'true' } },
        o.avatar === false ? null : h('span', { class: 'skel skel-avatar' }),
        h('span', { class: 'skel-texts' }, h('span', { class: 'skel skel-title' }), h('span', { class: 'skel skel-line' })),
        o.chip ? h('span', { class: 'skel skel-chip' }) : null));
    }
    return h('div', { class: `skeleton ${o.className || ''}`.trim(), id: o.id, role: 'status', aria: { busy: 'true' } },
      h('span', { class: 'sr-only', text: o.label || 'Loading…' }), ...list);
  };

  // ---------------------------------------------------------------- copy to clipboard
  // done: the toast when it worked (default "Copied!").
  FC.copyText = async function (text, done) {
    const value = String(text || '');
    const ok = done || 'Copied!';
    try {
      await navigator.clipboard.writeText(value);
      FC.toast('success', ok);
      return true;
    } catch (_) {
      const ta = h('textarea', { class: 'clip-helper', readOnly: true });
      ta.value = value;
      document.body.appendChild(ta);
      ta.select();
      let copied = false;
      try {
        copied = document.execCommand('copy');
      } catch (_e) {
        copied = false;
      }
      ta.remove();
      FC.toast(copied ? 'success' : 'warn', copied ? ok : 'Could not copy. Select the text and press Ctrl+C.');
      return copied;
    }
  };

  // Why somebody can't pay for this now, and how to get credits ('' = they have enough).
  FC.lowCredits = function (need, what) {
    const have = num(FC.state?.user?.credits);
    if (have >= need) return '';
    const left = FC.fmt.credits(Math.floor(have * 100) / 100); // (never "1.00" for 0.999)
    return `You need at least ${need === 1 ? '1 credit' : `${FC.fmt.price(need)} credits`} to ${what}. You have ${left}. To get more, share your PC or watch ads in the phone app.`;
  };

  // ---------------------------------------------------------------- the login of a rented PC
  // "Username: fc   Password: ●●●●●●●●  [Show] [Copy]" and a short line under it. The password is never in the state:
  // Show and Copy ask the engine for it (rental.login). set(login, rentalId, os) with login { username, status }:
  // 'ready' (it works now), 'pending' (the PC is still starting), 'unavailable' (an older host: no password);
  // no login = the row hides.
  const PASS_MASK = '●●●●●●●●';
  const LOGIN_NOTE = {
    ready: 'Use it for sudo, like: sudo apt install <app>',
    readySmall: 'Use it for sudo, like: sudo apk add <app>', // (the small terminal PC runs Alpine Linux)
    pending: 'Your password works once your PC is ready.',
    unavailable: 'This PC has no password, so commands with sudo don’t work on it.', // (an older host, or setting it failed)
  };
  ui.loginRow = function (opts) {
    const base = (opts && opts.id) || nextId('login');
    const user = h('code', { class: 'login-value', id: `${base}-user`, text: 'fc' });
    const pass = h('code', { class: 'login-value login-pass', id: `${base}-pass`, text: PASS_MASK });
    const showBtn = ui.button('Show', { kind: 'soft', size: 'sm', id: `${base}-show`, data: { act: 'show-pass' } });
    const copyBtn = ui.button('Copy', { kind: 'soft', size: 'sm', icon: 'copy', id: `${base}-copy`, data: { act: 'copy-pass' } });
    const line = h('div', { class: 'login-line' },
      h('span', { class: 'login-icon', aria: { hidden: 'true' } }, FC.icon('lock')),
      h('span', { class: 'login-item' }, h('span', { class: 'login-label', text: 'Username:' }), user),
      h('span', { class: 'login-item' }, h('span', { class: 'login-label', text: 'Password:' }), pass),
      h('span', { class: 'login-btns' }, showBtn, copyBtn));
    const note = h('p', { class: 'login-note', id: `${base}-note` });
    const el = h('div', { class: 'login-row', id: base, hidden: true, role: 'group', aria: { label: 'Login for this PC' } }, line, note);
    let rentalId = '';
    let status = '';
    let small = false;
    let shown = false;

    function mask() {
      shown = false;
      setText(pass, PASS_MASK);
      pass.setAttribute('aria-label', 'Password hidden');
      ui.setLabel(showBtn, 'Show');
    }
    function paint(st, username) {
      status = st;
      el.dataset.status = st;
      setText(user, username ? String(username) : 'fc');
      show(line, st !== 'unavailable');
      setText(note, LOGIN_NOTE[st === 'ready' && small ? 'readySmall' : st] || '');
      show(note, !!LOGIN_NOTE[st]);
      if (st === 'unavailable') mask();
    }
    // The password from the engine, or null (no password yet; the toast says why when the call fails).
    async function fetchPassword(btn, busyLabel) {
      const forId = rentalId;
      let res = null;
      try {
        res = await ui.busy(btn, () => FC.call('rental.login', { rentalId: forId }), busyLabel);
      } catch (_) {
        return null;
      }
      if (forId !== rentalId || !res || typeof res !== 'object') return null;
      if (typeof res.status === 'string' && res.status && res.status !== status) paint(res.status, res.username);
      if (res.password) return String(res.password);
      FC.toast('info', LOGIN_NOTE[status === 'unavailable' ? 'unavailable' : 'pending']);
      return null;
    }
    showBtn.addEventListener('click', async () => {
      if (opts && opts.onUse) opts.onUse();
      if (shown) {
        mask();
        return;
      }
      const pw = await fetchPassword(showBtn, 'Showing…');
      if (!pw) return;
      shown = true;
      setText(pass, pw);
      pass.removeAttribute('aria-label');
      ui.setLabel(showBtn, 'Hide');
    });
    copyBtn.addEventListener('click', async () => {
      if (opts && opts.onUse) opts.onUse();
      const pw = await fetchPassword(copyBtn, 'Copying…');
      if (pw) FC.copyText(pw, 'Password copied.');
    });
    mask();

    return {
      el,
      set(login, id, os) {
        const l = login && typeof login === 'object' ? login : null;
        const wantId = String(id || '');
        if (wantId !== rentalId) {
          rentalId = wantId;
          mask();
        }
        show(el, !!l);
        if (!l) return;
        const st = typeof l.status === 'string' ? l.status : '';
        const isSmall = !!os && !FC.isDesktopOs(os);
        if (st !== status || isSmall !== small || el.dataset.user !== String(l.username || '')) {
          small = isSmall;
          el.dataset.user = String(l.username || '');
          paint(st, l.username);
        }
      },
    };
  };

  // ---------------------------------------------------------------- toasts (bottom right; top left while a window is open)
  const TOAST_ICONS = { info: 'info', success: 'check-circle', warn: 'alert', error: 'x-circle' };
  const recentToasts = new Map();
  // A message lies over the page, also over buttons, so it lets the mouse through to them. It gets no mouse events then:
  // the place of the mouse tells if somebody points at it.
  let mouse = null;
  document.addEventListener('mousemove', (e) => { mouse = { clientX: e.clientX, clientY: e.clientY }; }, true);
  function pointsAt(el, at) {
    const r = el.getBoundingClientRect();
    return !!at && at.clientX >= r.left && at.clientX <= r.right && at.clientY >= r.top && at.clientY <= r.bottom;
  }
  FC.toast = function (kind, text) {
    const k = TOAST_ICONS[kind] ? kind : 'info';
    const msg = String(text === undefined || text === null ? '' : text).slice(0, 300);
    if (!msg) return null;
    const now = Date.now();
    const sig = `${k}|${msg}`;
    if (recentToasts.has(sig) && now - recentToasts.get(sig) < 1500) return null;
    recentToasts.set(sig, now);
    if (recentToasts.size > 40) {
      for (const [key, t] of recentToasts) if (now - t > 5000) recentToasts.delete(key);
    }

    const box = document.getElementById('toasts');
    const close = h('button', { class: 'toast-close', type: 'button', title: 'Close', aria: { label: 'Close message' } }, FC.icon('x', 14));
    const el = h(
      'div',
      { class: `toast toast-${k}`, role: k === 'error' ? 'alert' : 'status' },
      h('span', { class: 'toast-icon' }, FC.icon(TOAST_ICONS[k])),
      h('span', { class: 'toast-text', text: msg }),
      close,
    );
    box.style.pointerEvents = 'none'; // (set here: boot.html shows messages too, with other style sheets)
    close.style.pointerEvents = 'auto';
    box.appendChild(el);
    while (box.children.length > 4) box.firstElementChild.remove();

    let timer = 0;
    const dismiss = () => {
      clearTimeout(timer);
      if (el.classList.contains('leaving')) return;
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 220);
    };
    // Pointing at it gives more time to read, but 15 seconds at most: a resting mouse must not keep it for ever.
    let more = 6;
    const timeUp = () => {
      if (more-- > 0 && pointsAt(el, mouse)) timer = setTimeout(timeUp, 2500);
      else dismiss();
    };
    timer = setTimeout(timeUp, k === 'error' ? 7000 : 4500);
    close.addEventListener('click', dismiss);
    return el;
  };

  // ---------------------------------------------------------------- dialogs (in-page, never window.prompt)
  const dialogs = [];
  FC.dialogCount = () => dialogs.length;

  function focusables(root) {
    return Array.from(root.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
      .filter((el) => !el.disabled && el.offsetParent !== null);
  }

  FC.dialog = function ({ title, icon, body, actions, className, dismissible = true, initialFocus, onClose, container }) {
    // A dialog always covers an open pop-up menu (the menu would otherwise float above it).
    if (FC.closePopover) FC.closePopover();
    const layer = container || document.getElementById('dialog-layer');
    const previousFocus = document.activeElement;
    const titleId = nextId('dialog-title');
    let resolveClosed;
    const closed = new Promise((r) => {
      resolveClosed = r;
    });
    let done = false;

    const closeBtn = dismissible
      ? h('button', { class: 'dialog-x', type: 'button', title: 'Close', aria: { label: 'Close' } }, FC.icon('x'))
      : null;
    const actionsEl = h('div', { class: 'dialog-actions' });
    const card = h(
      'div',
      { class: `dialog ${className || ''}`.trim(), role: 'dialog', aria: { modal: 'true', labelledby: titleId } },
      h('div', { class: 'dialog-head' },
        null,
        h('h2', { class: 'dialog-title', id: titleId, text: title }),
        closeBtn),
      h('div', { class: 'dialog-body' }, body),
      actionsEl,
    );
    const backdrop = h('div', { class: 'dialog-backdrop' }, card);
    const api = { el: card, closed, dismissible, close };

    function close(value) {
      if (done) return;
      done = true;
      const i = dialogs.indexOf(api);
      if (i >= 0) dialogs.splice(i, 1);
      backdrop.classList.add('leaving');
      setTimeout(() => backdrop.remove(), 180);
      if (onClose) {
        try {
          onClose(value);
        } catch (e) {
          console.error(e);
        }
      }
      if (previousFocus && document.contains(previousFocus) && typeof previousFocus.focus === 'function') {
        previousFocus.focus();
      }
      resolveClosed(value);
    }

    let autofocusBtn = null;
    for (const a of actions || []) {
      if (!a) continue;
      const b = ui.button(a.label, { kind: a.kind || 'soft', icon: a.icon, id: a.id, size: a.size });
      if (a.autofocus) autofocusBtn = b;
      b.addEventListener('click', async () => {
        if (a.onClick) {
          let result;
          try {
            result = await a.onClick(b);
          } catch (_) {
            return;
          }
          if (result === false) return;
        }
        close(a.value);
      });
      actionsEl.appendChild(b);
    }
    if (!actionsEl.children.length) actionsEl.remove();
    if (closeBtn) closeBtn.addEventListener('click', () => close(undefined));
    backdrop.addEventListener('mousedown', (e) => {
      if (e.target !== backdrop || !dismissible) return;
      // (A press on a message comes through to here. It does not mean "close this window".)
      const messages = Array.from(document.getElementById('toasts')?.children || []);
      if (!messages.some((el) => pointsAt(el, e))) close(undefined);
    });
    card.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const items = focusables(card);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });

    layer.appendChild(backdrop);
    dialogs.push(api);
    setTimeout(() => {
      const target = initialFocus || autofocusBtn || actionsEl.querySelector('.btn:last-child') || closeBtn;
      // Don't redirect typing if the user already picked a field while the dialog opened.
      if (target && dialogs.at(-1) === api && !card.contains(document.activeElement)) target.focus();
    }, 30);
    return api;
  };

  FC.confirm = function ({ title, text, yes = 'Yes', no = 'Cancel', icon = '', danger = false, yesIcon }) {
    const d = FC.dialog({
      title,
      icon,
      className: 'dialog-small',
      body: h('p', { class: 'dialog-text', text }),
      actions: [
        { label: no, kind: 'ghost', value: false, autofocus: danger, id: 'btn-confirm-no' },
        { label: yes, kind: danger ? 'danger-solid' : 'primary', icon: yesIcon, value: true, id: 'btn-confirm-yes' },
      ],
    });
    return d.closed.then((v) => v === true);
  };

  // ---------------------------------------------------------------- small pop-up menu (avatar menu)
  // Closes on Escape, a click outside or when the keyboard focus leaves it. Focus goes back to the button
  // that opened it.
  let openPopover = null;
  FC.popover = function (anchor, content, opts) {
    FC.closePopover();
    const pop = h('div', { class: `popover ${(opts && opts.className) || ''}`.trim(), role: 'dialog' }, content);
    document.getElementById('menu-layer').appendChild(pop);
    const r = anchor.getBoundingClientRect();
    const ph = pop.offsetHeight;
    const pw = pop.offsetWidth;
    const below = r.bottom + 8 + ph <= window.innerHeight;
    pop.style.top = `${Math.round(below ? r.bottom + 8 : Math.max(8, r.top - ph - 8))}px`;
    pop.style.left = `${Math.round(Math.min(Math.max(8, r.left), window.innerWidth - pw - 8))}px`;
    const onDown = (e) => {
      if (!pop.contains(e.target) && !anchor.contains(e.target)) FC.closePopover();
    };
    setTimeout(() => document.addEventListener('mousedown', onDown), 0);
    pop.addEventListener('focusout', (e) => {
      const to = e.relatedTarget;
      if (to && !pop.contains(to) && !anchor.contains(to) && openPopover && openPopover.pop === pop) FC.closePopover();
    });
    anchor.setAttribute('aria-expanded', 'true');
    openPopover = {
      pop,
      close() {
        document.removeEventListener('mousedown', onDown);
        anchor.setAttribute('aria-expanded', 'false');
        if (pop.contains(document.activeElement) && document.contains(anchor)) anchor.focus();
        pop.classList.add('leaving');
        setTimeout(() => pop.remove(), 150);
      },
    };
    const first = focusables(pop)[0];
    if (first) setTimeout(() => first.focus(), 30);
    return openPopover;
  };

  FC.closePopover = function () {
    if (!openPopover) return false;
    const p = openPopover;
    openPopover = null;
    p.close();
    return true;
  };

  // Escape closes the top menu or dialog. The terminal keeps Escape for itself (vim, nano...).
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape') return;
      if (FC.closePopover()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const top = dialogs[dialogs.length - 1];
      if (top) {
        e.preventDefault();
        e.stopPropagation();
        if (top.dismissible) top.close(undefined);
      }
    },
    true,
  );
})();
