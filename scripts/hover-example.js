// Example page script for scripts/screenshot.mjs: select an attribute and show its tooltip.
(async () => {
  const row = document.querySelector('li.attr[data-attr="cell_radius_range"]');
  row.click();
  await new Promise(r => setTimeout(r, 1500));
  const r = row.getBoundingClientRect();
  row.dispatchEvent(new MouseEvent('mouseenter', { clientX: r.left + 40, clientY: r.top + 10 }));
  row.dispatchEvent(new MouseEvent('mousemove', { clientX: r.left - 300, clientY: r.top - 100 }));
  const tt = document.getElementById('tooltip');
  const vals = [...document.querySelectorAll('li.attr')].map(li => li.querySelector('.attr-name').textContent + ' = ' + li.querySelector('.attr-value').textContent);
  return { text: tt.textContent.slice(0, 400), vals: vals.slice(0, 50) };
})()
