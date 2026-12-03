// Gestión del carrusel de promos (admin): ver qué está en el carrusel, quitar y agregar.
// El carrusel de la app muestra los productos con en_promo = true. Acá se curan
// desde el admin sin andar buscando producto por producto.
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.CarruselUI = factory();
})(typeof window !== "undefined" ? window : globalThis, function () {
  let productos = [];       // todos los productos (para el buscador)
  let listaEl = null;       // contenedor "en el carrusel"
  let listaAgregarEl = null; // contenedor de resultados del buscador
  let busqEl = null;
  let toastFn = () => {};
  let filtro = "";

  const API = () => window.APP_CONFIG;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  async function headersAuth(conJson) {
    const cfg = API();
    const h = { apikey: cfg.supabaseKey };
    const t = await window.Auth.token();
    if (t) h.Authorization = "Bearer " + t;
    if (conJson) h["Content-Type"] = "application/json";
    return h;
  }

  async function cargar() {
    const cfg = API();
    const res = await fetch(
      `${cfg.supabaseUrl}/rest/v1/productos?select=*&order=nombre.asc`,
      { headers: await headersAuth(false) }
    );
    if (!res.ok) throw new Error("HTTP " + res.status);
    productos = await res.json();
  }

  function enCarrusel() {
    return productos.filter((p) => p.en_promo === true);
  }

  function disponibles() {
    const q = (filtro || "").trim().toLowerCase();
    if (!q) return [];
    return productos
      .filter((p) => p.en_promo !== true && (p.nombre + " " + (p.marca || "")).toLowerCase().includes(q))
      .slice(0, 20);
  }

  function thumbHTML(p) {
    return p.imagen
      ? `<img class="thumb" src="${p.imagen}" alt="" onerror="this.remove()">`
      : `<span class="thumb">${p.emoji || "📦"}</span>`;
  }

  function filaCarrusel(p) {
    return `<div class="fila-admin" data-id="${p.id}">
      ${thumbHTML(p)}
      <div class="info">
        <div class="nombre">${esc(p.nombre)}</div>
        <div class="detalle">${p.marca ? esc(p.marca) + " · " : ""}${Order.formatMoney(p.precio)}</div>
      </div>
      <div class="acciones">
        <button class="btn small secondary" data-accion="quitar">Quitar del carrusel</button>
      </div>
    </div>`;
  }

  function filaDisponible(p) {
    return `<div class="fila-admin" data-id="${p.id}">
      ${thumbHTML(p)}
      <div class="info">
        <div class="nombre">${esc(p.nombre)}</div>
        <div class="detalle">${p.marca ? esc(p.marca) + " · " : ""}${Order.formatMoney(p.precio)}</div>
      </div>
      <div class="acciones">
        <button class="btn small primary" data-accion="agregar">Agregar al carrusel</button>
      </div>
    </div>`;
  }

  function render() {
    const en = enCarrusel();
    listaEl.innerHTML = en.length
      ? `<p class="admin-ayuda">En el carrusel ahora (${en.length}):</p>` + en.map(filaCarrusel).join("")
      : '<p class="carrito-vacio">El carrusel está vacío.</p>';
    const disp = disponibles();
    listaAgregarEl.innerHTML = filtro.trim()
      ? disp.length
        ? disp.map(filaDisponible).join("")
        : '<p class="carrito-vacio">No hay productos que coincidan (o ya están todos en el carrusel).</p>'
      : "";
  }

  async function quitar(pid) {
    const p = productos.find((x) => x.id === pid);
    if (!p) return;
    const tieneSabores = Array.isArray(p.sabores) && p.sabores.length > 0;
    await patch(
      pid,
      tieneSabores ? { en_promo: false, sabores_promo: [] } : { en_promo: false },
      `"${p.nombre}" salió del carrusel`
    );
  }

  async function agregar(pid) {
    const p = productos.find((x) => x.id === pid);
    if (!p) return;
    const tieneSabores = Array.isArray(p.sabores) && p.sabores.length > 0;
    const body = { en_promo: true };
    if (tieneSabores) {
      // promo por sabor: cada sabor a su precio actual (el precio de promo se
      // edita después en la pestaña Productos).
      body.sabores_promo = p.sabores.map((s) => {
        const precio =
          p.sabores_precios && p.sabores_precios[s] != null ? p.sabores_precios[s] : p.precio;
        return { sabor: s, precio };
      });
    }
    await patch(pid, body, `"${p.nombre}" entró al carrusel`);
  }

  async function patch(pid, body, msg) {
    const cfg = API();
    const h = await headersAuth(true);
    if (!h.Authorization) {
      toastFn("Sesión vencida — cerrá sesión y volvé a entrar", "error");
      return;
    }
    let res;
    try {
      res = await fetch(`${cfg.supabaseUrl}/rest/v1/productos?id=eq.${encodeURIComponent(pid)}`, {
        method: "PATCH",
        // return=representation + verificación: si RLS rechaza en silencio,
        // la respuesta viene [] y NO hay que fingir éxito (bug viejo "✔ guardado").
        headers: { ...h, Prefer: "return=representation" },
        body: JSON.stringify(body),
      });
    } catch {
      toastFn("Error de red — no se guardó. Probá de nuevo", "error");
      return;
    }
    if (!res.ok) {
      const noAuth = res.status === 401 || res.status === 403;
      toastFn(
        noAuth ? "No autorizado — cerrá sesión y volvé a entrar" : "Error al guardar (HTTP " + res.status + ")",
        "error"
      );
      return;
    }
    let filas;
    try {
      filas = await res.json();
    } catch {
      filas = null;
    }
    if (!Array.isArray(filas) || filas.length === 0) {
      toastFn("El cambio NO se guardó: esta cuenta no tiene permiso de admin", "error");
      return;
    }
    const idx = productos.findIndex((x) => x.id === pid);
    if (idx >= 0) productos[idx] = { ...productos[idx], ...body };
    render();
    toastFn("✔ " + msg);
  }

  function init(o) {
    listaEl = o.lista;
    listaAgregarEl = o.listaAgregar;
    busqEl = o.busqueda;
    toastFn = o.toast || toastFn;

    busqEl.addEventListener("input", (e) => {
      filtro = e.target.value;
      render();
    });

    listaEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-accion]");
      if (!btn) return;
      const fila = btn.closest("[data-id]");
      if (!fila) return;
      if (btn.dataset.accion === "quitar") quitar(fila.dataset.id);
    });

    listaAgregarEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-accion]");
      if (!btn) return;
      const fila = btn.closest("[data-id]");
      if (!fila) return;
      if (btn.dataset.accion === "agregar") agregar(fila.dataset.id);
    });
  }

  return { init, cargar, render };
});
