// Punto de entrada: router de vistas, estado global, sync con Supabase.
(function () {
  const $ = (id) => document.getElementById(id);
  const Cart = window.Cart;
  const Order = window.Order;
  const Storage = window.Storage;
  const CFG = window.APP_CONFIG || null;

  // Categorías ocultas del catálogo de CLIENTES (reversible: sacar la categoría de
  // la lista para volver a mostrarla). Los productos ocultos siguen visibles y
  // editables en el panel de administración, y NO se borran de la base ni del archivo.
  const CATEGORIAS_OCULTAS = new Set(["farmacia"]);
  // Ids de farmacia para el botón "Repetir último pedido" (los items del historial
  // no traen categoría, solo el id de producto).
  const IDS_FARMACIA = new Set(
    (window.PRODUCTS || []).filter((p) => p.categoria === "farmacia").map((p) => p.id)
  );

  const EMPRESA = {
    razonSocial: "EL SUPER DE LA BEBIDA S.R.L.",
    rubro: "Distribuidora de bebidas",
    cuit: "CUIT: 30-71782512-4",
    ingBrutos: "Ing. Brutos: 30717825124",
    iva: "IVA: RESP. INSCRIPTO",
    direccion: "Domicilio: Miguel David 2119",
    cp: "C.P.: 3100 - Paraná",
    tel: "Tel: 343 518-2883",
    email: "E-Mail: elsuperdelabebida@gmail.com",
  };

  // ── Banner de pedido mínimo (catálogo) ──
  (function initAvisoMinimo() {
    const el = $("aviso-pedido-minimo");
    if (!el) return;
    el.innerHTML =
      '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v4h1"/></svg>' +
      ` Pedido mínimo: <strong>${Order.formatMoney(Order.MIN_PEDIDO)}</strong> — sumá productos hasta alcanzar ese monto.`;
    el.hidden = false;
  })();

  let carrito = Storage.loadCart();
  let pedidoActual = null;
  let modoCatalogo = "local"; // "nube" | "local"
  let modificacion = null; // { id, token, fecha, cliente } — pedido en edición ("Modificar pedido")
  let catalogoListo = false; // catálogo inicial ya renderizado (lo setea initCatalog)
  let cargaEnCurso = null; // promesa de cargarCatalogo() en vuelo — refrescos idempotentes
  let generandoPedido = false; // guard anti doble-submit mientras se re-valida el precio

  const VISTAS = ["vista-catalogo", "vista-carrito", "vista-checkout", "vista-pedido", "vista-mis-pedidos", "vista-admin"];

  function showVista(id) {
    VISTAS.forEach((v) => ($(v).hidden = v !== id));
    if (id === "vista-carrito") {
      CartUI.render($("items-carrito"), $("total-carrito"), carrito, cartHandlers);
      actualizarBotonConfirmar();
      actualizarModoModificacion();
    }
    window.scrollTo({ top: 0 });
  }

  function toast(msg, tipo) {
    const t = $("toast");
    t.textContent = msg;
    t.className = "toast no-print" + (tipo === "error" ? " toast-error" : "");
    t.hidden = false;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => (t.hidden = true), tipo === "error" ? 5000 : 3200);
  }

  function updateContador() {
    $("contador-carrito").textContent = Cart.count(carrito);
  }

  function updateEstado(msg) {
    const el = $("estado-catalogo");
    if (el) el.textContent = msg;
  }

  // Marca el catálogo como "sin conexión": mensaje + clase roja en el footer.
  function marcarOffline(mensaje) {
    updateEstado(mensaje);
    const el = $("estado-catalogo");
    if (el) el.classList.add("estado-offline");
  }

  // Quita la marca de sin conexión cuando la carga de la nube volvió a andar.
  function marcarOnline() {
    const el = $("estado-catalogo");
    if (el) el.classList.remove("estado-offline");
  }

  // ── Helpers de red (js/core/net.js) ──
  // net.js se carga acá mismo (sin tocar index.html): si el script ya llegó por otro
  // lado (window.Net definido) no se duplica. Si no llega a cargar en 10 s, el boot
  // sigue igual: fetchCatalogCloud cae al fetch clásico con timeout, sin reintento.
  function asegurarNet() {
    if (window.Net) return Promise.resolve();
    return new Promise((resolve) => {
      let listo = false;
      const fin = () => {
        if (listo) return;
        listo = true;
        clearTimeout(reloj);
        resolve();
      };
      const reloj = setTimeout(fin, 10000);
      const s = document.createElement("script");
      s.src = "js/core/net.js";
      s.onload = fin;
      s.onerror = fin;
      document.head.appendChild(s);
    });
  }

  // Fetch del catálogo a Supabase: SIEMPRE con cache:"no-store" (frescura de precios),
  // timeout de 12 s y 1 reintento ante rechazo. Si net.js no está, fallback sin retry.
  function fetchCatalogCloud() {
    const url = `${CFG.supabaseUrl}/rest/v1/productos?select=*&order=nombre.asc`;
    const headers = { apikey: CFG.supabaseKey, Authorization: "Bearer " + CFG.supabaseKey };
    const Net = window.Net;
    if (Net && typeof Net.fetchConTimeout === "function") {
      return Net.conReintento(
        () => Net.fetchConTimeout(url, { cache: "no-store", headers }, 12000),
        { intentos: 2, demoraMs: 1500 }
      );
    }
    // Fallback (deploy sin net.js): mismo comportamiento previo, sin reintento.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    return fetch(url, { cache: "no-store", headers, signal: controller.signal })
      .finally(() => clearTimeout(timeout));
  }

  // ── Catálogo: nube primero, caché, luego archivo local ──
  function mapProductoDb(row) {
    return {
      id: row.id,
      nombre: row.nombre,
      marca: row.marca || "",
      categoria: row.categoria || "almacen",
      presentacion: row.presentacion || "",
      unidad: row.unidad || "unidad",
      precio: row.precio,
      enPromo: !!row.en_promo,
      precioAnterior: row.precio_anterior || null,
      retornable: !!row.retornable,
      emoji: row.emoji || "📦",
      imagen: row.imagen || "",
      descripcion: row.descripcion || "",
      activo: row.activo !== false,
      sabores: Array.isArray(row.sabores) ? row.sabores : [],
      sabores_sin_stock: Array.isArray(row.sabores_sin_stock) ? row.sabores_sin_stock : [],
      saboresPromo: Array.isArray(row.sabores_promo) ? row.sabores_promo : [],
      sabores_precios:
        row.sabores_precios && typeof row.sabores_precios === "object" && !Array.isArray(row.sabores_precios)
          ? row.sabores_precios
          : null,
    };
  }

  // Overlay de sabores (js/data/sabores.js): nombres limpios, listas de sabores
  // y entradas absorbidas por una familia. Idempotente: se aplica sobre nube,
  // caché y archivo local para que la vista de clientes sea siempre la misma.
  function aplicarOverlay(productos) {
    const ov = window.SABORES_OVERLAY;
    if (!ov || !Array.isArray(productos)) return (productos || []).filter((p) => !CATEGORIAS_OCULTAS.has(p.categoria));
    const ocultos = new Set(ov.ocultar || []);
    const categorias = ov.categorias || {};
    const cantidades = ov.cantidad || {};
    return productos
      .filter((p) => !ocultos.has(p.id))
      .map((p) => {
        const fam = (ov.familias || {})[p.id];
        const categoria = categorias[p.id] || p.categoria;
        const cant = cantidades[p.id];
        let out = categorias[p.id] ? { ...p, categoria } : p;
        if (fam) {
          // La nube (columna sabores) manda cuando hay datos; si no, el overlay (modo local).
          const desdeDb = Array.isArray(p.sabores) && p.sabores.length > 0;
          out = {
            ...out,
            categoria,
            nombre: desdeDb ? p.nombre : fam.nombre,
            sabores: desdeDb ? p.sabores : fam.sabores,
            activo: fam.activar ? true : p.activo,
            // Precio por sabor: con datos de nube, la columna sabores_precios manda
            // SIEMPRE (si está vacía, el sabor usa el precio general de la nube).
            // El hardcode del overlay (fam.precios) es SOLO modo offline: usarlo
            // online recrearía el bug de precios viejos que no se impactan.
            sabores_precios: desdeDb
              ? (p.sabores_precios && typeof p.sabores_precios === "object" && !Array.isArray(p.sabores_precios) && Object.keys(p.sabores_precios).length
                  ? p.sabores_precios
                  : null)
              : (p.sabores_precios && typeof p.sabores_precios === "object" && !Array.isArray(p.sabores_precios) && Object.keys(p.sabores_precios).length
                  ? p.sabores_precios
                  : (fam.precios || null)),
            saboresLabel: fam.saboresLabel || "",
          };
        }
        if (cant != null) {
          // "Medio cajón": el precio base del producto es el CAJÓN COMPLETO; el medio
          // cajón vale la mitad. La descripción muestra ambas opciones y el selector
          // ofrece "Cajón completo" (= precio) y "Medio cajón" (= precio / 2). Idempotente.
          const medio = "Medio cajón x" + cant;
          const completo = "Cajón completo x" + cant * 2;
          out = {
            ...out,
            cantidadMedio: cant,
            unidad: "", // vacío: el cajón va en la descripción, no se repite en carrito/WhatsApp
            descripcion: completo + " / " + medio,
            sabores: [completo, medio],
            sabores_precios: { [completo]: p.precio, [medio]: p.precio / 2 },
            saboresLabel: "Elegir Cantidad",
          };
        }
        return out;
      })
      .filter((p) => !CATEGORIAS_OCULTAS.has(p.categoria));
  }

  // Idempotente: si ya hay una carga en vuelo, los llamados concurrentes comparten
  // esa misma promesa (un solo fetch a la nube). El orden de respaldo no cambia:
  // nube fresca (cache:"no-store") → localStorage (máx. 15 min) → window.PRODUCTS.
  async function cargarCatalogo() {
    if (cargaEnCurso) return cargaEnCurso;
    cargaEnCurso = cargarCatalogoInterno().finally(() => {
      cargaEnCurso = null;
    });
    return cargaEnCurso;
  }

  async function cargarCatalogoInterno() {
    if (!CFG) {
      updateEstado("Modo local");
      return aplicarOverlay(window.PRODUCTS);
    }
    const cacheKey = "catalogo_cache";
    // Los precios SIEMPRE se piden frescos a la nube: cache:"no-store" impide que el
    // navegador sirva una respuesta HTTP cacheada (causa del bug "a algunos les aparece
    // el precio viejo y a otros no"). La copia en localStorage es SOLO para modo sin
    // conexión y vence a los 15 minutos: nadie queda pegado a un precio viejo más que eso.
    const CACHE_TTL_MS = 15 * 60 * 1000;
    try {
      // fetchConTimeout (12 s) + conReintento (1 reintento): una señal mala no deja
      // el catálogo colgado y los precios siempre salen frescos de la nube.
      const res = await fetchCatalogCloud();
      if (!res.ok) throw new Error("HTTP " + res.status);
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) throw new Error("catálogo vacío");
      const productos = aplicarOverlay(rows.map(mapProductoDb));
      try {
        localStorage.setItem(cacheKey, JSON.stringify({ t: Date.now(), productos }));
      } catch {}
      modoCatalogo = "nube";
      marcarOnline();
      updateEstado("● En línea — precios actualizados");
      return productos;
    } catch {
      try {
        const c = JSON.parse(localStorage.getItem(cacheKey) || "null");
        const cacheFresca = c && typeof c.t === "number" && (Date.now() - c.t) < CACHE_TTL_MS;
        if (cacheFresca && Array.isArray(c.productos) && c.productos.length) {
          marcarOffline("● Sin conexión — precios pueden estar desactualizados");
          return aplicarOverlay(c.productos);
        }
      } catch {}
      marcarOffline("● Sin conexión — catálogo local");
      return aplicarOverlay(window.PRODUCTS);
    }
  }

  // Precios frescos recién bajados de la nube (productoId → producto) para
  // re-validar el carrito al confirmar el pedido. null si no hay nube/conexión.
  async function obtenerPreciosFrescos() {
    if (!CFG) return null;
    try {
      const res = await fetchCatalogCloud();
      if (!res.ok) return null;
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) return null;
      const productos = aplicarOverlay(rows.map(mapProductoDb));
      const mapa = {};
      for (let i = 0; i < productos.length; i++) mapa[productos[i].id] = productos[i];
      return mapa;
    } catch {
      return null;
    }
  }

  // ── Guardar pedido en la nube (además del localStorage) ──
  async function syncPedido(pedido) {
    if (!CFG) return false;
    try {
      const res = await fetch(`${CFG.supabaseUrl}/rest/v1/pedidos`, {
        method: "POST",
        headers: {
          apikey: CFG.supabaseKey,
          Authorization: "Bearer " + CFG.supabaseKey,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({
          id: pedido.id,
          fecha: pedido.fecha,
          cliente: pedido.cliente,
          items: pedido.items,
          total: pedido.total,
          origen: "app",
          token: pedido.token || null,
        }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  // Botón "Confirmar pedido": solo se habilita cuando se alcanza el pedido mínimo
  function actualizarBotonConfirmar() {
    const btn = $("btn-confirmar");
    if (!btn) return;
    const falta = Order.faltanteMinimo(Cart.total(carrito));
    btn.disabled = falta > 0;
    btn.title = falta > 0
      ? `Te faltan ${Order.formatMoney(falta)} para el pedido mínimo de ${Order.formatMoney(Order.MIN_PEDIDO)}`
      : "";
    const lbl = $("btn-confirmar-texto");
    if (lbl) lbl.textContent = modificacion ? "Confirmar modificación" : "Confirmar pedido";
  }

  const cartHandlers = {
    onUpdate(items) {
      carrito = items;
      Storage.saveCart(carrito);
      CartUI.render($("items-carrito"), $("total-carrito"), carrito, cartHandlers);
      updateContador();
      actualizarBotonConfirmar();
    },
    onConfirm() {
      if (modificacion) return confirmarModificacion();
      if (!carrito.length) return toast("El carrito está vacío");
      const falta = Order.faltanteMinimo(Cart.total(carrito));
      if (falta > 0) {
        return toast(`Te faltan ${Order.formatMoney(falta)} para llegar al pedido mínimo de ${Order.formatMoney(Order.MIN_PEDIDO)}`);
      }
      // El registro de datos se pide recién ACA (antes de finalizar el pedido):
      // la app se abre libre para navegar y ver precios/productos. Al registrarse,
      // sigue directo al checkout; si cancela, vuelve al carrito.
      if (!Auth.getSession() && !Storage.loadCliente()) {
        LoginCliente.mostrar({
          editar: false,
          continuar: () => showVista("vista-checkout"),
          cancelar: () => showVista("vista-carrito"),
        });
        return;
      }
      showVista("vista-checkout");
    },
  };

  // ── Catálogo ──
  function initCatalog(productos) {
    CatalogUI.init({
      grid: $("grilla-productos"),
      searchInput: $("busqueda"),
      chips: $("chips-categorias"),
      resultados: $("resultados-catalogo"),
      promos: $("seccion-promos"),
      carruselPromos: $("carrusel-promos"),
      modalSabores: $("modal-sabores"),
      modalSaboresTitulo: $("modal-sabores-titulo"),
      modalSaboresSub: $("modal-sabores-sub"),
      modalSaboresLista: $("modal-sabores-lista"),
      modalSaboresTotal: $("modal-sabores-total"),
      btnConfirmarSabores: $("btn-confirmar-sabores"),
      productos,
      onAdd(producto) {
        carrito = Cart.addItem(carrito, producto);
        Storage.saveCart(carrito);
        updateContador();
        CatalogUI.refresh(productos);
        toast(`"${producto.nombre}" agregado al pedido`);
      },
      onRemove(producto) {
        carrito = Cart.removeItem(carrito, producto.id);
        Storage.saveCart(carrito);
        updateContador();
        CatalogUI.refresh(productos);
        toast(`"${producto.nombre}" quitado del pedido`);
      },
      cantidadEnCarrito(id, sabor) {
        const linea = Cart.find(carrito, id, sabor);
        return linea ? linea.cantidad : 0;
      },
      onAddSabores(producto, seleccion) {
        seleccion.forEach(({ sabor, cantidad, precio, precioAnterior }) => {
          carrito = Cart.addItem(carrito, producto, cantidad, sabor, precio != null ? precio : null, precioAnterior != null ? precioAnterior : null);
        });
        Storage.saveCart(carrito);
        updateContador();
        const unidades = seleccion.reduce((s, x) => s + x.cantidad, 0);
        toast(`${unidades} unidad${unidades === 1 ? "" : "es"} de "${producto.nombre}" agregada${unidades === 1 ? "" : "s"} al pedido`);
      },
    });
    catalogoListo = true;
  }

  // ── Refresco automático del catálogo (frescura de precios) ──
  // Idempotente: cargarCatalogo comparte la carga en vuelo, así que un refresco que
  // coincide con otro fetch no duplica la petición. Nunca corre antes del boot
  // (catalogoListo) ni dentro del admin (que maneja su propia lista de productos).
  function enPanelAdmin() {
    const admin = $("vista-admin");
    return !!admin && !admin.hidden;
  }

  async function refrescarCatalogo() {
    if (!catalogoListo || enPanelAdmin()) return;
    try {
      const productos = await cargarCatalogo();
      if (productos && Array.isArray(productos)) CatalogUI.refresh(productos);
    } catch {
      /* si algo falla, el próximo refresco (visibilidad o interval) lo reintenta */
    }
  }

  // Al volver a la pestaña, refrescar los precios (la gente suele dejar la app abierta).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    refrescarCatalogo();
  });

  // Cada 10 minutos, y SOLO con la pestaña visible: refresco de precios en segundo plano.
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    refrescarCatalogo();
  }, 10 * 60 * 1000);

  // ── Checkout ──
  CheckoutUI.init({
    form: $("form-cliente"),
    nombreInput: $("cliente-nombre"),
    direccionInput: $("cliente-direccion"),
    nroClienteInput: $("cliente-nro"),
    aviso: $("aviso-repetir"),
    btnRepetir: $("btn-repetir"),
    loadOrders: Storage.loadOrders,
    loadCliente: Storage.loadCliente,
    saveCliente: Storage.saveCliente,
    supabaseUrl: CFG.supabaseUrl,
    supabaseKey: CFG.supabaseKey,
    async onGenerar(cliente) {
      if (generandoPedido) return; // anti doble-submit mientras se re-valida
      generandoPedido = true;
      try {
        // Re-valida los precios contra la nube ANTES de armar el pedido: así el
        // pedido sale SIEMPRE con el precio actual, no con el que el carrito tenía
        // guardado (causa raíz de los pedidos con precio viejo).
        const mapa = await obtenerPreciosFrescos();
        if (mapa) {
          const Precios = window.Precios;
          if (Precios && typeof Precios.AplicarPreciosFrescos === "function") {
            carrito = Precios.AplicarPreciosFrescos(carrito, mapa);
          }
          // Bloquea el pedido si algo quedó sin stock (producto o sabor): lo sin
          // stock NO se puede ordenar bajo ningún punto de vista.
          const sinStock =
            Precios && typeof Precios.SinStockEnCarrito === "function"
              ? Precios.SinStockEnCarrito(carrito, mapa)
              : [];
          if (sinStock.length) {
            toast("Sin stock: " + sinStock.join(", ") + ". Sacalo del carrito para continuar.", "error");
            return;
          }
          Storage.saveCart(carrito);
          updateContador();
        } else if (CFG) {
          toast("Sin conexión: no se pudieron verificar los precios", "error");
        }
        pedidoActual = Order.buildOrder(cliente, carrito, new Date(), generarToken());
        Storage.saveOrder(pedidoActual);
        // NOTA: el cliente ya NO se guarda acá — lo guarda el registro único (LoginUI)
        // en la clave "cliente" con nombre/apellido separados. Guardarlo de nuevo pisaría
        // el apellido con el nombre combinado.
        carrito = [];
        Storage.saveCart(carrito);
        updateContador();
        renderPedido();
        showVista("vista-pedido");
        toast("Pedido generado correctamente");
        syncPedido(pedidoActual).then((ok) => {
          if (ok) toast("Pedido guardado en la nube ✔");
          else toast("Pedido guardado solo en este dispositivo");
        });
      } finally {
        generandoPedido = false;
      }
    },
    onRepetir(items) {
      const reemplazar =
        carrito.length === 0 ||
        window.confirm("¿Reemplazar el carrito actual por el último pedido del cliente?");
      if (!reemplazar) return;
      carrito = items
        .filter((i) => !IDS_FARMACIA.has(i.productoId))
        .map((i) => ({ ...i }));
      Storage.saveCart(carrito);
      updateContador();
      showVista("vista-carrito");
      toast("Último pedido del cliente cargado en el carrito");
    },
  });


  // ── Modificar Pedido (cliente): agregar/quitar productos hasta las 23:59 del día ──
  function generarToken() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
    return "tok-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  function actualizarModoModificacion() {
    const banner = $("aviso-modificacion");
    if (banner) {
      const txt = $("aviso-modificacion-texto");
      if (modificacion) {
        txt.textContent = `Modificando el pedido Nº ${modificacion.id} — agregá, quitá o cambiá cantidades. Tenés hasta las 23:59 de hoy.`;
        banner.hidden = false;
      } else {
        banner.hidden = true;
      }
    }
    actualizarBotonConfirmar();
  }

  function cancelarModificacion() {
    modificacion = null;
    carrito = [];
    Storage.saveCart(carrito);
    updateContador();
    actualizarModoModificacion();
  }

  function iniciarModificacion(orden) {
    if (!orden || !orden.token || !Order.puedeModificarse(orden.fecha)) {
      toast("Este pedido ya no se puede modificar (el plazo es hasta las 23:59 del día del pedido)", "error");
      return;
    }
    modificacion = { id: orden.id, token: orden.token, fecha: orden.fecha, cliente: orden.cliente };
    carrito = (orden.items || []).map((i) => ({ ...i }));
    Storage.saveCart(carrito);
    updateContador();
    actualizarModoModificacion();
    CartUI.render($("items-carrito"), $("total-carrito"), carrito, cartHandlers);
    showVista("vista-carrito");
    toast(`Modificando el pedido Nº ${orden.id} — tenés hasta las 23:59`);
  }

  async function modificarEnNube(pedido) {
    if (!CFG) return false;
    try {
      const res = await fetch(`${CFG.supabaseUrl}/rest/v1/rpc/modificar_pedido`, {
        method: "POST",
        headers: {
          apikey: CFG.supabaseKey,
          Authorization: "Bearer " + CFG.supabaseKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          p_id: pedido.id,
          p_token: pedido.token,
          p_items: pedido.items,
          p_total: pedido.total,
        }),
      });
      if (!res.ok) return false;
      return (await res.text()).trim() === "true";
    } catch {
      return false;
    }
  }

  async function confirmarModificacion() {
    if (!modificacion) return;
    if (!carrito.length) return toast("El pedido no puede quedar vacío", "error");
    const falta = Order.faltanteMinimo(Cart.total(carrito));
    if (falta > 0) {
      return toast(`Te faltan ${Order.formatMoney(falta)} para llegar al pedido mínimo de ${Order.formatMoney(Order.MIN_PEDIDO)}`, "error");
    }
    if (!Order.puedeModificarse(modificacion.fecha)) {
      cancelarModificacion();
      showVista("vista-carrito");
      return toast("El plazo para modificar venció (hasta las 23:59 del día del pedido)", "error");
    }
    const nuevo = Order.buildModificacion(modificacion, carrito);
    const ok = await modificarEnNube(nuevo);
    if (!ok) return toast("No se pudo modificar el pedido — probá de nuevo en un momento", "error");
    Storage.updateOrder(nuevo);
    pedidoActual = nuevo;
    modificacion = null;
    carrito = [];
    Storage.saveCart(carrito);
    updateContador();
    actualizarModoModificacion();
    renderPedido();
    showVista("vista-pedido");
    toast("Pedido modificado — mandalo de nuevo por WhatsApp para que el negocio vea la lista final");
  }

  // ── Registro único del cliente (login de datos) ──
  // Al guardar, persiste y deja el checkout pre-rellenado con sus datos.
  function aplicarClienteGuardado(cliente) {
    Storage.saveCliente(cliente);
    const nom = $("cliente-nombre");
    const dir = $("cliente-direccion");
    const nro = $("cliente-nro");
    if (nom) nom.value = window.Cliente.nombreCompleto(cliente);
    if (dir) dir.value = cliente.direccion || "";
    if (nro) nro.value = cliente.nroCliente || "";
    toast("Tus datos quedaron guardados en este dispositivo ✔");
  }

  const LoginCliente = LoginUI.init({
    modal: $("modal-registro"),
    form: $("form-registro"),
    nroInput: $("reg-nro"),
    nombreInput: $("reg-nombre"),
    apellidoInput: $("reg-apellido"),
    direccionInput: $("reg-direccion"),
    verificadoBox: $("reg-verificado"),
    errorBox: $("reg-error"),
    btnWa: $("reg-btn-wa"),
    btnGuardar: $("reg-btn-guardar"),
    btnCancelar: $("reg-btn-cancelar"),
    supabaseUrl: CFG.supabaseUrl,
    supabaseKey: CFG.supabaseKey,
    loadCliente: Storage.loadCliente,
    saveCliente: Storage.saveCliente,
    onGuardado: aplicarClienteGuardado,
  });

  $("btn-editar-datos").addEventListener("click", () => {
    LoginCliente.mostrar({ editar: true });
  });

  // ── Navegación global ──
  $("btn-carrito").addEventListener("click", () => showVista("vista-carrito"));
  $("btn-seguir-comprando").addEventListener("click", () => showVista("vista-catalogo"));
  $("btn-confirmar").addEventListener("click", cartHandlers.onConfirm);
  $("btn-volver-carrito").addEventListener("click", () => showVista("vista-carrito"));
  $("btn-nuevo-pedido").addEventListener("click", () => {
    if (modificacion) {
      if (!window.confirm("¿Salir de la modificación del pedido actual?")) return;
      cancelarModificacion();
    }
    showVista("vista-catalogo");
  });
  $("btn-imprimir").addEventListener("click", () => {
    if (pedidoActual) imprimirRemitos([pedidoActual]);
  });
  $("btn-modificar").addEventListener("click", () => {
    if (pedidoActual) iniciarModificacion(pedidoActual);
  });
  $("btn-cancelar-modificacion").addEventListener("click", () => {
    cancelarModificacion();
    showVista("vista-catalogo");
  });

  // ── Botones "Volver" genéricos (data-volver) ──
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-volver]");
    if (b && b.dataset.volver) showVista(b.dataset.volver);
  });

  // ── Mis pedidos (búsqueda por Nº + nombre, nube + local) ──
  $("btn-mis-pedidos").addEventListener("click", () => {
    const prev = Storage.loadCliente();
    if (prev) {
      if (prev.nroCliente) $("mp-nro").value = prev.nroCliente;
      if (prev.nombre) $("mp-nombre").value = prev.nombre;
    }
    showVista("vista-mis-pedidos");
    if ($("mp-nro").value.trim()) buscarMisPedidos();
  });
  $("btn-mp-buscar").addEventListener("click", buscarMisPedidos);
  ["mp-nro", "mp-nombre"].forEach((id) =>
    $(id).addEventListener("keydown", (e) => {
      if (e.key === "Enter") buscarMisPedidos();
    })
  );
  // Guardar el Nº apenas se escribe (pedido de Lisandro vía Tincho, 25/09):
  // queda cargado para la próxima, igual que en el checkout.
  $("mp-nro").addEventListener("change", () => {
    const nro = $("mp-nro").value.trim();
    if (!nro) return;
    const prev = Storage.loadCliente() || {};
    if (String(prev.nroCliente || "") !== nro) Storage.saveCliente({ ...prev, nroCliente: nro });
  });
  $("mis-pedidos-lista").addEventListener("click", (e) => {
    const modBtn = e.target.closest("[data-mod-id]");
    if (modBtn) {
      const orden = misPedidosActuales.find((o) => o.id === modBtn.dataset.modId);
      if (orden) iniciarModificacion(orden);
      return;
    }
    const verBtn = e.target.closest("[data-ver-id]");
    if (verBtn) {
      const orden = misPedidosActuales.find((o) => o.id === verBtn.dataset.verId);
      if (orden) mostrarRemitoPedido(orden);
    }
  });

  // ── Copiar a WhatsApp ──
  $("btn-copiar").addEventListener("click", async () => {
    if (!pedidoActual) return;
    const texto = Order.toWhatsAppText(pedidoActual, pedidoActual.modificado);
    try {
      await navigator.clipboard.writeText(texto);
      toast("Pedido copiado al portapapeles");
    } catch {
      const ta = document.createElement("textarea");
      ta.value = texto;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      toast("Pedido copiado al portapapeles");
    }
  });

  // ── Enlace WhatsApp (wa.me) ──
  function waLink(tel, texto) {
    let d = (tel || "").replace(/\D/g, "");
    if (!d) return null;
    if (d.startsWith("0")) d = "54" + d.slice(1);
    else if (d.length === 10) d = "54" + d;
    return `https://wa.me/${d}?text=${encodeURIComponent(texto)}`;
  }

  // ── Vista de pedido: remito + historial ──
  // Escapa texto para HTML: los nombres/direcciones de cliente vienen del pedido
  // (cualquier texto) y se renderizan con innerHTML — sin esc() serían XSS.
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  function remitoHTML(p) {
    const rows = p.items
      .map(
        (it) => `
        <tr>
          <td>${esc(it.nombre)}</td>
          <td class="num">${it.cantidad}</td>
          <td class="num">${Order.formatMoney(it.precioUnit)}</td>
          <td class="num">${Order.formatMoney(it.precioUnit * it.cantidad)}</td>
        </tr>`
      )
      .join("");
    const ret = Order.envasesRetornables(p.items);
    return `
      <div class="remito-head">
        <div class="remito-emisor">
          <div class="remito-razon">${EMPRESA.razonSocial}</div>
          <div class="remito-sub">${EMPRESA.rubro}</div>
          <div class="remito-sub">${EMPRESA.direccion}</div>
          <div class="remito-sub">${EMPRESA.cp}</div>
          <div class="remito-sub">${EMPRESA.tel}</div>
          <div class="remito-sub">${EMPRESA.email}</div>
          <div class="remito-sub remito-iva">${EMPRESA.iva}</div>
        </div>
        <div class="remito-tipo">
          <div class="remito-tipo-caja">X</div>
          <div class="remito-tipo-texto">NO VALIDO COMO FACTURA</div>
        </div>
        <div class="remito-num">
          <div class="remito-doc">Pedido</div>
          <div class="remito-id">${p.id}</div>
          <div class="remito-sub">Fecha: ${Order.formatDate(p.fecha)}</div>
          <div class="remito-sub">${EMPRESA.cuit}</div>
          <div class="remito-sub">${EMPRESA.ingBrutos}</div>
        </div>
      </div>
      <div class="remito-cliente">
        <strong>Cliente:</strong> ${esc(p.cliente.nombre)}${p.cliente.nroCliente ? " · Nº " + esc(p.cliente.nroCliente) : ""}${p.cliente.direccion ? " · " + esc(p.cliente.direccion) : ""}
      </div>
      <table class="remito-tabla">
        <thead>
          <tr><th>Descripción</th><th class="num">Cant.</th><th class="num">P. unit.</th><th class="num">Subtotal</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="remito-total">
        <span class="detalle">${p.items.length} items${ret ? " · Envases retornables: " + ret : ""}</span>
        <strong>${Order.formatMoney(p.total)}</strong>
      </div>
      <div class="remito-pie">CONTROLE SU MERCADERIA NO HAY RECLAMO</div>`;
  }

  function renderPedido() {
    if (!pedidoActual) return;
    $("resumen-pedido").innerHTML = remitoHTML(pedidoActual);
    const link = waLink(pedidoActual.cliente.telefono, Order.toWhatsAppText(pedidoActual, pedidoActual.modificado));
    const btn = $("btn-wa");
    if (link) {
      btn.href = link;
      btn.removeAttribute("disabled");
    } else {
      btn.removeAttribute("href");
      btn.setAttribute("disabled", "disabled");
    }
    const btnMod = $("btn-modificar");
    if (btnMod) btnMod.hidden = !(pedidoActual.token && Order.puedeModificarse(pedidoActual.fecha));
    renderHistorial();
  }

  function renderHistorial() {
    const orders = Storage.loadOrders().slice().reverse().slice(0, 10);
    $("lista-historial").innerHTML = orders.length
      ? orders
          .map(
            (o) =>
              `<li><span><strong>${esc(o.cliente.nombre)}</strong> · ${Order.formatDate(o.fecha)} · ${o.items.length} items` +
              (o.token && Order.puedeModificarse(o.fecha)
                ? ` <button type="button" class="btn small outline hist-modificar" data-mod-id="${o.id}">✏️ Modificar</button>`
                : "") +
              `</span><strong>${Order.formatMoney(o.total)}</strong></li>`
          )
          .join("")
      : "<li>Sin pedidos registrados.</li>";
  }

  $("lista-historial").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-mod-id]");
    if (!btn) return;
    const orden = Storage.loadOrders().find((o) => o.id === btn.dataset.modId);
    if (orden) iniciarModificacion(orden);
  });

  // ── Mis pedidos ──
  let misPedidosActuales = [];

  async function buscarMisPedidos() {
    const nro = $("mp-nro").value.trim();
    // El Nº también se guarda al buscar (Enter o botón, sin necesidad de blur).
    if (nro) {
      const prev = Storage.loadCliente() || {};
      if (String(prev.nroCliente || "") !== nro) Storage.saveCliente({ ...prev, nroCliente: nro });
    }
    const nombre = $("mp-nombre").value.trim();
    const locales = Storage.loadOrders();

    if (!nro) {
      misPedidosActuales = Order.fusionarPedidos(locales, []);
      if (!locales.length) {
        renderMisPedidos("Ingresá el Nº de cliente para ver sus pedidos.");
      } else {
        renderMisPedidos(null);
        toast("Sin Nº ingresado — mostrando los pedidos de este dispositivo");
      }
      return;
    }

    const nn = Order.normalizarTexto(nombre);
    const localesFiltrados = locales.filter(
      (o) =>
        Order.normalizarTexto(o.cliente && o.cliente.nroCliente) === Order.normalizarTexto(nro) &&
        (!nn || Order.nombreCoincide(nombre, o.cliente && o.cliente.nombre))
    );

    let nube = [];
    let nubeOk = false;
    if (CFG) {
      try {
        const res = await fetch(`${CFG.supabaseUrl}/rest/v1/rpc/mis_pedidos`, {
          method: "POST",
          headers: {
            apikey: CFG.supabaseKey,
            Authorization: "Bearer " + CFG.supabaseKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ p_nro: nro, p_nombre: nombre }),
        });
        if (res.ok) {
          const data = await res.json();
          nube = Array.isArray(data) ? data : [];
          nubeOk = true;
        }
      } catch {
        /* sin conexión */
      }
    }

    misPedidosActuales = Order.fusionarPedidos(localesFiltrados, nube);
    renderMisPedidos(null);
    if (!nubeOk) toast("Sin conexión — mostrando solo los pedidos de este dispositivo");
  }

  function renderMisPedidos(msg) {
    const lista = $("mis-pedidos-lista");
    const resumen = $("mis-pedidos-resumen");
    if (resumen) resumen.hidden = true;
    if (msg) {
      lista.innerHTML = `<li>${msg}</li>`;
      return;
    }
    if (!misPedidosActuales.length) {
      lista.innerHTML = "<li>No hay pedidos para esa búsqueda.</li>";
      return;
    }
    // Resumen del historial completo del cliente: cuántos pedidos + total acumulado.
    const totalAcumulado = misPedidosActuales.reduce((s, o) => s + (Number(o.total) || 0), 0);
    if (resumen) {
      resumen.textContent =
        `${misPedidosActuales.length} pedido${misPedidosActuales.length === 1 ? "" : "s"} encontrado${misPedidosActuales.length === 1 ? "" : "s"} · total acumulado ${Order.formatMoney(totalAcumulado)}`;
      resumen.hidden = false;
    }
    lista.innerHTML = misPedidosActuales
      .map(
        (o) =>
          `<li><span><strong>${esc(o.cliente.nombre)}</strong> · Nº ${o.id} · ${Order.formatDate(o.fecha)} · ${o.items.length} items` +
          ` <button type="button" class="btn small outline" data-ver-id="${o.id}">👁 Ver pedido</button>` +
          (o.token && Order.puedeModificarse(o.fecha)
            ? ` <button type="button" class="btn small outline" data-mod-id="${o.id}">✏️ Modificar</button>`
            : "") +
          `</span><strong>${Order.formatMoney(o.total)}</strong></li>`
      )
      .join("");
  }

  /** Muestra el remito completo del pedido en el modal "Ver pedido" (sin imprimir). */
  function mostrarRemitoPedido(p) {
    if (!p) return;
    $("ver-pedido-contenido").innerHTML = `<div class="pedido-hoja">${remitoHTML(p)}</div>`;
    $("modal-ver-pedido").hidden = false;
  }

  // Impresión de remitos (la usa el botón "Imprimir / PDF" del checkout).
  function imprimirRemitos(pedidos) {
    if (!pedidos || !pedidos.length) {
      toast("No hay pedidos para imprimir", "error");
      return;
    }
    toast(`Imprimiendo ${pedidos.length} pedido${pedidos.length === 1 ? "" : "s"}…`);
    $("zona-impresion").innerHTML = pedidos
      .map((p) => `<div class="pedido-hoja">${remitoHTML(p)}</div>`)
      .join("");
    window.print();
  }

  // ── Pestañas del admin (Productos | Reparto | Clientes) ──
  function mostrarPanelAdmin(panel) {
    $("panel-productos").hidden = panel !== "productos";
    $("panel-reparto").hidden = panel !== "reparto";
    $("panel-clientes").hidden = panel !== "clientes";
    $("panel-carrusel").hidden = panel !== "carrusel";
    $("tab-productos").classList.toggle("active", panel === "productos");
    $("tab-reparto").classList.toggle("active", panel === "reparto");
    $("tab-clientes").classList.toggle("active", panel === "clientes");
    $("tab-carrusel").classList.toggle("active", panel === "carrusel");
    if (panel === "reparto") Reparto.cargar().catch(() => toast("No se pudieron cargar los pedidos de reparto", "error"));
    if (panel === "clientes") {
      ClientesUI.cargar()
        .then(() => ClientesUI.render(""))
        .catch(() => toast("No se pudieron cargar los clientes", "error"));
    }
    if (panel === "carrusel") {
      CarruselUI.cargar()
        .then(() => CarruselUI.render())
        .catch(() => toast("No se pudieron cargar los productos del carrusel", "error"));
    }
  }

  $("tab-productos").addEventListener("click", () => mostrarPanelAdmin("productos"));
  $("tab-reparto").addEventListener("click", () => mostrarPanelAdmin("reparto"));
  $("tab-clientes").addEventListener("click", () => mostrarPanelAdmin("clientes"));
  $("tab-carrusel").addEventListener("click", () => mostrarPanelAdmin("carrusel"));

  $("btn-ver-pedido-cerrar").addEventListener("click", () => {
    $("modal-ver-pedido").hidden = true;
  });
  $("modal-ver-pedido").addEventListener("click", (e) => {
    if (e.target === $("modal-ver-pedido")) $("modal-ver-pedido").hidden = true;
  });

  // ── Modo administrador (login real con Supabase Auth) ──
  function entrarAdmin() {
    $("modal-admin").hidden = true;
    $("admin-error").hidden = true;
    $("admin-quien").textContent = "Conectado como " + (Auth.email() || "");
    showVista("vista-admin");
    AdminUI.cargar()
      .then(() => AdminUI.render(""))
      .catch(() => toast("No se pudo cargar la lista de productos"));
  }

  $("btn-admin").addEventListener("click", () => {
    if (Auth.getSession()) {
      entrarAdmin();
      return;
    }
    $("admin-error").hidden = true;
    $("admin-pass").value = "";
    $("modal-admin").hidden = false;
    $("admin-email").focus();
  });

  async function intentarLogin() {
    const email = $("admin-email").value.trim();
    const pass = $("admin-pass").value;
    if (!email || !pass) return;
    $("admin-error").hidden = true;
    const r = await Auth.login(email, pass);
    if (!r.ok) {
      $("admin-error").textContent = r.error;
      $("admin-error").hidden = false;
      return;
    }
    $("admin-pass").value = "";
    entrarAdmin();
  }
  $("btn-admin-login").addEventListener("click", intentarLogin);
  ["admin-email", "admin-pass"].forEach((id) =>
    $(id).addEventListener("keydown", (e) => {
      if (e.key === "Enter") intentarLogin();
    })
  );
  $("btn-admin-cancelar").addEventListener("click", () => {
    $("modal-admin").hidden = true;
    $("admin-error").hidden = true;
  });

  AdminUI.init({ lista: $("lista-admin"), busqueda: $("admin-busqueda"), toast });
  Reparto.init({ toast, verPedido: (p) => mostrarRemitoPedido(p), imprimirBoleta: (p) => imprimirRemitos([p]) });
  ClientesUI.init({ lista: $("lista-clientes"), busqueda: $("cliente-busqueda"), toast });
  CarruselUI.init({ lista: $("lista-carrusel"), listaAgregar: $("lista-carrusel-agregar"), busqueda: $("carrusel-busqueda"), toast });

  $("btn-admin-cerrar").addEventListener("click", () => {
    Auth.logout();
    toast("Sesión cerrada");
    showVista("vista-catalogo");
  });

  $("btn-admin-salir").addEventListener("click", async () => {
    showVista("vista-catalogo");
    const productos = await cargarCatalogo();
    CatalogUI.refresh(productos);
    toast("Catálogo actualizado con los últimos cambios");
  });

  // ── Inicio (async: primero el catálogo) ──
  (async function boot() {
    updateContador();
    await asegurarNet(); // js/core/net.js antes de la primera carga (timeout de seguridad 10 s)
    const productos = await cargarCatalogo();
    initCatalog(productos);
    showVista("vista-catalogo");
    // Limpia el registro viejo ("cliente"): todos los dispositivos que ya usaban
    // la app quedan sin registro y les aparece el login de datos al finalizar el pedido.
    Storage.removeLegacyCliente();
  })();
})();
