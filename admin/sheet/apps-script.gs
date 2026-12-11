/**
 * Burolé · Google Sheet "Burole General" <-> admin.burole.com.ar (en vivo, en los dos sentidos)
 *
 * Sheet -> panel: cada cambio en la pestaña "Clientes Estado" manda todos los pedidos al panel.
 * Panel -> Sheet: el panel llama a esta app web (doPost) para crear, cambiar o borrar filas.
 * Instalación: ver admin/sheet/README.md (una sola vez).
 *
 * Lee la tabla tal como está hoy (encabezados en la fila donde dice "Fecha Pedido"):
 *   Fecha Pedido | Clientes | Fecha Entrega | Telefono | Pedido | Unidades | $$ | $$ Total | Hecho | Pago | (Entregado, sin título)
 * Una fila por producto. Las filas con la misma Fecha Pedido + Cliente + Fecha Entrega forman un pedido.
 * Hecho = se hizo · Pago = pagado · última columna = "Entregado" o vacía.
 *
 * Pedidos armados en burole.com.ar: llegan por el panel (doPost, igual que los del admin) con una nota en la celda
 * del cliente: "Web BU-3011-ABC · Entrega a confirmar · Retiro".
 *
 * Pestaña "Egresos" (gastos del día a día), también en los dos sentidos:
 *   Fecha | Gastos Mensuales | Egreso | Cantidad | Precio Unitario (fórmula) ... | Total
 * Una fila por compra. Egreso = lo que se pagó en total. El precio unitario lo sigue calculando la fórmula del Sheet.
 */

var HOJA = 'Clientes Estado';
var URL_PANEL = 'https://admin.burole.com.ar/api/sheet';
var HOJA_EG = 'Egresos';

function norm_(s) { return String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim(); }
function fecha_(v) { return v instanceof Date ? Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd') : String(v || '').trim(); }
function entregado_(v) { var n = norm_(v); return v === true || n.indexOf('entregad') === 0 || n === 'si'; }
function numero_(v) { return typeof v === 'number' ? Math.round(v) : Math.round(+String(v || '').replace(/[^\d,.-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.') || 0); }
function si_(v) { return v === true || /^(si|x|ok|true)/.test(norm_(v)); }
function hash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('').slice(0, 16);
}
function token_() {
  var t = PropertiesService.getScriptProperties().getProperty('SHEET_TOKEN');
  if (!t) throw new Error('Falta SHEET_TOKEN en Propiedades del script');
  return t;
}

/** Lee la pestaña: devuelve la hoja, los valores, la fila de encabezados y en qué columna está cada dato. */
function leer_() {
  var hoja = SpreadsheetApp.getActive().getSheetByName(HOJA);
  if (!hoja) throw new Error('No existe la pestaña "' + HOJA + '"');
  var datos = hoja.getDataRange().getValues(), h = -1, col = {};
  for (var i = 0; i < Math.min(datos.length, 10) && h < 0; i++) {
    var enc = datos[i].map(norm_);
    if (enc.indexOf('fecha pedido') < 0) continue;
    h = i;
    enc.forEach(function (n, c) {
      if (n === 'fecha pedido') col.fp = c;
      else if (n === 'clientes' || n === 'cliente') col.cli = c;
      else if (n === 'fecha entrega') col.fe = c;
      else if (n === 'telefono') col.tel = c;
      else if (n === 'pedido' || n === 'producto') col.prod = c;
      else if (n === 'unidades' || n === 'cantidad') col.uni = c;
      else if (n === '$$') col.precio = c;
      else if (n === '$$ total') col.total = c;
      else if (n === 'hecho') col.hecho = c;
      else if (n.indexOf('sena') === 0) col.sena = c;
      else if (n === 'pago') col.pago = c;
      else if (n === 'entregado' || n === 'entrega') col.ent = c;
    });
    // La columna de "Entregado" no tiene título: es la que sigue a la última conocida
    if (col.ent == null) col.ent = Math.max.apply(null, Object.keys(col).map(function (k) { return col[k]; })) + 1;
  }
  if (h < 0 || col.fe == null || col.cli == null || col.prod == null) throw new Error('No encuentro los encabezados (Fecha Pedido, Clientes, Fecha Entrega, Pedido)');
  return { hoja: hoja, datos: datos, h: h, col: col };
}

/** Clave de una fila: Fecha Pedido + Cliente + Fecha Entrega. El id del pedido es su hash. */
function clave_(f, col) { return fecha_(f[col.fp]) + '|' + norm_(f[col.cli]) + '|' + fecha_(f[col.fe]); }
function esPedido_(f, col) { return String(f[col.cli] || '').trim() !== '' && fecha_(f[col.fe]) !== '' && norm_(f[col.fp]) !== 'total'; }

/** Arma la lista de pedidos a partir de las filas. */
function pedidos_(L) {
  var col = L.col, pedidos = {}, orden = [];
  for (var r = L.h + 1; r < L.datos.length; r++) {
    var f = L.datos[r];
    if (!esPedido_(f, col)) continue;
    var clave = clave_(f, col), p = pedidos[clave];
    if (!p) {
      p = pedidos[clave] = { id: hash_(clave), fechaPedido: fecha_(f[col.fp]), fecha: fecha_(f[col.fe]), cliente: String(f[col.cli]).trim(), items: {}, precios: {}, tel: '', hecho: true, pago: true, ent: true };
      orden.push(clave);
    }
    var prod = String(f[col.prod] || '').trim(), uni = col.uni != null ? (+f[col.uni] || 1) : 1;
    if (prod) p.items[prod] = (p.items[prod] || 0) + uni;
    // Precio unitario tal como está en el Sheet ($$): así el panel suma igual que el Sheet
    var precio = col.precio != null ? numero_(f[col.precio]) : 0;
    if (prod && precio) p.precios[prod] = precio;
    // El pedido está hecho / pagado / entregado solo si TODAS sus filas lo están
    p.hecho = p.hecho && (col.hecho == null || si_(f[col.hecho]));
    p.pago = p.pago && (col.pago == null || si_(f[col.pago]));
    p.ent = p.ent && entregado_(f[col.ent]);
    var tel = col.tel != null ? String(f[col.tel] || '').trim() : '';
    if (tel && !p.tel) p.tel = tel;
  }
  return orden.map(function (k) {
    var p = pedidos[k];
    return { id: p.id, fechaPedido: p.fechaPedido, fecha: p.fecha, cliente: p.cliente, items: p.items, precios: p.precios,
      estado: p.hecho ? 'Hecho' : 'No hecho', pago: p.pago ? 'Pagado' : 'Sin cobrar', entregado: p.ent, telefono: p.tel };
  });
}

/** Activador "al cambiar": se ejecuta con cada edición, fila agregada o borrada. */
function alCambiar(e) { enviarTodo(); }

// ===== Egresos =====
/** Lee la pestaña Egresos: encabezados en la fila donde están "Fecha" y "Egreso"; termina en la fila "Total". */
function leerEg_() {
  var hoja = SpreadsheetApp.getActive().getSheetByName(HOJA_EG);
  if (!hoja) throw new Error('No existe la pestaña "' + HOJA_EG + '"');
  var datos = hoja.getDataRange().getValues(), h = -1, col = {}, fin = datos.length;
  for (var i = 0; i < Math.min(datos.length, 10) && h < 0; i++) {
    var enc = datos[i].map(norm_);
    if (enc.indexOf('fecha') < 0 || enc.indexOf('egreso') < 0) continue;
    h = i;
    enc.forEach(function (n, c) {
      if (n === 'fecha') col.fecha = c;
      else if (n === 'egreso' || n === 'total' || n === 'monto') col.monto = c;
      else if (n === 'cantidad' || n === 'unidades') col.cant = c;
      else if (n.indexOf('precio') === 0) col.unit = c;
      else if (n && col.item == null) col.item = c; // "Gastos Mensuales" (o como se llame la columna del detalle)
    });
  }
  if (h < 0 || col.item == null || col.monto == null) throw new Error('No encuentro los encabezados de Egresos (Fecha, Gastos Mensuales, Egreso)');
  for (var r = h + 1; r < datos.length; r++) if (datos[r].some(function (v) { return norm_(v) === 'total'; })) { fin = r; break; }
  return { hoja: hoja, datos: datos, h: h, col: col, fin: fin }; // fin = índice (desde 0) de la fila "Total"
}
function numero_(v) { return typeof v === 'number' ? v : +String(v || '').replace(/[^\d,.-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.') || 0; }

/** Cada compra con su id: fecha + detalle + cuántas iguales hubo antes (por si se repite el mismo día). */
function gastos_(L) {
  var col = L.col, vistos = {}, out = [];
  for (var r = L.h + 1; r < L.fin; r++) {
    var f = L.datos[r], item = String(f[col.item] || '').trim();
    if (!item) continue;
    var fecha = col.fecha != null ? fecha_(f[col.fecha]) : '', k = fecha + '|' + norm_(item);
    vistos[k] = (vistos[k] || 0) + 1;
    out.push({ fila: r + 1, id: hash_('eg|' + k + '|' + vistos[k]), fecha: fecha, item: item,
      cantidad: col.cant != null ? numero_(f[col.cant]) || 1 : 1, monto: Math.round(numero_(f[col.monto])) });
  }
  return out;
}

/** Manda todos los egresos al panel (se llama junto con los pedidos). */
function enviarEgresos_() {
  var lista = gastos_(leerEg_()).map(function (g) { return { id: g.id, fecha: g.fecha, item: g.item, cantidad: g.cantidad, monto: g.monto }; });
  var res = UrlFetchApp.fetch(URL_PANEL + '/egresos', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token_() },
    payload: JSON.stringify({ egresos: lista })
  });
  if (res.getResponseCode() !== 200) throw new Error('El panel (egresos) respondió ' + res.getResponseCode() + ': ' + res.getContentText());
}

/** Crea o actualiza una compra desde el panel. Devuelve su id. */
function guardarGasto_(id, g) {
  if (!g || !String(g.item || '').trim()) throw new Error('Falta qué se compró');
  var L = leerEg_(), col = L.col, hoja = L.hoja, lista = gastos_(L), fila = 0;
  lista.forEach(function (x) { if (id && x.id === id) fila = x.fila; });
  if (!fila) {
    // Primera fila vacía de la plantilla; si no hay, una fila nueva antes del "Total" (copiando formato y fórmulas)
    for (var r = L.h + 1; r < L.fin && !fila; r++) {
      var f = L.datos[r];
      if (!String(f[col.item] || '').trim() && !String(f[col.monto] || '').trim()) fila = r + 1;
    }
    if (!fila) {
      var ult = L.fin; // fila (desde 1) del último renglón antes del Total
      hoja.insertRowAfter(ult);
      hoja.getRange(ult, 1, 1, hoja.getLastColumn()).copyTo(hoja.getRange(ult + 1, 1, 1, hoja.getLastColumn()));
      fila = ult + 1;
      // La suma del Total tiene que incluir la fila nueva
      var tot = hoja.getRange(fila + 1, col.monto + 1), fx = tot.getFormula();
      var m = fx.match(/^=SUM\(([A-Z]+)(\d+):([A-Z]+)(\d+)\)$/i);
      if (m) tot.setFormula('=SUM(' + m[1] + m[2] + ':' + m[3] + fila + ')');
    }
  }
  var poner = function (c, v) { if (c != null) { var rg = hoja.getRange(fila, c + 1); if (!rg.getFormula()) rg.setValue(v); } };
  poner(col.fecha, aFecha_(g.fecha));
  poner(col.item, String(g.item).trim());
  poner(col.monto, Math.round(+g.monto || 0));
  poner(col.cant, +g.cantidad || 1);
  SpreadsheetApp.flush();
  var nuevo = '';
  gastos_(leerEg_()).forEach(function (x) { if (x.fila === fila) nuevo = x.id; });
  return nuevo;
}

/** Borra una compra: vacía la fila (la plantilla y sus fórmulas quedan). */
function borrarGasto_(id) {
  var L = leerEg_(), col = L.col;
  gastos_(L).forEach(function (x) {
    if (x.id !== id) return;
    [col.fecha, col.item, col.monto, col.cant].forEach(function (c) {
      if (c == null) return;
      var rg = L.hoja.getRange(x.fila, c + 1);
      if (!rg.getFormula()) rg.clearContent();
    });
  });
  return id;
}

/** Lee la pestaña completa y la manda al panel. También podés correrla a mano para probar. */
function enviarTodo() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    var filas = pedidos_(leer_());
    var res = UrlFetchApp.fetch(URL_PANEL, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token_() },
      payload: JSON.stringify({ filas: filas })
    });
    if (res.getResponseCode() !== 200) throw new Error('El panel respondió ' + res.getResponseCode() + ': ' + res.getContentText());
    var out = JSON.parse(res.getContentText());
    if (out.avisos && out.avisos.length) SpreadsheetApp.getActive().toast('Revisar: ' + out.avisos.join(', '), 'Burolé', 6);
  } finally {
    // Los egresos van aparte: si fallan, los pedidos igual se sincronizan
    try { enviarEgresos_(); } catch (err) { console.warn(err); }
    lock.releaseLock();
  }
}

/** App web: el panel la llama para escribir en el Sheet. Responde { ok, id }. */
function doPost(e) {
  var salida = function (o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); };
  var lock = LockService.getScriptLock();
  try {
    var b = JSON.parse(e.postData.contents);
    if (!b.token || b.token !== token_()) return salida({ ok: false, error: 'Prohibido' });
    if (!lock.tryLock(20000)) return salida({ ok: false, error: 'Sheet ocupado, probá de nuevo' });
    var id = b.accion === 'gasto_borrar' ? borrarGasto_(b.id)
      : b.accion === 'gasto_guardar' ? guardarGasto_(b.id, b.gasto)
      : b.accion === 'borrar' ? borrarPedido_(b.id) : guardarPedido_(b.id, b.pedido);
    return salida({ ok: true, id: id });
  } catch (err) {
    return salida({ ok: false, error: String(err.message || err) });
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
}

/** Filas (número de fila en la hoja, desde 1) que forman el pedido con ese id. */
function filasDe_(L, id) {
  var out = [];
  if (!id) return out;
  for (var r = L.h + 1; r < L.datos.length; r++) if (esPedido_(L.datos[r], L.col) && hash_(clave_(L.datos[r], L.col)) === id) out.push(r + 1);
  return out;
}

function borrarPedido_(id) {
  var L = leer_(), filas = filasDe_(L, id);
  for (var i = filas.length - 1; i >= 0; i--) L.hoja.deleteRow(filas[i]);
  return id;
}

function aFecha_(iso) { var m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : iso; }
// El desplegable del Sheet tiene las opciones "Si " (con espacio) y "No": hay que escribir el texto EXACTO de la opción,
// si no, el chip queda gris en vez de verde/rojo. Se lee la opción de la validación de la celda.
function siNo_(v, rg) {
  var quiero = v ? 'si' : 'no';
  try {
    var dv = rg && rg.getDataValidation();
    if (dv && dv.getCriteriaType() === SpreadsheetApp.DataValidationCriteria.VALUE_IN_LIST) {
      var ops = dv.getCriteriaValues()[0] || [];
      for (var i = 0; i < ops.length; i++) if (norm_(ops[i]) === quiero) return ops[i];
    }
  } catch (e) {}
  return v ? 'Si' : 'No';
}

/** Crea o actualiza las filas de un pedido. Devuelve el id nuevo (cambia si cambian fecha o cliente). */
function guardarPedido_(id, p) {
  if (!p || !p.cliente || !p.fecha) throw new Error('Al pedido le falta cliente o fecha de entrega');
  var L = leer_(), col = L.col, hoja = L.hoja, filas = filasDe_(L, id);
  var items = (p.items || []).slice();
  if (!items.length) throw new Error('El pedido no tiene productos');

  // Filas que ya existen: se actualizan las del mismo producto, el resto se borra
  var usadas = [], sobran = [];
  filas.forEach(function (n) {
    var prod = norm_(L.datos[n - 1][col.prod]);
    var k = -1;
    for (var i = 0; i < items.length; i++) if (norm_(items[i].nombre) === prod) { k = i; break; }
    if (k >= 0) { usadas.push({ fila: n, item: items[k] }); items.splice(k, 1); } else sobran.push(n);
  });

  // Productos nuevos: primero en filas vacías de la plantilla, si no, filas nuevas antes del "Total"
  var libres = [], filaTotal = -1;
  for (var r = L.h + 1; r < L.datos.length; r++) {
    var f = L.datos[r];
    if (norm_(f[col.fp]) === 'total') { filaTotal = r + 1; break; }
    if (!String(f[col.cli] || '').trim() && !fecha_(f[col.fp]) && sobran.indexOf(r + 1) < 0) libres.push(r + 1);
  }
  // Reusar las filas que sobran antes que las vacías
  libres = sobran.splice(0, items.length).concat(libres);
  items.forEach(function (it) {
    var n = libres.shift();
    if (!n) {
      var antes = filaTotal > 0 ? filaTotal - 1 : hoja.getLastRow();
      hoja.insertRowAfter(antes);
      hoja.getRange(antes, 1, 1, hoja.getLastColumn()).copyTo(hoja.getRange(antes + 1, 1, 1, hoja.getLastColumn()));
      n = antes + 1;
      if (filaTotal > 0) filaTotal++;
    }
    usadas.push({ fila: n, item: it, nueva: true });
  });

  var poner = function (fila, c, v) { if (c != null) { var rg = hoja.getRange(fila, c + 1); if (!rg.getFormula()) rg.setValue(v); } };
  // Fila modelo: la primera fila de pedidos cargada a mano. De ahí se copia el formato y los desplegables
  // (con sus colores Si verde / No rojo), para que las filas que escribe el panel no queden en gris.
  var escritas = usadas.map(function (u) { return u.fila; }), modelo = -1;
  for (var m = L.h + 1; m < L.datos.length && modelo < 0; m++) if (esPedido_(L.datos[m], col) && escritas.indexOf(m + 1) < 0) modelo = m + 1;
  var c0 = Math.min(col.fp, col.cli, col.fe, col.prod), c1 = Math.max(col.hecho != null ? col.hecho : 0, col.pago != null ? col.pago : 0, col.total != null ? col.total : 0);
  usadas.forEach(function (u) {
    if (modelo > 0) {
      var origen = hoja.getRange(modelo, c0 + 1, 1, c1 - c0 + 1), destino = hoja.getRange(u.fila, c0 + 1, 1, c1 - c0 + 1);
      origen.copyTo(destino, SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
      origen.copyTo(destino, SpreadsheetApp.CopyPasteType.PASTE_DATA_VALIDATION, false);
    }
    poner(u.fila, col.fp, aFecha_(p.fechaPedido || p.fecha));
    // Si el nombre empieza con = + - @ se guarda como texto (apóstrofo), nunca como fórmula
    poner(u.fila, col.cli, /^[=+\-@]/.test(String(p.cliente)) ? "'" + p.cliente : p.cliente);
    poner(u.fila, col.fe, aFecha_(p.fecha));
    poner(u.fila, col.prod, u.item.nombre);
    poner(u.fila, col.uni, u.item.cantidad);
    if (u.nueva || !String(L.datos[u.fila - 1][col.precio] || '').trim()) poner(u.fila, col.precio, u.item.precio);
    poner(u.fila, col.total, u.item.cantidad * u.item.precio);
    if (col.hecho != null) poner(u.fila, col.hecho, siNo_(p.hecho, hoja.getRange(u.fila, col.hecho + 1)));
    if (col.pago != null) poner(u.fila, col.pago, siNo_(p.pagado, hoja.getRange(u.fila, col.pago + 1)));
    if (p.telefono && col.tel != null && !String((L.datos[u.fila - 1] || [])[col.tel] || '').trim()) poner(u.fila, col.tel, p.telefono);
    // Entregado: solo se toca si cambió (así no se borra lo que escribieron a mano en esa columna)
    var antes = u.nueva ? false : entregado_(L.datos[u.fila - 1][col.ent]);
    if (u.nueva || antes !== !!p.entregado) poner(u.fila, col.ent, p.entregado ? 'Entregado' : '');
  });
  // Pedido de la web: el código BU-… queda como nota en la celda del cliente (pasá el mouse para verlo)
  if (p.notaCelda) usadas.forEach(function (u) { hoja.getRange(u.fila, col.cli + 1).setNote(String(p.notaCelda)); });
  // Filas que sobraron del pedido viejo (producto sacado): se borran de abajo hacia arriba
  sobran.sort(function (a, b) { return b - a; }).forEach(function (n) { hoja.deleteRow(n); });

  // El id sale de lo que quedó escrito (las fechas pueden cambiar de formato al guardarse)
  SpreadsheetApp.flush();
  var L2 = leer_(), primera = usadas.map(function (u) { return u.fila; }).sort(function (a, b) { return a - b; })[0];
  var desplazadas = sobran.filter(function (n) { return n < primera; }).length;
  return hash_(clave_(L2.datos[primera - 1 - desplazadas], L2.col));
}

/** Ejecutar UNA vez: crea los activadores (con cada cambio, cada 5 minutos por las dudas, y Analytics cada hora). */
function instalar() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  var ss = SpreadsheetApp.getActive();
  ScriptApp.newTrigger('alCambiar').forSpreadsheet(ss).onChange().create();
  ScriptApp.newTrigger('enviarTodo').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('enviarAnalytics').timeBased().everyHours(1).create();
  enviarTodo();
  enviarAnalytics();
}

// ===== Google Analytics (GA4) -> pestaña Tráfico del panel =====
// Usa la cuenta de Google de quien instaló el script (la de Burolé), sin claves extra.
// Requiere los servicios avanzados "Google Analytics Data API" y "Google Analytics Admin API" (Servicios › + › Agregar).
var GA_MEDICION = 'G-X8E5VR962N';
var GA_EVENTOS = ['click_whatsapp', 'pedido_whatsapp', 'click_social', 'add_to_cart'];

/** Busca el id numérico de la propiedad GA4 que tiene el flujo G-X8E5VR962N (y lo guarda para la próxima).
 *  Si no lo encuentra solo, se puede cargar a mano: Propiedades del script › GA_PROPERTY = número de la propiedad. */
function propiedadGA_() {
  var props = PropertiesService.getScriptProperties(), id = props.getProperty('GA_PROPERTY');
  if (id) return String(id).replace(/\D/g, '');
  var tiene = function (flujos) { return (flujos || []).some(function (f) { return f.webStreamData && f.webStreamData.measurementId === GA_MEDICION; }); };
  var cuentas, flujosDe;
  if (typeof AnalyticsAdmin !== 'undefined') {
    // Servicio avanzado "Google Analytics Admin API": no hace falta habilitar nada en Google Cloud
    cuentas = AnalyticsAdmin.AccountSummaries.list({ pageSize: 200 }).accountSummaries || [];
    flujosDe = function (prop) { return AnalyticsAdmin.Properties.DataStreams.list(prop).dataStreams; };
  } else {
    var get = function (url) {
      var r = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
      if (r.getResponseCode() !== 200) throw new Error('Analytics Admin respondió ' + r.getResponseCode() + ' (agregá el servicio "Google Analytics Admin API"): ' + r.getContentText().slice(0, 200));
      return JSON.parse(r.getContentText());
    };
    cuentas = get('https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200').accountSummaries || [];
    flujosDe = function (prop) { return get('https://analyticsadmin.googleapis.com/v1beta/' + prop + '/dataStreams').dataStreams; };
  }
  for (var i = 0; i < cuentas.length; i++) {
    var ps = cuentas[i].propertySummaries || [];
    for (var j = 0; j < ps.length; j++) {
      if (tiene(flujosDe(ps[j].property))) {
        id = ps[j].property.split('/')[1];
        props.setProperty('GA_PROPERTY', id);
        return id;
      }
    }
  }
  throw new Error('No encuentro la propiedad de Analytics con ' + GA_MEDICION + ' en esta cuenta de Google');
}

function reporteGA_(prop, dims, metricas, filtro) {
  var pedido = { dateRanges: [{ startDate: '120daysAgo', endDate: 'today' }], dimensions: dims.map(function (d) { return { name: d }; }),
    metrics: metricas.map(function (m) { return { name: m }; }), limit: 10000 };
  if (filtro) pedido.dimensionFilter = filtro;
  var r = AnalyticsData.Properties.runReport(pedido, 'properties/' + prop);
  return (r.rows || []).map(function (f) {
    return f.dimensionValues.map(function (v) { return v.value; }).concat(f.metricValues.map(function (v) { return +v.value || 0; }));
  });
}
var isoGA_ = function (d) { return d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8); };

/** Trae visitas, clicks, de dónde vienen y dispositivos de los últimos 120 días y los manda al panel. */
function enviarAnalytics() {
  var prop = propiedadGA_();
  var datos = {
    propiedad: prop,
    dias: reporteGA_(prop, ['date'], ['activeUsers', 'sessions']).map(function (f) { return { fecha: isoGA_(f[0]), visitas: f[1], sesiones: f[2] }; }),
    // valor = suma del "value" del evento (en pedido_whatsapp es el total del carrito en ARS)
    eventos: reporteGA_(prop, ['date', 'eventName'], ['eventCount', 'eventValue'], { filter: { fieldName: 'eventName', inListFilter: { values: GA_EVENTOS } } })
      .map(function (f) { return { fecha: isoGA_(f[0]), evento: f[1], n: f[2], valor: Math.round(f[3]) }; }),
    fuentes: reporteGA_(prop, ['date', 'sessionDefaultChannelGroup'], ['sessions']).map(function (f) { return { fecha: isoGA_(f[0]), nombre: f[1], n: f[2] }; }),
    // Detalle de las visitas que GA4 marca como "pago" (sin Google Ads activo vienen de links con gclid o utm_medium=cpc)
    origenes: reporteGA_(prop, ['date', 'sessionDefaultChannelGroup', 'sessionSource', 'sessionMedium', 'sessionCampaignName'], ['sessions'],
      { filter: { fieldName: 'sessionDefaultChannelGroup', inListFilter: { values: ['Paid Search', 'Cross-network', 'Paid Other', 'Paid Shopping', 'Paid Video', 'Display'] } } })
      .map(function (f) { return { fecha: isoGA_(f[0]), canal: f[1], origen: f[2] + ' / ' + f[3], campana: f[4], n: f[5] }; }),
    dispositivos: reporteGA_(prop, ['date', 'deviceCategory'], ['sessions']).map(function (f) { return { fecha: isoGA_(f[0]), nombre: f[1], n: f[2] }; })
  };
  var res = UrlFetchApp.fetch(URL_PANEL.replace(/\/sheet$/, '/ga'), {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token_() }, payload: JSON.stringify(datos)
  });
  if (res.getResponseCode() !== 200) throw new Error('El panel respondió ' + res.getResponseCode() + ': ' + res.getContentText());
}
