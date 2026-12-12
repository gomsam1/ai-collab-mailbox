/* eunho-fx 1.0.0 · eunho-fx-plus 1.1.0. See the adjacent MIT notices. */
(() => {
  const fx = window.EunhoFX;
  if (!fx) return;
  fx.auto({
    magnetic: ".btn-primary, .action-row > a.btn",
    light: ".hero-card, .room-card, .settings-card, .flow-card, .pwa-guide-card, .doc-section, .banner",
  });
  fx.settleOn?.(document.getElementById("sheet-root"), {
    children: ".sheet-backdrop", panel: ".sheet-panel", backdrop: ".sheet-backdrop",
  });
})();
