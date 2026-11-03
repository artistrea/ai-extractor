// The ⋯ actions menu of a row (a record's value, or a claim): the view's registered action items with their shortcuts.
// One menu at a time, positioned next to its button; ↑/↓ + Enter, the item's own key, Esc or a click outside.

import { h } from './dom.js';

export class ActionMenu {
  #el = null;
  #cleanup = null;

  get isOpen() {
    return this.#el !== null;
  }

  /** Open for `attr` next to `anchor` (the ⋯ button) with `items`. Toggles if already open for that button. */
  open(anchor, attr, api, items) {
    const reopen = this.#el?._anchor === anchor;
    this.close();
    if (reopen) return;

    let lastAction = null;
    const buttons = [];
    const list = [];
    for (const item of items) {
      if (lastAction !== null && item.action !== lastAction) list.push(h('div.menu-sep', { role: 'separator' }));
      lastAction = item.action;
      const disabled = item.disabled?.(attr, api) ?? null;
      const btn = h(
        'button.menu-item',
        {
          type: 'button',
          role: 'menuitem',
          class: `menu-item${item.active?.(attr, api) ? ' active' : ''}`,
          disabled: Boolean(disabled),
          title: disabled ?? null,
          on: { click: () => this.#run(item, attr, api) },
        },
        h('span.menu-check', {}, item.active?.(attr, api) ? '●' : ''),
        h('span.menu-label', {}, item.label?.(attr, api) ?? item.name),
        item.key ? h('kbd', {}, item.key.toUpperCase()) : null,
      );
      if (!disabled) buttons.push(btn);
      list.push(btn);
    }
    if (!list.length) list.push(h('div.menu-empty', {}, 'No actions'));

    const el = h('div.action-menu', { role: 'menu', 'aria-label': `Actions for ${attr.name}` }, h('div.menu-title', {}, attr.name), list);
    el._anchor = anchor;
    el.addEventListener('click', (e) => e.stopPropagation());
    el.addEventListener('keydown', (e) => {
      e.stopPropagation(); // the screen's own shortcuts don't apply while the menu is open
      const i = buttons.indexOf(document.activeElement);
      if (e.key === 'Escape' || e.key === 'm') {
        e.preventDefault();
        this.close();
        anchor.closest('[tabindex]')?.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        buttons[(i + step + buttons.length) % buttons.length]?.focus();
      } else {
        const item = items.find((it) => it.key === e.key && !e.ctrlKey && !e.metaKey && !e.altKey);
        if (item && !item.disabled?.(attr, api)) {
          e.preventDefault();
          this.#run(item, attr, api);
        }
      }
    });
    document.body.append(el);
    this.#el = el;
    anchor.setAttribute('aria-expanded', 'true');

    // Below the button, right-aligned; above it if it doesn't fit.
    const a = anchor.getBoundingClientRect();
    const m = el.getBoundingClientRect();
    const top = a.bottom + 4 + m.height > window.innerHeight - 8 ? a.top - 4 - m.height : a.bottom + 4;
    el.style.left = `${Math.max(8, a.right - m.width)}px`;
    el.style.top = `${Math.max(8, top)}px`;
    buttons[0]?.focus();

    const onPointer = (e) => {
      if (!el.contains(e.target) && e.target !== anchor) this.close();
    };
    // Only scrolling that moves the button closes the menu (the PDF pane scrolling to the source doesn't).
    const onScroll = (e) => {
      if (e.type === 'resize' || (e.target instanceof Node && e.target.contains(anchor))) this.close();
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    this.#cleanup = () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
      anchor.setAttribute('aria-expanded', 'false');
    };
  }

  #run(item, attr, api) {
    this.close();
    item.run(attr, api);
  }

  close() {
    this.#cleanup?.();
    this.#cleanup = null;
    this.#el?.remove();
    this.#el = null;
  }
}
