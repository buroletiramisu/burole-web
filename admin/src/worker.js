// Burolé Admin: login con usuario y contraseña, sesiones y datos (pedidos, clientes, tareas, ajustes) en D1.
// Secreto extra: SHEET_TOKEN (clave larga que comparte con el Apps Script del Google Sheet, ver admin/sheet/README.md)
// Variable SHEET_WEBAPP_URL (wrangler.jsonc): app web del Apps Script; con ella los cambios del panel se escriben en el Sheet
// Secretos del Worker: ADMIN_USER y ADMIN_HASH ("salt:hash" PBKDF2-SHA256, 100.000 iteraciones). Nunca la contraseña en texto.

const COOKIE = 'burole_admin';
const SESION_DIAS = 14;
const PUBLICAS = ['/login', '/favicon.svg', '/robots.txt'];
const TIPOS = ['pedido', 'cliente', 'tarea', 'config', 'gasto', 'aviso'];

// ===== Avisos (campanita del panel) =====
// Se guardan en la base (kind 'aviso') así se ven iguales en el celu y en la compu, y se borran para todos.
// El id es fijo por pedido (pd_<id>): si el mismo pedido llega por dos caminos (web y Sheet) queda un solo aviso.
function stmtAvisoPedido(db, ped, prods, web) {
  const nombres = new Map((prods || PROD_BASE).map((x) => [x.id, x.nombre]));
  const det = Object.entries(ped.items || {}).filter(([, n]) => n > 0).map(([pid, n]) => n + '× ' + (nombres.get(pid) || pid)).join(', ');
  const f = String(ped.fecha || '').split('-');
  const aviso = {
    id: 'pd_' + ped.id, pid: ped.id, tipo: web ? 'web' : 'sheet', t: Date.now(),
    titulo: web ? 'Nuevo pedido por la web' : 'Se agregó un pedido desde el Sheet',
    texto: [ped.cliente || 'Sin nombre', det, f.length === 3 ? 'entrega ' + +f[2] + '/' + +f[1] : ''].filter(Boolean).join(' · ').slice(0, 300)
  };
  return db.prepare('INSERT INTO items (kind, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated = excluded.updated').bind('aviso', aviso.id.slice(0, 64), JSON.stringify(aviso), aviso.t);
}

// Aviso de cobro para Belu: pedido Entregado y Sin cobrar (id fijo cb_<id>, uno por pedido; se borra solo cuando se cobra)
const sqlAviso = 'INSERT INTO items (kind, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated = excluded.updated';
function totalPedido(ped) {
  let t = +ped.ajuste || 0;
  for (const [pid, n] of Object.entries(ped.items || {})) t += n * (+(ped.precios || {})[pid] || 0);
  return t;
}
const pesos = (n) => '$' + Math.round(n).toLocaleString('es-AR');
function stmtAvisoCobro(db, ped) {
  const t = totalPedido(ped);
  const aviso = {
    id: 'cb_' + ped.id, pid: ped.id, tipo: 'cobro', t: Date.now(),
    titulo: 'Belu: cobrar a ' + (ped.cliente || 'Sin nombre').slice(0, 80),
    texto: ['Entregado y sin cobrar', t > 0 ? pesos(t) : '', ped.telefono ? 'Tel: ' + ped.telefono : ''].filter(Boolean).join(' · ').slice(0, 300)
  };
  return db.prepare(sqlAviso).bind('aviso', aviso.id.slice(0, 64), JSON.stringify(aviso), aviso.t);
}
const debeCobrar = (ped) => !!ped.entregado && !ped.pagado;

let esquemaListo = false;
async function esquema(db) {
  if (esquemaListo) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS items (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (kind, id))'),
    db.prepare('CREATE TABLE IF NOT EXISTS sesiones (token TEXT PRIMARY KEY, expira INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS intentos (ip TEXT NOT NULL, ts INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS version (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS web_intentos (ip TEXT NOT NULL, ts INTEGER NOT NULL)')
  ]);
  esquemaListo = true;
}

// Una sola fila que cambia con cada escritura: el panel la consulta cada pocos segundos sin leer toda la base
const subirVersion = (db, v = Date.now()) => db.prepare('INSERT INTO version (id, v) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET v = excluded.v').bind(v);
const leerVersion = (db) => db.prepare('SELECT v FROM version WHERE id = 1');

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra } });

function leerCookie(req) {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([a-f0-9]{64})'));
  return m ? m[1] : null;
}
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const deHex = (s) => new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16)));

async function claveValida(pass, guardado) {
  if (!guardado || !guardado.includes(':')) return false;
  const [salt, hash] = guardado.split(':');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: deHex(salt), iterations: 100000 }, key, 256);
  const a = deHex(hash), b = new Uint8Array(bits);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// En la base se guarda el SHA-256 del token, no el token: si alguien lee la tabla no puede usar las sesiones
async function huella(token) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
}

// Caché corta en memoria: el panel consulta /api/version cada pocos segundos y así no se lee la base en cada consulta.
// 30 s como máximo: un logout desde otro equipo tarda eso en cortar esta sesión.
const SESION_CACHE_MS = 30000;
const sesCache = new Map();
async function sesionValida(env, req) {
  const t = leerCookie(req);
  if (!t) return false;
  const h = await huella(t), ahora = Date.now(), c = sesCache.get(h);
  if (c && c.hasta > ahora) return c.expira > ahora;
  const r = await env.DB.prepare('SELECT expira FROM sesiones WHERE token = ?').bind(h).first();
  if (sesCache.size > 200) sesCache.clear();
  sesCache.set(h, { expira: r ? r.expira : 0, hasta: ahora + SESION_CACHE_MS });
  return !!r && r.expira > ahora;
}

async function login(env, req) {
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const desde = Date.now() - 15 * 60 * 1000;
  // Límite por IP (8 fallos en 15 min) y global (40 fallos en 15 min, frena ataques que rotan IPs)
  const fallos = await env.DB.prepare('SELECT SUM(ip = ?) AS n, COUNT(*) AS total FROM intentos WHERE ts > ?').bind(ip, desde).first();
  if (fallos && (fallos.n >= 8 || fallos.total >= 40)) return json({ error: 'Demasiados intentos. Probá de nuevo en 15 minutos.' }, 429);
  if (!env.ADMIN_USER || !env.ADMIN_HASH) return json({ error: 'Falta configurar el acceso.' }, 503);

  let body = {};
  try { body = await req.json(); } catch (e) {}
  const user = String(body.usuario || '').trim().toLowerCase();
  // La clave se verifica siempre (aunque el usuario no coincida) para no revelar por tiempo de respuesta si el usuario existe
  const claveOk = await claveValida(String(body.clave || ''), env.ADMIN_HASH);
  const ok = user === String(env.ADMIN_USER).toLowerCase() && claveOk;
  if (!ok) {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO intentos (ip, ts) VALUES (?, ?)').bind(ip, Date.now()),
      env.DB.prepare('DELETE FROM intentos WHERE ts < ?').bind(desde)
    ]);
    return json({ error: 'Usuario o contraseña incorrectos.' }, 401);
  }
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.batch([
    env.DB.prepare('INSERT INTO sesiones (token, expira) VALUES (?, ?)').bind(await huella(token), Date.now() + SESION_DIAS * 86400000),
    env.DB.prepare('DELETE FROM sesiones WHERE expira < ?').bind(Date.now()),
    env.DB.prepare('DELETE FROM intentos WHERE ip = ? OR ts < ?').bind(ip, desde)
  ]);
  return json({ ok: true }, 200, {
    'set-cookie': `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESION_DIAS * 86400}`
  });
}

// ===== Google Sheet -> pedidos =====
// El Apps Script del Sheet manda TODAS las filas cada vez que algo cambia. Los pedidos que vienen del Sheet
// se guardan con id "sh_<id de fila>" y origen "sheet"; si una fila se borra del Sheet, se borra acá también.
function igualSeguro(a, b) {
  const x = new TextEncoder().encode(String(a)), y = new TextEncoder().encode(String(b));
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
const norm = (s) => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const PROD_BASE = [{ id: 'cm', nombre: 'Clásico mediano', precio: 18000 }, { id: 'cg', nombre: 'Clásico grande', precio: 28000 }, { id: 'pm', nombre: 'Pistacho mediano', precio: 28000 }, { id: 'pg', nombre: 'Pistacho grande', precio: 36000 }, { id: 'mini', nombre: 'Minis × 10', precio: 0 }];
const CANAL_BASE = [{ id: 'web', nombre: 'Web' }, { id: 'whatsapp', nombre: 'WhatsApp' }, { id: 'instagram', nombre: 'Instagram' }, { id: 'conocido', nombre: 'Conocido' }];
const numero = (v) => Math.round(+String(v == null ? '' : v).replace(/[^\d,.-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.') || 0);

function fechaIso(v) {
  const t = String(v || '').trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})$/); // 27/11/2026 (formato argentino)
  if (m) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return '';
}

async function sincronizarSheet(env, req) {
  if (!env.SHEET_TOKEN || env.SHEET_TOKEN.length < 24) return json({ error: 'Falta configurar SHEET_TOKEN' }, 503);
  const auth = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!igualSeguro(auth, env.SHEET_TOKEN)) return json({ error: 'Prohibido' }, 403);
  const texto = await req.text();
  if (texto.length > 2000000) return json({ error: 'Demasiado grande' }, 413);
  let body;
  try { body = JSON.parse(texto); } catch (e) { return json({ error: 'JSON inválido' }, 400); }
  const filas = Array.isArray(body.filas) ? body.filas.slice(0, 5000) : null;
  if (!filas) return json({ error: 'Faltan filas' }, 400);

  const cfgRow = await env.DB.prepare("SELECT data FROM items WHERE kind = 'config' AND id = 'general'").first();
  const cfg = cfgRow ? JSON.parse(cfgRow.data) : {};
  const prodPorNombre = new Map((cfg.productos || PROD_BASE).map((x) => [norm(x.nombre), x.id]));
  const canalPorNombre = new Map((cfg.canales || CANAL_BASE).map((x) => [norm(x.nombre), x.id]));

  // Los pedidos son un espejo del Sheet: se comparan contra TODOS los pedidos de la base (también los cargados a mano)
  const { results: previos } = await env.DB.prepare("SELECT id, data FROM items WHERE kind = 'pedido'").all();
  const previo = new Map(previos.map((r) => [r.id, JSON.parse(r.data)]));
  const ahora = Date.now(), vistos = new Set(), stmts = [], avisos = new Set();
  // La primera vez que corre esto se manda un solo resumen con lo que ya estaba pendiente (no un aviso por pedido viejo)
  const cobrosOn = !!(await env.DB.prepare("SELECT 1 FROM items WHERE kind = 'config' AND id = 'cobros'").first());
  const porCobrar = [];

  for (const f of filas) {
    const idFila = String((f && f.id) || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
    const fecha = fechaIso(f && f.fecha);
    if (!idFila || !fecha) continue; // fila vacía o sin fecha de entrega: se ignora
    const id = 'sh_' + idFila;
    if (vistos.has(id)) continue;
    vistos.add(id);
    const ant = previo.get(id) || {}, items = {}, precios = Object.assign({}, ant.precios || {});
    for (const [nombre, cant] of Object.entries(f.items || {})) {
      const pid = prodPorNombre.get(norm(nombre)), n = numero(cant);
      if (pid && n > 0) items[pid] = n;
      else if (!pid && n > 0) avisos.add(`Producto desconocido: ${String(nombre).slice(0, 40)}`);
    }
    // Precio unitario del Sheet ($$): el total del panel queda igual al del Sheet
    for (const [nombre, pr] of Object.entries(f.precios || {})) {
      const pid = prodPorNombre.get(norm(nombre)), n = numero(pr);
      if (pid && n > 0) precios[pid] = n;
    }
    const pago = norm(f.pago), estado = norm(f.estado);
    // Script viejo: no manda "entregado" ni "telefono", venían mezclados en la nota ("Tel: … · Entregado")
    const partes = String(f.nota || '').split(' · ').map((x) => x.trim()).filter(Boolean);
    const entregado = typeof f.entregado === 'boolean' ? f.entregado : partes.some((x) => /^entregad/i.test(x));
    const telefono = String(f.telefono || (partes.find((x) => /^tel:/i.test(x)) || '').replace(/^tel:\s*/i, '') || ant.telefono || '').slice(0, 40);
    // La nota es del panel (el Sheet no tiene columna de nota): se limpia lo que antes se mezclaba ahí
    const nota = String(ant.nota || '').split(' · ').filter((x) => x && !/^tel:/i.test(x.trim()) && !/^entregad/i.test(x.trim())).join(' · ');
    const ped = {
      id, origen: 'sheet', creado: ant.creado || ahora,
      fecha, pedidoEl: fechaIso(f.fechaPedido) || fecha,
      cliente: String(f.cliente || '').slice(0, 120), clienteId: ant.clienteId || '', telefono,
      items, precios,
      // Canal, envío y ajuste no están en el Sheet: se conservan los que cargó el panel (antes se borraban en cada sync)
      ajuste: numero(f.ajuste) || +ant.ajuste || 0,
      canal: canalPorNombre.get(norm(f.canal)) || ant.canal || '',
      entrega: /envio/.test(norm(f.entrega)) ? 'envio' : (ant.entrega || 'retiro'),
      entregado,
      // Palabras exactas: "sin cobrar" empieza con "si" y antes se tomaba como pagado
      hecho: /^(hecho|si|entregado|listo)$/.test(estado),
      // Solo dos estados de pago: Pagado o Sin cobrar (la seña ya no se usa)
      pagado: /^(pagado|pago|si|cobrado)$/.test(pago), sena: false,
      nota: nota.slice(0, 1000), extra: ant.extra || {}
    };
    const data = JSON.stringify(ped);
    // Solo se escribe si la fila cambió, así el panel no recarga de gusto
    // Cobros: pasó a Entregado + Sin cobrar = aviso para Belu; si ya se cobró (o se desmarcó) el aviso se va solo
    if (debeCobrar(ped) && !(previo.has(id) && debeCobrar(ant)) && previo.size > 0 && cobrosOn) stmts.push(stmtAvisoCobro(env.DB, ped));
    else if (!debeCobrar(ped) && previo.has(id) && debeCobrar(ant)) stmts.push(env.DB.prepare("DELETE FROM items WHERE kind = 'aviso' AND id = ?").bind(('cb_' + id).slice(0, 64)));
    if (debeCobrar(ped)) porCobrar.push(ped);
    // Fila nueva en el Sheet = aviso en la campanita (si la base estaba vacía no, para no llenar de avisos viejos)
    if (!previo.has(id) && previo.size > 0) stmts.push(stmtAvisoPedido(env.DB, ped, cfg.productos, /\bWeb BU-/i.test(String(f.nota || ''))));
    if (!previo.has(id) || JSON.stringify(ant) !== data)
      stmts.push(env.DB.prepare('INSERT INTO items (kind, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated = excluded.updated').bind('pedido', id, data, ahora));
  }
  // Seguro: si el Sheet llega sin ningún pedido válido y en la base hay varios, no se borra nada (evita vaciar todo por un error de lectura)
  if (vistos.size === 0 && previo.size > 3) return json({ error: 'El Sheet llegó vacío: no borro los pedidos por seguridad' }, 409);
  if (!cobrosOn) {
    stmts.push(env.DB.prepare(sqlAviso).bind('config', 'cobros', JSON.stringify({ id: 'cobros', desde: ahora }), ahora));
    if (porCobrar.length) {
      const total = porCobrar.reduce((a, x) => a + totalPedido(x), 0);
      const aviso = {
        id: 'cb_resumen', tipo: 'cobro', t: ahora,
        titulo: 'Belu: hay ' + porCobrar.length + (porCobrar.length === 1 ? ' pedido entregado' : ' pedidos entregados') + ' sin cobrar',
        texto: (porCobrar.map((x) => x.cliente || 'Sin nombre').join(', ') + (total > 0 ? ' · Total ' + pesos(total) : '')).slice(0, 300)
      };
      stmts.push(env.DB.prepare(sqlAviso).bind('aviso', aviso.id, JSON.stringify(aviso), ahora));
    }
  }
  let borrados = 0;
  // Los pedidos web que no se pudieron anotar en el Sheet (id web_…) no se borran solos: se ven en el panel hasta que alguien los resuelva
  for (const id of previo.keys()) if (!vistos.has(id) && !id.startsWith('web_')) { stmts.push(env.DB.prepare("DELETE FROM items WHERE kind = 'pedido' AND id = ?").bind(id)); borrados++; }
  const cambios = stmts.length - borrados;
  if (stmts.length) stmts.push(subirVersion(env.DB));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return json({ ok: true, pedidos: vistos.size, cambios, borrados, avisos: [...avisos].slice(0, 10) });
}

// ===== Google Analytics -> pestaña Tráfico =====
// El mismo Apps Script trae los números de GA4 cada hora (con la cuenta de Google de Burolé) y los deja acá.
async function recibirGA(env, req) {
  if (!env.SHEET_TOKEN || env.SHEET_TOKEN.length < 24) return json({ error: 'Falta configurar SHEET_TOKEN' }, 503);
  const auth = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!igualSeguro(auth, env.SHEET_TOKEN)) return json({ error: 'Prohibido' }, 403);
  const texto = await req.text();
  if (texto.length > 1500000) return json({ error: 'Demasiado grande' }, 413);
  let b;
  try { b = JSON.parse(texto); } catch (e) { return json({ error: 'JSON inválido' }, 400); }
  const lista = (x, f) => (Array.isArray(x) ? x.slice(0, 5000) : []).map(f).filter((r) => r.fecha);
  const txt = (v) => String(v == null ? '' : v).slice(0, 60);
  const ga = {
    id: 'ga', actualizado: Date.now(),
    dias: lista(b.dias, (r) => ({ fecha: fechaIso(r.fecha), visitas: numero(r.visitas), sesiones: numero(r.sesiones) })),
    eventos: lista(b.eventos, (r) => ({ fecha: fechaIso(r.fecha), evento: txt(r.evento), n: numero(r.n), valor: numero(r.valor) })),
    fuentes: lista(b.fuentes, (r) => ({ fecha: fechaIso(r.fecha), nombre: txt(r.nombre), n: numero(r.n) })),
    origenes: lista(b.origenes, (r) => ({ fecha: fechaIso(r.fecha), canal: txt(r.canal), origen: txt(r.origen), campana: txt(r.campana), n: numero(r.n) })),
    dispositivos: lista(b.dispositivos, (r) => ({ fecha: fechaIso(r.fecha), nombre: txt(r.nombre), n: numero(r.n) }))
  };
  await env.DB.batch([
    env.DB.prepare('INSERT INTO items (kind, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated = excluded.updated').bind('config', 'ga', JSON.stringify(ga), Date.now()),
    subirVersion(env.DB)
  ]);
  return json({ ok: true, dias: ga.dias.length });
}

// ===== Google Sheet (pestaña Egresos) -> gastos =====
// Igual que los pedidos: el Apps Script manda todas las compras y la base queda como espejo (id "eg_<id>").
async function sincronizarEgresos(env, req) {
  if (!env.SHEET_TOKEN || env.SHEET_TOKEN.length < 24) return json({ error: 'Falta configurar SHEET_TOKEN' }, 503);
  const auth = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!igualSeguro(auth, env.SHEET_TOKEN)) return json({ error: 'Prohibido' }, 403);
  const texto = await req.text();
  if (texto.length > 2000000) return json({ error: 'Demasiado grande' }, 413);
  let body;
  try { body = JSON.parse(texto); } catch (e) { return json({ error: 'JSON inválido' }, 400); }
  const filas = Array.isArray(body.egresos) ? body.egresos.slice(0, 5000) : null;
  if (!filas) return json({ error: 'Faltan egresos' }, 400);

  const { results: previos } = await env.DB.prepare("SELECT id, data FROM items WHERE kind = 'gasto'").all();
  const previo = new Map(previos.map((r) => [r.id, r.data]));
  const ahora = Date.now(), vistos = new Set(), stmts = [];
  for (const f of filas) {
    const idFila = String((f && f.id) || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
    const item = String((f && f.item) || '').trim().slice(0, 120);
    if (!idFila || !item) continue;
    const id = 'eg_' + idFila;
    if (vistos.has(id)) continue;
    vistos.add(id);
    const data = JSON.stringify({ id, origen: 'sheet', fecha: fechaIso(f.fecha), item, cantidad: Math.max(0, +f.cantidad || 1), monto: numero(f.monto) });
    if (previo.get(id) !== data)
      stmts.push(env.DB.prepare('INSERT INTO items (kind, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated = excluded.updated').bind('gasto', id, data, ahora));
  }
  if (vistos.size === 0 && previo.size > 3) return json({ error: 'Egresos llegó vacío: no borro nada por seguridad' }, 409);
  let borrados = 0;
  for (const id of previo.keys()) if (!vistos.has(id)) { stmts.push(env.DB.prepare("DELETE FROM items WHERE kind = 'gasto' AND id = ?").bind(id)); borrados++; }
  const cambios = stmts.length - borrados;
  if (stmts.length) stmts.push(subirVersion(env.DB));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return json({ ok: true, egresos: vistos.size, cambios, borrados });
}

// ===== Panel -> Google Sheet =====
// El Sheet valida la columna Pedido con nombres sin tilde y en mayúscula ("Clasico Mediano"): se convierte así
const nombreSheet = (n) => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\S+/g, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase());
// Cada alta, cambio o borrado de un pedido en el panel se escribe primero en el Sheet (app web del Apps Script).
// Si el Sheet no responde, no se guarda: así los dos lados nunca quedan distintos.
async function aSheet(env, accion, idViejo, ped, notaCelda) {
  if (!env.SHEET_WEBAPP_URL || !env.SHEET_TOKEN) return null; // sin app web configurada: el panel guarda solo en la base
  const cuerpo = { token: env.SHEET_TOKEN, accion, id: idViejo && idViejo.startsWith('sh_') ? idViejo.slice(3) : '' };
  if (ped) {
    const cfgRow = await env.DB.prepare("SELECT data FROM items WHERE kind = 'config' AND id = 'general'").first();
    const prods = (cfgRow && JSON.parse(cfgRow.data).productos) || PROD_BASE;
    let cliente = ped.cliente || '', telefono = ped.telefono || '';
    if (ped.clienteId) {
      const c = await env.DB.prepare("SELECT data FROM items WHERE kind = 'cliente' AND id = ?").bind(ped.clienteId).first();
      if (c) { const cd = JSON.parse(c.data); cliente = cd.nombre || cliente; telefono = telefono || cd.telefono || ''; }
    }
    cuerpo.pedido = {
      fechaPedido: ped.pedidoEl || ped.fecha, fecha: ped.fecha, cliente,
      items: prods.filter((x) => (ped.items || {})[x.id] > 0).map((x) => ({ nombre: nombreSheet(x.nombre), cantidad: ped.items[x.id], precio: (ped.precios && ped.precios[x.id]) || x.precio || 0 })),
      hecho: !!ped.hecho, pagado: !!ped.pagado, entregado: !!ped.entregado, telefono
    };
    if (notaCelda) cuerpo.pedido.notaCelda = String(notaCelda).slice(0, 500);
  }
  return llamarSheet(env, cuerpo);
}
// Compra del panel -> pestaña Egresos (misma app web, otra acción)
async function gastoASheet(env, accion, idViejo, g) {
  if (!env.SHEET_WEBAPP_URL || !env.SHEET_TOKEN) return null;
  const cuerpo = { token: env.SHEET_TOKEN, accion, id: idViejo && idViejo.startsWith('eg_') ? idViejo.slice(3) : '' };
  if (g) cuerpo.gasto = { fecha: g.fecha, item: g.item, cantidad: g.cantidad, monto: g.monto };
  return llamarSheet(env, cuerpo);
}
async function llamarSheet(env, cuerpo) {
  let r;
  // Si Google tarda más de 25 s se corta: el panel avisa y no queda colgado esperando
  try { r = await fetch(env.SHEET_WEBAPP_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cuerpo), redirect: 'follow', signal: AbortSignal.timeout(25000) }); }
  catch (e) { throw new Error(e && e.name === 'TimeoutError' ? 'el Sheet tardó demasiado' : 'el Sheet no respondió'); }
  let out = {};
  try { out = await r.json(); } catch (e) {}
  if (!r.ok || !out.ok) throw new Error(out.error || 'El Sheet no respondió');
  return out; // { ok, id } con el id nuevo del pedido en el Sheet
}

// ===== Pedido armado en burole.com.ar -> Sheet + panel =====
// La web manda el pedido al tocar "Pedir por WhatsApp". Se escribe en el Sheet como cualquier pedido del panel
// (canal Web, No hecho, Sin cobrar) y el código BU-… queda en la nota para cruzarlo con el WhatsApp.
// Es pública: los precios se toman de Ajustes (no de la web), y hay límites por IP y por día contra el spam.
const ORIGENES_WEB = ['https://burole.com.ar', 'https://www.burole.com.ar'];
const WEB_PROD = { med_clasico: 'cm', gde_clasico: 'cg', med_pistacho: 'pm', gde_pistacho: 'pg', mini_clasico: 'mini', mini_pistacho: 'mini' };
const MAX_WEB_DIA = 40;
const MAX_WEB_IP_10MIN = 4, MAX_WEB_IP_DIA = 10;
// Lo que escribe un visitante va como texto al Sheet: si empieza con = + - @ Google lo toma como fórmula
// (ej. =IMPORTXML(...) podría mandar datos de la planilla a otro sitio). Se sacan esos signos del principio.
const textoSeguro = (v, max) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[=+\-@'\s]+/, '').slice(0, max);
const corsWeb = (req) => {
  const o = req.headers.get('origin') || '';
  return ORIGENES_WEB.includes(o) ? { 'access-control-allow-origin': o, 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400', vary: 'origin' } : {};
};
const hoyBA = (dias = 0) => new Date(Date.now() - 3 * 3600000 + dias * 86400000).toISOString().slice(0, 10);

async function pedidoWeb(env, req) {
  const cors = corsWeb(req);
  if (!cors['access-control-allow-origin']) return json({ error: 'Prohibido' }, 403);
  // Límite por IP guardado en la base (vale para todos los servidores de Cloudflare, no solo uno):
  // 4 intentos cada 10 minutos y 10 por día. Cuenta también los intentos inválidos, así nadie prueba a ciegas.
  const ip = req.headers.get('cf-connecting-ip') || '?', ahora = Date.now();
  const lim = await env.DB.prepare('SELECT SUM(ts > ?) AS corto, COUNT(*) AS dia FROM web_intentos WHERE ip = ? AND ts > ?').bind(ahora - 600000, ip, ahora - 86400000).first();
  if (lim && (lim.corto >= MAX_WEB_IP_10MIN || lim.dia >= MAX_WEB_IP_DIA)) return json({ error: 'Demasiados pedidos seguidos' }, 429, cors);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO web_intentos (ip, ts) VALUES (?, ?)').bind(ip, ahora),
    env.DB.prepare('DELETE FROM web_intentos WHERE ts < ?').bind(ahora - 86400000)
  ]);

  const texto = await req.text();
  if (texto.length > 5000) return json({ error: 'Demasiado grande' }, 413, cors);
  let b;
  try { b = JSON.parse(texto); } catch (e) { return json({ error: 'JSON inválido' }, 400, cors); }
  // null, números o listas no son un pedido (antes rompían con error 500)
  if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ error: 'JSON inválido' }, 400, cors);
  const codigo = String(b.codigo || '').trim();
  if (!/^BU-\d{4}-[A-Z0-9]{3}$/.test(codigo)) return json({ error: 'Código inválido' }, 400, cors);
  const nombre = textoSeguro(b.nombre, 80);
  if (nombre.length < 2) return json({ error: 'Falta el nombre' }, 400, cors);
  const envio = b.entrega === 'envio';
  const direccion = textoSeguro(b.direccion, 160);

  const cfgRow = await env.DB.prepare("SELECT data FROM items WHERE kind = 'config' AND id = 'general'").first();
  const prods = (cfgRow && JSON.parse(cfgRow.data).productos) || PROD_BASE;
  const items = {}, precios = {}, minis = [];
  for (const it of (Array.isArray(b.items) ? b.items.slice(0, 10) : [])) {
    if (!it || typeof it !== 'object') continue;
    const clave = String(it.id || ''), pid = Object.prototype.hasOwnProperty.call(WEB_PROD, clave) ? WEB_PROD[clave] : '', n = Math.min(20, Math.max(0, Math.round(+it.n || 0)));
    if (!pid || !n || !prods.some((x) => x.id === pid)) continue;
    items[pid] = (items[pid] || 0) + n;
    const pr = prods.find((x) => x.id === pid);
    if (pr && pr.precio) precios[pid] = pr.precio;
    if (pid === 'mini') minis.push(n + ' ' + (clave.endsWith('pistacho') ? 'pistacho' : 'clásico'));
  }
  if (!Object.keys(items).length) return json({ error: 'El pedido no tiene productos' }, 400, cors);

  // Si el cliente toca dos veces (o el link de "tocá acá"), no se duplica: se busca "Web <código>" al principio de la nota.
  // Solo al principio: antes bastaba con que el código apareciera en cualquier parte (por ej. escrito en la dirección
  // de otro pedido) para que un pedido real se tomara como repetido y no se anotara.
  const yaEsta = new RegExp('^Web ' + codigo + '(\\s|$)');
  const { results: peds } = await env.DB.prepare("SELECT data FROM items WHERE kind = 'pedido'").all();
  let deHoy = 0;
  for (const r of peds) {
    const d = JSON.parse(r.data);
    if (yaEsta.test(String(d.nota || ''))) return json({ ok: true, repetido: true }, 200, cors);
    if (d.canal === 'web' && d.pedidoEl === hoyBA() && /\bBU-\d{4}-/.test(d.nota || '')) deHoy++;
  }
  if (deHoy >= MAX_WEB_DIA) return json({ error: 'Límite diario de pedidos web' }, 429, cors);

  // La web no pide fecha: se pone la primera posible (24 h, o 72 h si hay minis) y se confirma por WhatsApp
  const nota = ['Web ' + codigo, 'Entrega a confirmar', envio ? 'Envío: ' + (direccion || 'a coordinar') : 'Retiro'].concat(minis.length ? ['Minis: ' + minis.join(', ')] : []).join(' · ');
  const ped = {
    id: 'web_' + codigo.replace(/-/g, ''), origen: 'web', creado: ahora,
    fecha: hoyBA(minis.length ? 3 : 1), pedidoEl: hoyBA(), cliente: nombre, clienteId: '', telefono: '',
    items, precios, ajuste: 0, canal: 'web', entrega: envio ? 'envio' : 'retiro',
    entregado: false, hecho: false, pagado: false, sena: false, nota: nota.slice(0, 1000), extra: {}
  };
  let idFinal = ped.id;
  try {
    const s = await aSheet(env, 'guardar', '', ped, nota);
    if (s && s.id) { idFinal = 'sh_' + String(s.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60); ped.id = idFinal; ped.origen = 'sheet'; }
  } catch (e) {
    // Si el Sheet no responde, el pedido igual queda en el panel (y se puede pasar al Sheet editándolo)
    ped.nota = (ped.nota + ' · No se pudo anotar en el Sheet').slice(0, 1000);
  }
  await env.DB.batch([
    env.DB.prepare('INSERT INTO items (kind, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated = excluded.updated').bind('pedido', idFinal, JSON.stringify(ped), ahora),
    stmtAvisoPedido(env.DB, ped, prods, true),
    subirVersion(env.DB)
  ]);
  return json({ ok: true }, 200, cors);
}

// Versión antes y después de guardar: si nadie más cambió nada en el medio, el panel no recarga todo por su propio cambio
const versiones = (r, v) => ({ prev: String((r && r.results && r.results[0] && r.results[0].v) || 0), v: String(v) });

async function api(env, req, url) {
  const p = url.pathname;
  if (p === '/api/datos' && req.method === 'GET') {
    // Datos y versión en la misma lectura: el panel sabe exactamente de qué momento son
    const [vr, { results }] = await env.DB.batch([leerVersion(env.DB), env.DB.prepare('SELECT kind, id, data FROM items')]);
    const out = { v: String((vr.results[0] && vr.results[0].v) || 0), pedido: [], cliente: [], tarea: [], gasto: [], aviso: [], config: {} };
    for (const r of results) {
      const d = JSON.parse(r.data);
      if (r.kind === 'config') out.config[r.id] = d;
      else if (out[r.kind]) out[r.kind].push(d);
    }
    return json(out);
  }
  // Versión liviana de los datos: el panel la consulta cada 20 s y solo recarga si cambió algo (así el Sheet se ve en vivo)
  if (p === '/api/version' && req.method === 'GET') {
    const r = await env.DB.prepare('SELECT v FROM version WHERE id = 1').first();
    return json({ v: String(r ? r.v : 0) });
  }
  // "Borrar todas" en la campanita
  if (p === '/api/avisos' && req.method === 'DELETE') {
    const v = Date.now();
    const res = await env.DB.batch([leerVersion(env.DB), env.DB.prepare("DELETE FROM items WHERE kind = 'aviso'"), subirVersion(env.DB, v)]);
    return json({ ok: true, ...versiones(res[0], v) });
  }
  const m = p.match(/^\/api\/item\/([a-z]+)\/([A-Za-z0-9_-]{1,64})$/);
  if (m && TIPOS.includes(m[1])) {
    const [, kind, id] = m;
    if (req.method === 'PUT') {
      const texto = await req.text();
      if (texto.length > 100000) return json({ error: 'Demasiado grande' }, 413);
      let data;
      try { data = JSON.parse(texto); } catch (e) { return json({ error: 'JSON inválido' }, 400); }
      let idFinal = id;
      if (kind === 'pedido') {
        let s;
        try { s = await aSheet(env, 'guardar', id, data); } catch (e) { return json({ error: 'No se pudo escribir en el Sheet: ' + e.message }, 502); }
        if (s && s.id) { idFinal = 'sh_' + String(s.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60); data.id = idFinal; data.origen = 'sheet'; }
      }
      if (kind === 'gasto') {
        const item = String(data.item || '').trim().slice(0, 120);
        if (!item) return json({ error: 'Falta qué se compró' }, 400);
        data = { id, fecha: fechaIso(data.fecha) || hoyBA(), item, cantidad: Math.max(0, +data.cantidad || 1), monto: numero(data.monto) };
        let s;
        try { s = await gastoASheet(env, 'gasto_guardar', id, data); } catch (e) { return json({ error: 'No se pudo escribir en el Sheet: ' + e.message }, 502); }
        if (s && s.id) { idFinal = 'eg_' + String(s.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60); data.id = idFinal; data.origen = 'sheet'; }
      }
      const v = Date.now();
      const stmts = [leerVersion(env.DB), env.DB.prepare('INSERT INTO items (kind, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated = excluded.updated')
        .bind(kind, idFinal, JSON.stringify(data), Date.now())];
      if (idFinal !== id) stmts.push(env.DB.prepare('DELETE FROM items WHERE kind = ? AND id = ?').bind(kind, id));
      stmts.push(subirVersion(env.DB, v));
      const res = await env.DB.batch(stmts);
      return json({ ok: true, id: idFinal, ...versiones(res[0], v) });
    }
    if (req.method === 'DELETE') {
      if (kind === 'pedido' && id.startsWith('sh_')) {
        try { await aSheet(env, 'borrar', id, null); } catch (e) { return json({ error: 'No se pudo borrar en el Sheet: ' + e.message }, 502); }
      }
      if (kind === 'gasto' && id.startsWith('eg_')) {
        try { await gastoASheet(env, 'gasto_borrar', id, null); } catch (e) { return json({ error: 'No se pudo borrar en el Sheet: ' + e.message }, 502); }
      }
      const v = Date.now();
      const res = await env.DB.batch([leerVersion(env.DB), env.DB.prepare('DELETE FROM items WHERE kind = ? AND id = ?').bind(kind, id), subirVersion(env.DB, v)]);
      return json({ ok: true, ...versiones(res[0], v) });
    }
  }
  return json({ error: 'No encontrado' }, 404);
}

export default {
  async fetch(req, env) {
    // Cualquier error inesperado responde un JSON genérico (sin detalles internos) en vez de la página de error de Cloudflare
    try { return await manejar(req, env); }
    catch (e) { console.error(e); return json({ error: 'Error interno' }, 500); }
  }
};

async function manejar(req, env) {
  {
    const url = new URL(req.url);
    const p = url.pathname;
    await esquema(env.DB);

    if (p === '/api/login' && req.method === 'POST') {
      if (req.headers.get('x-burole') !== '1') return json({ error: 'Prohibido' }, 403);
      return login(env, req);
    }
    // Entrada del Google Sheet: no usa sesión, se autentica con SHEET_TOKEN en el header Authorization
    if (p === '/api/sheet' && req.method === 'POST') return sincronizarSheet(env, req);
    if (p === '/api/ga' && req.method === 'POST') return recibirGA(env, req);
    if (p === '/api/sheet/egresos' && req.method === 'POST') return sincronizarEgresos(env, req);
    // Pedidos armados en burole.com.ar (público, con CORS solo para la web)
    if (p === '/api/pedido-web' && req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsWeb(req) });
    if (p === '/api/pedido-web' && req.method === 'POST') return pedidoWeb(env, req);
    if (p === '/api/logout' && req.method === 'POST') {
      const t = leerCookie(req);
      if (t) { const h = await huella(t); sesCache.delete(h); await env.DB.prepare('DELETE FROM sesiones WHERE token = ?').bind(h).run(); }
      return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
    }

    const publica = PUBLICAS.includes(p) || p.startsWith('/assets/');
    const logueado = publica ? false : await sesionValida(env, req);

    if (p.startsWith('/api/')) {
      if (!logueado) return json({ error: 'Sesión vencida' }, 401);
      // Protección CSRF básica: solo pedidos desde la misma página
      if (req.method !== 'GET' && req.headers.get('x-burole') !== '1') return json({ error: 'Prohibido' }, 403);
      return api(env, req, url);
    }
    if (p === '/login') {
      if (await sesionValida(env, req)) return Response.redirect(url.origin + '/', 302);
      return env.ASSETS.fetch(new Request(url.origin + '/login.html', req));
    }
    if (!publica && !logueado) return Response.redirect(url.origin + '/login', 302);
    if (p === '/' || p === '/index.html') return env.ASSETS.fetch(new Request(url.origin + '/index.html', req));
    const r = await env.ASSETS.fetch(req);
    // Logos e íconos casi no cambian: el navegador los guarda 7 días y no los vuelve a pedir
    if (r.ok && (publica && p !== '/login')) {
      const out = new Response(r.body, r);
      out.headers.set('cache-control', 'public, max-age=604800');
      return out;
    }
    return r;
  }
}
