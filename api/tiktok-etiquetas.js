/* /api/tiktok-etiquetas — el paso 3.
 *
 *   GET  ?d=CODIGO                      el parte EN SECO: que se haria
 *   GET  ?d=CODIGO&paquete=<id>         un paquete por dentro, para mirar
 *   GET  ?d=CODIGO&pdf=<id>             la etiqueta en PDF (por aqui, no
 *                                       directa, porque la de TikTok caduca y
 *                                       no deja que la lea otra pagina)
 *   POST { accion:'etiquetar', paquetes:[ids], hacer:true }   de verdad
 *
 * TODO VIVE EN UNA SOLA PUERTA A PROPOSITO: el plan gratis de Vercel solo deja
 * doce funciones y estamos en doce. Cada rama nueva aqui es una funcion que no
 * hay que crear.
 *
 * CREAR LA ETIQUETA NO TIENE VUELTA ATRAS: cierra el paquete y compra el
 * envio. Por eso el POST no hace nada sin `hacer: true` y sin una lista
 * explicita de paquetes: no existe el "etiquetalo todo" por accidente.
 *
 * DE DONDE SALE CADA COSA:
 *   los pedidos      -> /order/202309/orders/search   (AWAITING_SHIPMENT)
 *   que se combina   -> /fulfillment/202309/combinable_packages/search
 *   el paquete       -> package_id, que ya viene en cada linea del pedido
 *
 * LAS TANDAS SE MANTIENEN. Son un apaño de impresion —TikTok no sabe ordenar
 * por numero de prendas— pero ademas es como esta organizado el trabajo en la
 * app del almacen, asi que aqui se respetan tal cual.
 */
const { db, puerta, puedeLeer, puedeEscribir, noAutorizado, aTexto, aEntero, cuerpo } = require('./_lib');
const { PDFDocument } = require('pdf-lib');
const T = require('./_tiktok');

/* ===========================================================================
 * EL TACO SE GUARDA
 * ===========================================================================
 * Montar una tanda de 25 etiquetas son 7 segundos: cincuenta viajes a TikTok
 * (uno para la direccion de cada PDF y otro para bajarlo), y las funciones
 * corren en Washington mientras TikTok contesta desde Europa. Eso no se puede
 * arreglar desde aqui.
 *
 * Lo que si se puede es no pagarlo dos veces. El taco se monta UNA vez —en
 * cuanto la tanda acaba de enviarse, sin que nadie pulse nada— y se guarda ya
 * pegado. Cuando en el almacen abren el PDF, ya esta hecho: sale al momento, y
 * las veces que haga falta.
 *
 * Se guarda por CLAVE (dia + tanda), y con la lista de paquetes al lado: si un
 * dia el guardado fallo o se limpio, ?taco= sabe rehacerlo solo en vez de
 * dejar a nadie con un boton muerto.
 * ========================================================================= */
const ESQUEMA_TACO = [
  `create table if not exists tacos (
     clave  text primary key,
     dia    text not null default '',
     cuenta text not null default '',
     ids    text not null default '',
     hojas  integer not null default 0,
     pdf    bytea,
     creado timestamptz not null default now()
   )`,
  `create index if not exists tacos_dia on tacos (dia)`
];
let creandoTacos = null;
function asegurarTacos() {
  if (creandoTacos) return creandoTacos;
  creandoTacos = (async () => {
    const s = db();
    for (const x of ESQUEMA_TACO) await s.unsafe(x);
  })().catch((e) => { creandoTacos = null; throw e; });
  return creandoTacos;
}

async function guardarTaco(clave, cuenta, ids, pdf, hojas) {
  await asegurarTacos();
  const s = db();
  const dia = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid' }).format(new Date());
  await s`insert into tacos (clave, dia, cuenta, ids, hojas, pdf, creado)
          values (${clave}, ${dia}, ${cuenta}, ${ids.join(',')}, ${hojas}, ${pdf}, now())
          on conflict (clave) do update set dia = excluded.dia, cuenta = excluded.cuenta,
            ids = excluded.ids, hojas = excluded.hojas, pdf = excluded.pdf, creado = now()`;
  /* Una semana es de sobra: el taco de un directo se imprime ese dia y al
   * siguiente. Guardar meses de PDFs no le sirve a nadie y ocupa. */
  await s`delete from tacos where creado < now() - interval '7 days'`;
}

async function leerTaco(clave) {
  await asegurarTacos();
  const s = db();
  const f = await s`select ids, hojas, pdf from tacos where clave = ${clave}`;
  return f[0] || null;
}


const PEDIDOS = '/order/202309/orders/search';
const COMBINABLES = '/fulfillment/202309/combinable_packages/search';
/* EL PRESUPUESTO DE LA LECTURA, en dos tramos.
 *
 * Vercel corta la funcion al minuto. De ahi sale todo lo demas: leer pedidos,
 * leer que se puede combinar, y armar las tandas. Lo pendiente manda —sin ello
 * no se puede imprimir— y se lleva los primeros 38 segundos; lo ya enviado se
 * lleva hasta el 48, y quedan doce para lo que falta.
 *
 * Antes esto era UN tope de 25 s compartido por los dos. Con 962 pedidos
 * pendientes —tres cuentas emitiendo, 24 ago 2026— la lectura salia corta. */
const LIMITE_PENDIENTES_MS = 38000;
const LIMITE_MS = 48000;
const POR_PAGINA = 50;
/* Cuanto hacia atras se mira lo YA ENVIADO. Tres dias: un directo del viernes
 * que se imprime el domingo por la manana sigue entrando. Mas atras empieza a
 * mezclar remesas; para eso esta ?desde=. */
const VENTANA_H = 72;


const CORTES = [[1, 1], [2, 3], [4, 6], [7, 10], [11, 999]];

function leerCortes(texto) {
  const t = aTexto(texto).trim();
  if (!t) return CORTES;
  const fuera = [];
  for (const trozo of t.split(',')) {
    const [a, b] = trozo.split('-').map((x) => aEntero(x));
    if (a != null && b != null) fuera.push([a, b]);
  }
  return fuera.length ? fuera : CORTES;
}

/* Una prenda que no se va a enviar no cuenta para el tamaño del paquete: si
 * contara, un paquete de 6 con 4 canceladas caeria en la tanda que no es. */
const parada = (estado) => /CANCEL|RETURN|REFUND/i.test(aTexto(estado));
/* Balas al por mayor (9 nov 2026): sus etiquetas se imprimen a mano, fuera
 * de las tandas. Mismo criterio que /api/tiktok-pedidos. */
const esMayor = (nombre) => /\b\d+\s*(kg|kilos?)\b/i.test(aTexto(nombre));
/* España (16 nov 2026): sin sufijo BV/BTo/BTa no es del directo, se etiqueta a
 * mano. Mismo criterio que /api/tiktok-pedidos. */
const CUENTAS_ES = new Set(['billysvlc', 'billystourvlc', 'billystacos']);
const conSufijo = (nombre) => /(?:^|[\s\-|·(])(BV|BTo|BTa)\)?\s*$/i.test(aTexto(nombre).trim());
const fueraDelAlmacen = (nombre, cuenta) =>
  esMayor(nombre) || (CUENTAS_ES.has(cuenta) && !conSufijo(nombre));

/* ===========================================================================
 * LA TANDA NO PUEDE CAMBIAR MIENTRAS SE IMPRIME
 * ===========================================================================
 * EL FALLO DEL 23 AGO 2026, EN DIRECTO. La tanda 1 tenia 20 paquetes. Se
 * enviaron 19 y al abrir el PDF salio UNA hoja. Las otras 19 etiquetas
 * existian —creadas y pagadas—, pero esta funcion solo miraba
 * AWAITING_SHIPMENT y un paquete enviado SALE de esa lista. O sea: cuanto
 * mejor iba la impresion, menos etiquetas devolvia el PDF.
 *
 * Por eso se leen los DOS estados. Un pedido de hoy cuenta para su tanda esté
 * pendiente o ya enviado; lo unico que cambia es si hay que enviarlo o solo
 * recoger su etiqueta. Asi la tanda 3 es la tanda 3 antes de imprimir, a mitad
 * y despues, que es lo que espera quien tiene las tarjetas en la mano.
 * ========================================================================= */
async function unEstado(cuenta, t0, estado, desde, tope) {
  const fuera = [];
  let token = '', total = null, corto = false;
  /* 40 vueltas de 50 son 2.000 pedidos. Con tres cuentas emitiendo se llega:
   * el 24 ago 2026 habia 962 pendientes en un solo dia. */
  for (let vuelta = 0; vuelta < 60; vuelta++) {
    const params = { page_size: POR_PAGINA, sort_field: 'create_time', sort_order: 'ASC' };
    if (token) params.page_token = token;
    const cuerpoP = { order_status: estado };
    if (desde) cuerpoP.create_time_ge = desde;
    const r = await T.comoCuenta(cuenta, { camino: PEDIDOS, metodo: 'POST', params, cuerpo: cuerpoP });
    if (!r || r.code !== 0) throw new Error('pedidos: ' + aTexto(r && r.message));
    const d = r.data || {};
    for (const o of (d.orders || [])) if (o && o.id) fuera.push(o);
    if (total == null && d.total_count != null) total = Number(d.total_count);
    token = aTexto(d.next_page_token);
    if (!token) break;
    if (Date.now() - t0 > tope) { corto = true; break; }
  }
  return { pedidos: fuera, total, corto };
}

async function todosLosPedidos(cuenta, t0, desdeFuera) {
  /* 1. Lo que falta por enviar. Este es el numero que se compara con el
   *    "Pendiente de envio (68)" del Centro de vendedores. */
  /* ===========================================================================
   * LO PENDIENTE SE LEE ENTERO. LO DEMAS, SI DA TIEMPO.
   * ===========================================================================
   * EL FALLO DEL 24 AGO 2026, con el directo en marcha. Con tres cuentas
   * emitiendo habia 962 pedidos pendientes; los dos estados compartian un tope
   * de 25 segundos y la lectura salio con `listaCompleta: false`. Imprimir asi
   * deja pedidos fuera de las tandas, que es el error que mas cuesta: la prenda
   * esta en el perchero y no hay etiqueta que la saque.
   *
   * Lo pendiente y lo ya enviado NO valen lo mismo. Si falta un pendiente, esa
   * venta no se envia hoy. Si falta uno ya enviado, la tanda pierde una etiqueta
   * que ya existe y se puede recuperar. Asi que el presupuesto va por delante
   * para lo pendiente, y lo enviado se lleva lo que sobre.
   * ========================================================================= */
  const pend = await unEstado(cuenta, t0, 'AWAITING_SHIPMENT', null, LIMITE_PENDIENTES_MS);
  {
    const antes = pend.pedidos.length;
    pend.pedidos = pend.pedidos.filter((o) => antesDelCorte(cuenta, o.create_time));
    const fuera = antes - pend.pedidos.length;
    if (fuera && pend.total != null) pend.total = Math.max(0, pend.total - fuera);
  }

  /* 2. Y lo YA ENVIADO DE ESTA MISMA REMESA.
   *
   * "A la espera de recogida" arrastra dias enteros: pedirlo a pelo devolvia
   * 965 pedidos y metia en las tandas de hoy gente de anteayer. Asi que se
   * corta por fecha: desde el pedido pendiente mas antiguo. Ese es justo el
   * principio de lo que se esta imprimiendo hoy, y todo lo enviado despues es
   * de esta misma tanda de trabajo.
   *
   * Si ya no queda nada pendiente —porque el paso 3 acabo— se tira de las
   * ultimas 36 horas, que es un directo y su dia siguiente. */
  /* EL SUELO SON 36 HORAS, PASE LO QUE PASE.
   *
   * EL FALLO DEL 24 AGO 2026, con el almacen esperando. Se cogia la fecha del
   * pendiente mas antiguo a secas. Esa manana quedaban dos pedidos nuevos de
   * HOY sin enviar, asi que el corte se puso en hoy... y dejo fuera las setenta
   * etiquetas de anoche, que era justo lo que habia que imprimir. El PDF de la
   * tanda 2 salio con una hoja.
   *
   * El corte es el mas ANTIGUO de los dos: el pendiente mas viejo o hace 36
   * horas. Un pedido nuevo no puede encoger la ventana de lo que ya se envio. */
  const suelo = Math.floor(Date.now() / 1000) - VENTANA_H * 3600;
  let desde = suelo;
  for (const o of pend.pedidos) {
    const c = Number(o.create_time) || 0;
    if (c && c < desde) desde = c;
  }

  /* Y SE PUEDE DECIR A MANO. La ventana automatica acierta con el ritmo normal
   * —directo, imprimir, recoger— pero el 24 ago 2026 la remesa era del dia 22 y
   * se estaba imprimiendo el 24: se quedaba fuera. Cuando eso pasa, ?desde= lo
   * arregla sin tocar codigo, que es justo lo que hace falta con el almacen
   * esperando. Acepta una fecha (2026-08-22) o segundos. */
  if (desdeFuera) desde = desdeFuera;

  /* Y lo ya enviado con lo que quede del minuto. Si se corta, se dice: mejor
   * una tanda con una etiqueta de menos y avisando, que una que miente. */
  const ya = await unEstado(cuenta, t0, 'AWAITING_COLLECTION', desde, LIMITE_MS);

  const porId = new Map();
  for (const o of [...pend.pedidos, ...ya.pedidos]) porId.set(aTexto(o.id), o);
  return { pedidos: [...porId.values()], total: pend.total, corto: pend.corto || ya.corto, desde };
}

async function todosLosCombinables(cuenta, t0) {
  const grupos = [];
  let token = '';
  for (let vuelta = 0; vuelta < 20; vuelta++) {
    const params = { page_size: 50 };
    if (token) params.page_token = token;
    const r = await T.comoCuenta(cuenta, { camino: COMBINABLES, params });
    if (!r || r.code !== 0) throw new Error('combinables: ' + aTexto(r && r.message));
    const d = r.data || {};
    for (const g of (d.combinable_packages || [])) {
      grupos.push({ id: aTexto(g.id), pedidos: (g.order_ids || []).map(aTexto) });
    }
    token = aTexto(d.next_page_token);
    if (!token || Date.now() - t0 > LIMITE_MS) break;
  }
  return grupos;
}

const DETALLE = (id) => '/fulfillment/202309/packages/' + encodeURIComponent(id);
const ENVIAR = (id) => '/fulfillment/202309/packages/' + encodeURIComponent(id) + '/ship';
const DOCUMENTO = (id) => '/fulfillment/202309/packages/' + encodeURIComponent(id) + '/shipping_documents';
const COMBINAR = '/fulfillment/202309/packages/combine';

/* CORTE TEMPORAL POR FECHA - 6 dic 2026 (viernes 4 dic, Munich). QUITAR CUANDO SE HAYA IMPRIMIDO.
 * Alemania tiene pendientes de dos directos: el del viernes 4 dic (prendas en Munich)
 * y el del sabado 5 dic (prendas en Rotterdam, anunciadas con el almacen de
 * Munich). Si se leen juntos, los 11 compradores que compraron los dos dias
 * se juntan en un solo paquete con prendas en dos paises. Con este corte,
 * billys_de solo ve los pedidos creados ANTES de la fecha: el viernes se
 * imprime en Munich y el sabado queda intacto para despues. */
const CORTE_HASTA = { billys_de: Math.floor(Date.parse('2026-12-05T00:00:00+01:00') / 1000) };
const antesDelCorte = (cuenta, segundos) => {
  const c = CORTE_HASTA[cuenta];
  return !c || !segundos || Number(segundos) < c;
};


/* ===========================================================================
 * JUNTAR LOS PEDIDOS DE UN COMPRADOR EN UN SOLO BULTO
 * ===========================================================================
 * Esto es lo que en el Centro de vendedores hacia el dialogo de "combinar
 * pedidos", y es la mitad del paso 3 que faltaba. Sin esto, cada pedido sale
 * por su cuenta: quien ha ganado seis pujas recibe seis paquetes y le pagas
 * seis portes. El 23 ago 2026 eran 250 portes de mas en un solo dia.
 *
 * VA SIEMPRE ANTES DE ENVIAR, Y SI FALLA NO SE ENVIA. Enviar sin haber juntado
 * es exactamente el error caro, asi que un fallo aqui para ese paquete entero.
 *
 * La documentacion no deja claro como se manda el cuerpo, asi que se prueban
 * las formas que tienen sentido y se guarda cual ha entrado. Solo se pasa a la
 * siguiente si la queja es de FORMA (parametro invalido o falta algo): si
 * TikTok se queja de otra cosa, cambiar de forma no arregla nada y solo
 * esconde el motivo.
 * ========================================================================= */
async function combinar(cuenta, grupo, pedidos) {
  const formas = [
    { como: 'combinable_packages', cuerpo: { combinable_packages: [{ id: grupo, order_ids: pedidos }] } },
    { como: 'combinable_package_id', cuerpo: { combinable_package_id: grupo, order_ids: pedidos } },
    { como: 'id+order_ids', cuerpo: { id: grupo, order_ids: pedidos } },
    { como: 'order_ids', cuerpo: { order_ids: pedidos } }
  ];
  const intentos = [];
  for (const f of formas) {
    let r = null;
    try {
      r = await T.comoCuenta(cuenta, { camino: COMBINAR, metodo: 'POST', cuerpo: f.cuerpo });
    } catch (e) {
      intentos.push({ como: f.como, mensaje: String((e && e.message) || e).slice(0, 160) });
      continue;
    }
    const mensaje = aTexto(r && r.message).slice(0, 160);
    intentos.push({ como: f.como, code: r && r.code, mensaje });
    if (r && r.code === 0) {
      const d = r.data || {};
      const nuevo = aTexto(d.package_id || d.id ||
        ((d.packages || [])[0] || {}).id ||
        ((d.combined_packages || [])[0] || {}).id);
      return { ok: true, como: f.como, paquete: nuevo, intentos, data: d };
    }
    if (!/param|invalid|required|missing|body|format/i.test(mensaje)) break;
  }
  return { ok: false, intentos };
}

/* TIKTOK TARDA UNOS SEGUNDOS EN DEJAR IMPRIMIR LO QUE ACABA DE ENVIAR.
 *
 * Un segundo despues del ship contesta "Documents couldn't be printed before
 * shipped"; seis segundos despues lo da a la primera. Comprobado el 23 ago
 * 2026. Es la tercera vez que TikTok va por detras de si mismo (las
 * cancelaciones y el buscador de pedidos hacen lo mismo), asi que aqui se
 * espera y se reintenta en vez de dar por perdida la etiqueta. */
const ESPERAS = [0, 3000, 5000, 8000];
/* Para el bulto recien juntado: hasta cuatro intentos, unos 10 s en total. */
const ESPERAS_JUNTAR = [0, 2000, 3000, 5000];
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

/* La etiqueta de un paquete, ya creada. Devuelve la direccion del PDF. */
async function documentoDe(cuenta, paquete, tamano, insistir) {
  let ultimo = null;
  for (const espera of (insistir ? ESPERAS : [0])) {
    if (espera) await dormir(espera);
    const r = await T.comoCuenta(cuenta, {
      camino: DOCUMENTO(paquete),
      params: { document_type: 'SHIPPING_LABEL', document_size: tamano || 'A6' }
    });
    if (r && r.code === 0) {
      const d = r.data || {};
      return { ok: true, url: aTexto(d.doc_url || d.url), tipo: aTexto(d.doc_type) };
    }
    ultimo = { ok: false, mensaje: aTexto(r && r.message), code: r && r.code };
    /* Solo se insiste con el "todavia no": si el fallo es otro, insistir es
     * perder el tiempo y esconder el motivo. */
    if (!/before shipped|not shipped|arranged/i.test(ultimo.mensaje)) break;
  }
  return ultimo || { ok: false, mensaje: 'sin respuesta' };
}

/* VARIAS COSAS A LA VEZ, PERO NO TODAS.
 *
 * Los paquetes de una tanda no dependen unos de otros: juntar el bulto de un
 * comprador no toca el de otro. Hacerlos de uno en uno era lo que convertia 73
 * paquetes en doce minutos. De ocho en ocho son segundos, y ocho es un numero
 * con el que TikTok no se queja de que le apretemos.
 *
 * El resultado sale EN EL ORDEN QUE ENTRO, no en el que fue acabando: de ese
 * orden depende que el taco de etiquetas cuadre con las tarjetas. */
async function enParalelo(cosas, cuantos, hacer) {
  const fuera = new Array(cosas.length);
  let siguiente = 0;
  const turno = async () => {
    for (;;) {
      const i = siguiente++;
      if (i >= cosas.length) return;
      fuera[i] = await hacer(cosas[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(cuantos, cosas.length) }, turno));
  return fuera;
}

const A_LA_VEZ = 8;

/* Varias etiquetas en UN solo PDF, en el orden que se pidan.
 *
 * Es lo que hace que una tanda sea una impresion y no catorce. Y de paso el
 * orden lo ponemos nosotros: TikTok no sabe ordenar por numero de prendas, que
 * es justo el motivo por el que existen las tandas.
 *
 * Se piden todas a la vez y se pegan despues, en orden. Bajarlas de una en una
 * no aportaba nada: son descargas independientes. */
async function juntarPdf(cuenta, paquetes, tamano, insistir) {
  /* AQUI SI SE INSISTE. Y ESTE ERA EL FALLO DE FONDO DEL TACO EN BLANCO.
   *
   * Esto pedia el documento con `insistir = false`, o sea una sola vez. Pero
   * TikTok tarda unos segundos en tener la etiqueta lista despues de crearla, y
   * el paso 3 monta el taco JUSTO despues de crearlas: llegaba antes que las
   * etiquetas, se rendia a la primera y el taco salia vacio. `documentoDe` ya
   * sabe esperar y reintentar —solo ante el "todavia no", no ante otros
   * errores—, pero nadie se lo estaba pidiendo. */
  const trozos = await enParalelo(paquetes, A_LA_VEZ, async (id) => {
    try {
      const doc = await documentoDe(cuenta, id, tamano, insistir !== false);
      if (!doc.ok || !doc.url) return { id, error: doc.mensaje };
      const f = await fetch(doc.url);
      if (!f.ok) return { id, error: 'la direccion de TikTok respondio ' + f.status };
      return { id, bytes: await f.arrayBuffer() };
    } catch (e) {
      return { id, error: String((e && e.message) || e).slice(0, 160) };
    }
  });

  const fuera = await PDFDocument.create();
  const fallos = [];
  /* LAS HOJAS SE CUENTAN AQUI, SEGUN SE PEGAN. NO DESPUES DE GUARDAR.
   *
   * EL FALLO DEL 8 SEP 2026, y explica el taco en blanco de Holanda.
   * pdf-lib, al guardar un documento SIN NINGUNA PAGINA, le mete una pagina en
   * blanco. Y este return pedia `pdf` antes que `hojas`, o sea que guardaba
   * primero y contaba despues: con las 63 etiquetas fallando, `getPageCount()`
   * devolvia 1. De ahi salia todo lo demas:
   *
   *   - `ok: !!junto.hojas` decia que si, con cero etiquetas dentro
   *   - `if (junto.hojas && clave)` guardaba el taco en blanco
   *   - y `if (!junto.hojas)`, que existe justo para esto, no saltaba nunca
   *
   * El boton del almacen servia esa hoja en blanco para siempre, y el paso 3
   * decia que la tanda habia quedado montada. */
  let pegadas = 0;
  for (const t of trozos) {
    if (!t || t.error || !t.bytes) { fallos.push({ paquete: t && t.id, mensaje: (t && t.error) || 'sin respuesta' }); continue; }
    try {
      const dentro = await PDFDocument.load(t.bytes);
      const hojas = await fuera.copyPages(dentro, dentro.getPageIndices());
      for (const h of hojas) { fuera.addPage(h); pegadas++; }
    } catch (e) {
      fallos.push({ paquete: t.id, mensaje: String((e && e.message) || e).slice(0, 160) });
    }
  }
  const pdf = Buffer.from(await fuera.save());
  return { pdf, hojas: pegadas, fallos, pedidas: paquetes.length };
}

module.exports = puerta(async (req, res) => {
  const q = req.query || {};
  const cuenta0 = (aTexto(q.cuenta).trim() || 'billysvlc').toLowerCase();

  /* ---------- crear las etiquetas DE VERDAD ---------- */
  if (req.method === 'POST') {
    if (!puedeEscribir(req)) return noAutorizado(res, 'escribir');
    const b = cuerpo(req);
    const cuenta = (aTexto(b.cuenta).trim() || cuenta0);
    if (aTexto(b.accion) !== 'etiquetar') {
      return res.status(400).json({ ok: false, error: 'accion', detalle: "Solo entiendo { accion: 'etiquetar' }" });
    }
    /* Cada entrada puede venir como un id suelto —el paquete ya esta formado—
     * o como el bulto entero que hay que juntar antes: { paquete, grupo,
     * pedidos }. Lo segundo es lo que manda el paso 3, porque hasta que no se
     * combina no existe el paquete de verdad. */
    const ids = Array.isArray(b.paquetes) ? b.paquetes.map((x) => (
      (x && typeof x === 'object')
        ? { paquete: aTexto(x.paquete), grupo: aTexto(x.grupo || x.aCombinar),
            pedidos: (Array.isArray(x.pedidos) ? x.pedidos : []).map(aTexto).filter(Boolean) }
        : { paquete: aTexto(x), grupo: '', pedidos: [] }
    )).filter((x) => x.paquete || x.grupo) : [];
    if (!ids.length) {
      return res.status(400).json({ ok: false, error: 'sin-paquetes',
        detalle: 'Dime QUE paquetes. Aqui no hay "todos": etiquetar no tiene vuelta atras.' });
    }
    if (b.hacer !== true) {
      return res.status(400).json({ ok: false, error: 'sin-confirmar',
        detalle: 'Falta hacer:true. Son ' + ids.length + ' etiquetas y no se pueden deshacer.' });
    }

    /* ===========================================================================
     * ENVIAR NO ES IMPRIMIR — 23 ago 2026
     * ===========================================================================
     * La primera version hacia, por cada paquete: juntar, enviar y ESPERAR a
     * que TikTok dejara pedir la etiqueta (unos 6 s), uno detras de otro. Con
     * 73 paquetes eran doce minutos mirando una barra.
     *
     * Los seis segundos no se pueden quitar, pero SI se pueden pasar una sola
     * vez en lugar de setenta y tres: se envia todo primero y las etiquetas se
     * piden despues, cuando ya hace rato que TikTok se ha enterado. Para
     * entonces no hay nada que esperar.
     *
     * Asi que aqui NO se pide ninguna etiqueta. Aqui se junta y se envia, de
     * ocho en ocho. Las etiquetas salen del taco (?tacos=), que las baja todas
     * a la vez y las pega en el orden de las tarjetas. Es lo que hacia el
     * Centro de vendedores: seleccionar, imprimir, un PDF.
     * ========================================================================= */
    const t0 = Date.now();
    const conEtiqueta = b.conEtiqueta === true;   // el modo viejo, solo para pruebas
    const hechos = await enParalelo(ids, A_LA_VEZ, async (it) => {
      if (Date.now() - t0 > 45000) {
        /* Vercel corta al minuto. Lo que no ha dado tiempo se dice por su
         * nombre para que quien llama vuelva a pedir SOLO eso, en vez de
         * repetir la tanda entera. */
        return { paquete: it.paquete, grupo: it.grupo, ok: false, aTiempo: false,
                 mensaje: 'no ha dado tiempo, vuelve a pedirlo' };
      }
      let id = it.paquete;
      const paso = { paquete: id, grupo: it.grupo || null };
      try {
        /* 0. JUNTAR PRIMERO. Si este comprador tiene varios pedidos sueltos,
         *    van a un solo bulto antes de enviar nada. Si no se puede juntar,
         *    NO se envia: enviar sin juntar es pagar un porte por pedido. */
        if (it.grupo && it.pedidos.length > 1) {
          const c = await combinar(cuenta, it.grupo, it.pedidos);
          paso.juntados = it.pedidos.length;
          paso.comoSeJunta = c.como || null;
          if (!c.ok) {
            paso.ok = false;
            paso.mensaje = 'no he podido juntar los ' + it.pedidos.length + ' pedidos de este ' +
              'comprador, asi que NO lo envio: ' + ((c.intentos[c.intentos.length - 1] || {}).mensaje || '');
            paso.intentos = c.intentos;
            return paso;
          }
          if (c.paquete) { id = c.paquete; paso.paquete = id; }

          /* ===============================================================
           * JUNTAR NO ES QUE TIKTOK DIGA QUE SI - 16 sep 2026
           * ===============================================================
           * EL FALLO QUE SE COMIO 28 PRENDAS EN UNA SOLA MAÑANA, con el panel
           * diciendo "140 de 140" en verde.
           *
           * A un comprador con muchas prendas TikTok lo parte en varios lotes.
           * Al pedir juntar un lote contesta code 0 -o sea, que si- pero a
           * veces NO junta nada y no devuelve bulto nuevo. Entonces `id` se
           * quedaba siendo el bulto original, que lleva UN pedido, y se
           * mandaba ese: una etiqueta de una prenda y las otras seis del lote
           * tiradas en el perchero sin que nadie lo supiera. Paso con pilarpinna
           * el 14 sep (12 prendas, se juntaron 9) y con dos compradores el 16
           * sep (24 y 4 prendas sin etiqueta).
           *
           * Asi que ya no nos fiamos de lo que diga: se abre el bulto y se
           * cuenta que estan TODOS los pedidos que hemos pedido juntar. Si
           * falta uno, no se manda nada. Vale mas una tanda con fallos en rojo
           * -que se reintentan solos a la vuelta siguiente- que una tanda verde
           * que ha dejado prendas atras. */
          /* TIKTOK JUNTA CON RETRASO - 5 nov 2026. El bulto nuevo existe al
           * momento, pero tarda unos segundos en tener todos los pedidos dentro
           * y en dejarse enviar. Mirarlo una sola vez dejo sin etiqueta a un
           * comprador de 10 pedidos (Alemania, 4 nov) y a uno de 2 (España,
           * 5 nov); pedida un rato despues, salio a la primera. Asi que se
           * mira hasta cuatro veces, esperando un poco entre una y otra. */
          let dentro = [], faltan = it.pedidos.slice();
          for (const espera of ESPERAS_JUNTAR) {
            if (espera) await dormir(espera);
            const det = await T.comoCuenta(cuenta, { camino: DETALLE(id) });
            dentro = (((det && det.data) || {}).orders || []).map((o) => aTexto(o.id));
            faltan = it.pedidos.filter((p) => !dentro.includes(p));
            if (!faltan.length) break;
          }
          paso.dentroDelBulto = dentro.length;
          if (faltan.length) {
            paso.ok = false;
            paso.faltan = faltan;
            paso.mensaje = 'TikTok ha dicho que juntaba, pero el bulto solo lleva ' +
              dentro.length + ' de los ' + it.pedidos.length + ' pedidos de este comprador. ' +
              'NO lo envio: mandarlo asi deja ' + faltan.length + ' prendas sin etiqueta.';
            return paso;
          }
        }

        /* 1. Enviar: esto es lo que crea la etiqueta y cierra el paquete. El
         *    cuerpo va tal cual lo mande quien llama (vacio por defecto), para
         *    no inventarse un metodo de entrega que nadie ha pedido. */
        /* Si el bulto se acaba de juntar y TikTok aun no lo deja enviar, se
         * vuelve a pedir tras unos segundos. Con la misma clave, asi que
         * repetirlo nunca crea dos etiquetas. */
        let r = null;
        const esperasEnvio = (it.grupo && it.pedidos.length > 1) ? ESPERAS_JUNTAR : [0];
        for (const espera of esperasEnvio) {
          if (espera) await dormir(espera);
          r = await T.comoCuenta(cuenta, {
            camino: ENVIAR(id), metodo: 'POST',
            params: { idempotency_key: id },
            cuerpo: b.envio || {}
          });
          if (r && r.code === 0) break;
          if (/already|shipped|has been/i.test(aTexto(r && r.message))) break;
          if (Date.now() - t0 > 40000) break;
        }
        paso.enviado = !!(r && r.code === 0);
        paso.code = r && r.code;
        paso.mensaje = aTexto(r && r.message).slice(0, 200);
        /* UN PAQUETE QUE YA ESTABA ENVIADO NO ES UN FALLO. Pasa al repetir una
         * tanda que se quedo a medias, y hay que decir que ese esta bien: si se
         * contara como fallo, repetir nunca acabaria de cuadrar. */
        paso.ok = paso.enviado || /already|shipped|has been/i.test(paso.mensaje);

        /* 2. La etiqueta NO se pide aqui. Se pide al armar el taco, cuando
         *    TikTok ya lleva rato enterado y no hay que esperar a nadie. Este
         *    modo solo existe para las pruebas y para pedir una suelta. */
        if (conEtiqueta) {
          const doc = await documentoDe(cuenta, id, aTexto(b.tamano), true);
          paso.ok = doc.ok;
          paso.pdf = doc.url || null;
          if (!doc.ok && doc.mensaje) paso.mensajePdf = doc.mensaje;
        }
      } catch (e) {
        paso.ok = false;
        paso.mensaje = String((e && e.message) || e).slice(0, 200);
      }
      return paso;
    });

    const bien = hechos.filter((x) => x && x.ok).length;
    return res.status(200).json({
      ok: bien === hechos.length, cuenta,
      pedidas: ids.length, conEtiqueta: bien, enviados: bien,
      /* Los paquetes en el MISMO orden en que se pidieron —enParalelo lo
       * respeta— y con el id de DESPUES de juntar, que es el que hay que pedirle
       * al taco. */
      etiquetas: hechos, ms: Date.now() - t0
    });
  }

  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'metodo' });
  if (!puedeLeer(req)) return noAutorizado(res, 'leer');

  /* ---------- juntar UN grupo, a mano ----------
   * Para comprobar contra TikTok que forma acepta la llamada de combinar sin
   * jugarsela con una tanda entera. Hay que decir el grupo Y sus pedidos: aqui
   * no existe "juntalo todo". Juntar no cierra nada ni compra ningun porte
   * —eso lo hace enviar—, asi que se puede probar con un comprador de verdad. */
  if (aTexto(q.combinar)) {
    const suyos = aTexto(q.pedidos).split(',').map((x) => x.trim()).filter(Boolean);
    if (suyos.length < 2) {
      return res.status(400).json({ ok: false, error: 'sin-pedidos',
        detalle: 'Dime los pedidos del comprador separados por comas. Juntar uno solo no es juntar.' });
    }
    const c = await combinar(cuenta0, aTexto(q.combinar), suyos);
    return res.status(200).json(c);
  }

  /* ---------- EL TACO: una lista de paquetes, un PDF ----------
   * ?tacos=id1,id2,id3 pega esas etiquetas en ESE orden y ya esta. No
   * recalcula tandas ni vuelve a leer pedidos: se le dice que paquetes y los
   * junta. Es la salida de emergencia del fallo del 23 ago —cuando la lista de
   * pendientes se vacia segun se imprime, cualquier cosa que recalcule miente—
   * y de paso es lo mas rapido que hay: las baja todas a la vez. */
  /* ---------- EL TACO YA MONTADO ----------
   * ?taco=CLAVE devuelve el PDF que se guardo al acabar la tanda. Es el que
   * abre el boton del almacen: no habla con TikTok, sale al momento.
   *
   * Si por lo que sea no esta guardado pero si la lista de paquetes, se monta
   * ahora y se guarda. Un boton nunca se queda muerto. */
  if (aTexto(q.taco)) {
    const clave = aTexto(q.taco);
    const g = await leerTaco(clave);
    /* SI LO GUARDADO ESTA INCOMPLETO, SE REHACE. Un taco con menos hojas que
     * paquetes es un taco al que le faltan etiquetas, casi siempre porque se
     * monto antes de que TikTok las tuviera listas. Servirlo tal cual es
     * mandar a alguien a empaquetar sin etiqueta; rehacerlo cuesta segundos.
     * Esto ademas repara solo los tacos en blanco que se guardaron por el
     * fallo de las hojas mal contadas. */
    const cuantosIds = aTexto(g && g.ids).split(',').filter((x) => x.trim()).length;
    const completo = g && g.hojas >= cuantosIds && cuantosIds > 0;
    /* ?rehacer=1 lo vuelve a montar aunque lo guardado parezca completo.
     *
     * Hace falta para los tacos en blanco de una sola etiqueta: se guardaron
     * con "una hoja" —la que pdf-lib metia sola— y un paquete, asi que las
     * cuentas cuadran y no se rehacen por su cuenta. Y de paso es lo que hay
     * que pulsar cualquier dia que un taco salga raro, en vez de rehacer el
     * paso 3 entero. */
    const rehacer = !!aTexto(q.rehacer);
    if (g && g.pdf && g.hojas && completo && !rehacer) {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="' + clave.replace(/[^\w.-]/g, '-') + '.pdf"');
      res.setHeader('X-Billys-Taco', 'guardado');
      return res.status(200).end(Buffer.from(g.pdf));
    }
    const cuales = aTexto(g && g.ids).split(',').map((x) => x.trim()).filter(Boolean);
    if (!cuales.length) {
      return res.status(404).json({ ok: false, error: 'sin-taco',
        detalle: 'No hay ningun taco guardado con la clave "' + clave + '".' });
    }
    const junto = await juntarPdf(cuenta0, cuales, aTexto(q.tamano), true);
    if (!junto.hojas) {
      return res.status(502).json({ ok: false, error: 'sin-etiquetas',
        detalle: 'Ninguno de los ' + cuales.length + ' paquetes tiene etiqueta.',
        fallos: junto.fallos.slice(0, 5) });
    }
    try { await guardarTaco(clave, cuenta0, cuales, junto.pdf, junto.hojas); } catch (_) {}
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="' + clave.replace(/[^\w.-]/g, '-') + '.pdf"');
    res.setHeader('X-Billys-Taco', 'montado-ahora');
    if (junto.fallos.length) res.setHeader('X-Billys-Fallos', String(junto.fallos.length));
    return res.status(200).end(junto.pdf);
  }

  if (aTexto(q.tacos)) {
    const cuales = aTexto(q.tacos).split(',').map((x) => x.trim()).filter(Boolean);
    if (!cuales.length) return res.status(400).json({ ok: false, error: 'sin-paquetes' });
    const clave = aTexto(q.clave);
    const t1 = Date.now();
    const junto = await juntarPdf(cuenta0, cuales, aTexto(q.tamano), true);
    /* Sin una sola etiqueta dentro no se guarda NADA: guardar el vacio es lo
     * que dejaba el boton del almacen sirviendo una hoja en blanco para
     * siempre. Incompleto si se guarda —algo es mejor que nada para imprimir lo
     * que hay—, pero abajo queda apuntado cuantas faltan y ?taco= lo rehace. */
    if (junto.hojas > 0 && clave) { try { await guardarTaco(clave, cuenta0, cuales, junto.pdf, junto.hojas); } catch (_) {} }

    /* ?montar=1 NO devuelve el PDF, solo dice que ha quedado montado. Es lo que
     * llama el paso 3 al acabar cada tanda: nadie va a mirar ese PDF todavia y
     * bajarse un mega para tirarlo es tonteria. */
    if (aTexto(q.montar)) {
      /* COMPLETO O NO ESTA. Un taco al que le falta una etiqueta es un paquete
       * que alguien va a empaquetar sin poder pegarle nada, asi que se dice que
       * NO ha ido bien aunque haya hojas: quien mira el paso 3 tiene que
       * enterarse ahi, no delante de la impresora. */
      return res.status(200).json({
        ok: junto.hojas > 0 && junto.fallos.length === 0,
        clave: clave || null, paquetes: cuales.length, hojas: junto.hojas,
        kb: Math.round(junto.pdf.length / 1024),
        fallos: junto.fallos.slice(0, 5), faltan: junto.fallos.length,
        ms: Date.now() - t1 });
    }

    if (!junto.hojas) {
      return res.status(502).json({ ok: false, error: 'sin-etiquetas',
        detalle: 'Ninguno de los ' + cuales.length + ' paquetes tiene etiqueta.',
        fallos: junto.fallos.slice(0, 5) });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="taco.pdf"');
    if (junto.fallos.length) res.setHeader('X-Billys-Fallos', String(junto.fallos.length));
    return res.status(200).end(junto.pdf);
  }

  /* ---------- LOS PEDIDOS DE UN ESTADO, CON SU PAQUETE DE AHORA ----------
   * ?estado=AWAITING_COLLECTION[&desde=<epoch>]
   *
   * Existe por el lio del 24 ago 2026: al juntar, el bulto cambia de
   * identificador, y los ids apuntados antes de juntar ya no valen para pedir
   * la etiqueta. Cuando algo se pierde de vista, esto dice donde esta cada
   * pedido AHORA y con que paquete, que es lo que necesita ?tacos=. */
  if (aTexto(q.estado)) {
    const t1 = Date.now();
    const r = await unEstado(cuenta0, t1, aTexto(q.estado).toUpperCase(), aEntero(q.desde));
    return res.status(200).json({
      ok: true, estado: aTexto(q.estado).toUpperCase(), cuantos: r.pedidos.length, total: r.total, corto: r.corto,
      pedidos: r.pedidos.map((o) => ({
        id: aTexto(o.id), estado: aTexto(o.status), creado: o.create_time,
        comprador: aTexto((o.recipient_address || {}).name),
        prendas: (o.line_items || []).length,
        paquetes: [...new Set((o.line_items || []).map((l) => aTexto(l.package_id)).filter(Boolean))]
      }))
    });
  }

  /* ---------- DE QUE CUENTA ES CADA PRODUCTO, A MANO ----------
   * ?fijar=<producto>&cuenta_es=<nombre>
   *
   * EL FALLO DEL 25 AGO 2026. El rotulo de la cuenta se aprende de las
   * analiticas de directos, y ese dia vinieron VACIAS: los tres productos del
   * dia se quedaron con lo que hubiera guardado de antes y dos directos
   * distintos acabaron los dos como "billystourvlc". Como cada directo numera
   * sus prendas desde el 1, en el perchero habia dos numeros 47 con el mismo
   * cartel.
   *
   * Con el almacen esperando no se puede depender de que TikTok conteste. Esto
   * escribe el rotulo a mano y manda sobre lo aprendido. Es la valvula de
   * escape, no la via normal.
   *
   * ?verProductos=1 enseña lo que hay guardado, que es lo primero que hay que
   * mirar cuando un cartel sale cambiado. */
  if (aTexto(q.verProductos)) {
    const D = require('./_directos');
    await D.asegurarTablas();
    const s = db();
    const filas = await s`select producto, cuenta, directo, titulo, visto
                          from tiktok_productos order by visto desc limit 40`;
    return res.status(200).json({ ok: true, cuantos: filas.length, productos: filas });
  }

  if (aTexto(q.fijar)) {
    if (!puedeEscribir(req)) return noAutorizado(res, 'escribir');
    const prod = aTexto(q.fijar), nombre = aTexto(q.cuenta_es).trim();
    if (!nombre) return res.status(400).json({ ok: false, error: 'sin-cuenta',
      detalle: 'Dime de que cuenta es: &cuenta_es=billysvlc' });
    const D = require('./_directos');
    await D.guardar(prod, nombre, 'a mano', 'fijado a mano');
    const s = db();
    const f = await s`select producto, cuenta from tiktok_productos where producto = ${prod}`;
    return res.status(200).json({ ok: true, fijado: f[0] || null });
  }

  /* ---------- LOS DIRECTOS Y SUS PRODUCTOS ----------
   * ?directos=1 saca cada sesion con su username, sus horas y que producto se
   * vendio en ella. Es de donde sale el rotulo de la cuenta, y el 25 ago 2026
   * dos directos distintos acabaron los dos como "billystourvlc": sin poder
   * mirar esto no hay forma de saber cual es cual. */
  if (aTexto(q.directos)) {
    const D = require('./_directos');
    const lista = await D.directos(cuenta0, aEntero(q.dias) || 3);
    const fuera = [];
    for (const d of lista.slice(0, aEntero(q.cuantos) || 8)) {
      const ps = await D.productosDe(cuenta0, d.id);
      fuera.push({
        directo: d.id, cuenta: d.cuenta,
        empezo: d.empezo ? new Date(d.empezo).toISOString() : null,
        acabo: d.acabo ? new Date(d.acabo).toISOString() : null,
        prendas: d.prendas,
        productos: ps.map((p) => ({ id: p.id, vendidas: p.vendidas, titulo: p.titulo }))
      });
    }
    return res.status(200).json({ ok: true, directos: fuera });
  }

  /* ---------- un paquete por dentro ---------- */
  if (aTexto(q.paquete)) {
    const r = await T.comoCuenta(cuenta0, { camino: DETALLE(aTexto(q.paquete)) });
    return res.status(200).json({ ok: r && r.code === 0, code: r && r.code, mensaje: r && r.message, data: r && r.data });
  }

  /* ---------- el PDF de una etiqueta, servido desde aqui ----------
   * La direccion que da TikTok caduca y no se puede leer desde otra pagina
   * (el navegador lo corta). Pasandola por aqui, la pagina de imprimir puede
   * juntar las etiquetas en un solo PDF sin pelearse con nadie. */
  if (aTexto(q.pdf)) {
    const doc = await documentoDe(cuenta0, aTexto(q.pdf), aTexto(q.tamano), true);
    if (!doc.ok || !doc.url) return res.status(502).json({ ok: false, error: 'sin-documento', detalle: doc.mensaje || 'TikTok no ha dado la etiqueta' });
    const f = await fetch(doc.url);
    if (!f.ok) return res.status(502).json({ ok: false, error: 'sin-pdf', detalle: 'la direccion de TikTok ha respondido ' + f.status });
    const bytes = Buffer.from(await f.arrayBuffer());
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="etiqueta-' + aTexto(q.pdf) + '.pdf"');
    return res.status(200).end(bytes);
  }

  const cuenta = cuenta0;
  const cortes = leerCortes(q.cortes);
  const t0 = Date.now();

  /* ?desde=2026-08-22 (o en segundos) fuerza desde donde se mira lo ya
   * enviado. Sin el, la ventana la pone el codigo. */
  const desdeMano = (() => {
    const v = aTexto(q.desde).trim();
    if (!v) return null;
    if (/^\d+$/.test(v)) return Number(v);
    const d = new Date(v);
    return isNaN(d) ? null : Math.floor(d.getTime() / 1000);
  })();

  const { pedidos, total, corto, desde } = await todosLosPedidos(cuenta, t0, desdeMano);
  const grupos = await todosLosCombinables(cuenta, t0);

  /* Que pedidos estan pendientes de juntarse con otros del mismo comprador. Si
   * se etiqueta uno de estos por su cuenta, ese comprador acaba con dos bultos
   * y se pagan dos portes: por eso combinar va SIEMPRE antes que etiquetar. */
  const enGrupo = new Map();
  for (const g of grupos) for (const p of g.pedidos) enGrupo.set(p, g.id);

  /* EL PAQUETE DE VERDAD ES EL DE DESPUES DE COMBINAR.
   *
   * Hoy, antes de combinar, cada pedido es su propio bulto de una prenda: si
   * se calculan las tandas ahora, salen 324 paquetes de 1 prenda y las tandas
   * no significan nada. El bulto que se va a etiquetar es el que resulta de
   * juntar los pedidos de un mismo comprador, asi que la clave es el grupo
   * combinable cuando lo hay, y el package_id cuando no.
   *
   * Los grupos traen tambien pedidos que no estan en nuestra lista (de otros
   * dias o ya enviados). Se ignoran: aqui solo cuentan los que se van a
   * etiquetar hoy. */
  const paquetes = new Map();
  const sueltos = [];
  for (const o of pedidos) {
    const lineas = o.line_items || [];
    const vivas = lineas.filter((l) => !parada(l.display_status) && !fueraDelAlmacen(l.product_name, cuenta));
    if (lineas.length && lineas.every((l) => fueraDelAlmacen(l.product_name, cuenta))) continue;
    const idPaquete = aTexto((lineas.find((l) => l.package_id) || {}).package_id) ||
                      aTexto(((o.packages || [])[0] || {}).id);
    const nombre = aTexto((o.recipient_address || {}).name);

    const grupo = enGrupo.get(aTexto(o.id)) || null;
    const clave = grupo || idPaquete;
    if (!clave) { sueltos.push({ pedido: aTexto(o.id), comprador: nombre }); continue; }

    if (!paquetes.has(clave)) {
      paquetes.set(clave, {
        paquete: idPaquete, comprador: nombre, pedidos: [], prendas: 0,
        numeros: [], piezas: [], aCombinar: grupo, yaTieneEtiqueta: false,
        /* Pedido a pedido, no de golpe: ver el comentario de abajo. */
        conEtiqueta: [], sinEtiqueta: [], paqueteSinEtiqueta: ''
      });
    }
    const p = paquetes.get(clave);
    p.pedidos.push(aTexto(o.id));
    p.prendas += vivas.length;
    /* YA ENVIADO = YA TIENE ETIQUETA, y por tanto no hay que juntarlo ni
     * enviarlo otra vez: solo recoger su PDF para el taco. Se mira el estado
     * del pedido y tambien el numero de seguimiento, porque TikTok tarda unos
     * segundos en cambiar el estado y el seguimiento aparece antes. */
    /* EL 14 SEP 2026 ESTO DEJO DOS PRENDAS SIN ETIQUETA Y SIN QUE NADIE SE
     * ENTERARA, y el fallo estaba justo aqui.
     *
     * `yaTieneEtiqueta` era del PAQUETE y se ponia en cuanto UN pedido traia
     * numero de seguimiento. Como el paquete es el comprador entero, a una
     * clienta que compro antes y despues de imprimir el primer taco le quedaron
     * los pedidos nuevos DENTRO de un paquete marcado como ya enviado, y el
     * paso 3 se salta entero lo marcado. Sus dos prendas nunca tuvieron
     * etiqueta, la app las seguia enseñando para recoger, y en TikTok siguen
     * pendientes de envio.
     *
     * Ahora se mira PEDIDO A PEDIDO. Un paquete solo cuenta como enviado si
     * TODOS los suyos lo estan; si hay mezcla, los que faltan salen por su
     * nombre para poder etiquetarlos. */
    let esteYaVa = /COLLECTION|TRANSIT|DELIVER|COMPLET/i.test(aTexto(o.status));
    for (const l of vivas) {
      const n = parseInt(aTexto(l.seller_sku).replace(/[^\d]/g, ''), 10);
      if (Number.isFinite(n)) p.numeros.push(n);
      p.piezas.push({ num: Number.isFinite(n) ? n : null, rack: aTexto(l.product_id) });
      if (aTexto(l.tracking_number)) esteYaVa = true;
    }
    (esteYaVa ? p.conEtiqueta : p.sinEtiqueta).push(aTexto(o.id));
    /* El id de bulto de un pedido QUE AUN NO VA. `p.paquete` es el del primer
     * pedido que entro, y en un paquete a medias ese puede ser justo uno de los
     * que ya salieron: enviar con ese id seria enviar lo ya enviado y dejar lo
     * de la clienta otra vez en el perchero. */
    if (!esteYaVa && !p.paqueteSinEtiqueta) p.paqueteSinEtiqueta = idPaquete;
  }

  const lista = [...paquetes.values()].filter((p) => p.prendas > 0);
  for (const p of lista) {
    p.numeros.sort((a, b) => a - b);
    /* Enviado del todo, no "enviado un poco". */
    p.yaTieneEtiqueta = p.sinEtiqueta.length === 0 && p.conEtiqueta.length > 0;
    p.mixto = p.conEtiqueta.length > 0 && p.sinEtiqueta.length > 0;
  }

  /* EL ORDEN DEL TACO TIENE QUE SER EL DE LAS TARJETAS.
   *
   * Esta regla NO es mia: esta copiada de calcularTandas() en flujo.js, que es
   * la que ordena las tarjetas que ven quien recoge y quien empaqueta. Si las
   * dos no dicen lo mismo, el empaquetador tiene delante una tarjeta y en la
   * mano la etiqueta de otro. Paso el 11 ago 2026 por ordenar solo por numero
   * de prendas. SI SE TOCA UNA, SE TOCA LA OTRA.
   *
   *   1. Los racks se recorren de mas prendas a menos (cuentasDe).
   *   2. Dentro de un paquete, las prendas van por rack y luego por numero.
   *   3. El CIERRE de un paquete es el numero mas alto del ULTIMO rack que se
   *      recorre: el momento en que ese paquete se puede cerrar.
   *   4. En la tanda: por numero de prendas, y a igualdad, por cierre.
   */
  const porRack = new Map();
  for (const p of lista) for (const x of p.piezas) porRack.set(x.rack, (porRack.get(x.rack) || 0) + 1);
  const ordenRack = new Map([...porRack.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .map(([k], i) => [k, i]));
  const rack = (r) => (ordenRack.get(r) == null ? 99 : ordenRack.get(r));

  for (const p of lista) {
    p.piezas.sort((a, b) => rack(a.rack) - rack(b.rack) ||
                            ((a.num == null ? 1e9 : a.num) - (b.num == null ? 1e9 : b.num)));
    const ultimo = p.piezas.length ? p.piezas[p.piezas.length - 1].rack : '';
    const delUltimo = p.piezas.filter((x) => x.rack === ultimo);
    p.cierre = delUltimo.length ? Math.max(...delUltimo.map((x) => x.num || 0)) : 0;
    p.ordenCierre = rack(ultimo) * 1e6 + p.cierre;
  }

  const tandas = cortes.map(([min, max]) => {
    const dentro = lista.filter((p) => p.prendas >= min && p.prendas <= max);
    dentro.sort((a, b) => a.prendas - b.prendas || (a.ordenCierre || 0) - (b.ordenCierre || 0));
    return {
      tanda: min === max ? String(min) + ' prenda' : min + '-' + (max >= 999 ? '+' : max) + ' prendas',
      min, max,
      paquetes: dentro.length,
      prendas: dentro.reduce((a, p) => a + p.prendas, 0),
      /* El orden en que saldrian las etiquetas del PDF. */
      /* Los que ya estan enviados no hay que volver a enviarlos: cuentan para
       * la tanda y para el taco, pero el paso 3 los salta. */
      porEnviar: dentro.filter((p) => !p.yaTieneEtiqueta).length,
      orden: dentro.map((p) => ({ paquete: p.paquete, comprador: p.comprador,
                                  prendas: p.prendas, del: p.numeros[0], al: p.numeros[p.numeros.length - 1],
                                  cierre: p.cierre, aCombinar: p.aCombinar,
                                  yaTieneEtiqueta: p.yaTieneEtiqueta,
                                  /* Mezcla de enviado y sin enviar: los que faltan van
                                   * aqui para que el paso 3 pueda etiquetar SOLO esos. */
                                  mixto: !!p.mixto, sinEtiqueta: p.sinEtiqueta,
                                  paqueteSinEtiqueta: p.paqueteSinEtiqueta || '',
                                  /* TODOS los numeros de prenda, no solo el primero y
                                   * el ultimo: son los que van en la tarjeta de quien
                                   * recoge, y sin ellos no se puede armar la tarjeta
                                   * desde aqui. */
                                  numeros: p.numeros,
                                  /* Los pedidos van con el bulto: hasta que no se
                                   * juntan, el paquete de verdad no existe, y quien
                                   * llame al POST necesita saber que junta. */
                                  pedidos: p.pedidos }))
    };
  });

  const sinTanda = lista.filter((p) => !cortes.some(([a, b]) => p.prendas >= a && p.prendas <= b));

  /* ---------- UNA TANDA ENTERA, EN UN SOLO PDF ----------
   * ?tandaPdf=3 devuelve las etiquetas de la tanda 3 pegadas y en el orden de
   * las tarjetas. Una direccion, una impresion. Solo junta lo que YA tiene
   * etiqueta: esto no crea ninguna. */
  const cual = aEntero(q.tandaPdf);
  if (cual != null) {
    const t = tandas[cual - 1];
    if (!t) return res.status(400).json({ ok: false, error: 'tanda', detalle: 'Solo hay ' + tandas.length + ' tandas.' });
    if (!t.orden.length) return res.status(400).json({ ok: false, error: 'tanda-vacia', detalle: 'La tanda ' + cual + ' no tiene paquetes.' });

    const junto = await juntarPdf(cuenta, t.orden.map((p) => p.paquete), aTexto(q.tamano));
    if (!junto.hojas) {
      return res.status(502).json({ ok: false, error: 'sin-etiquetas',
        detalle: 'Ninguno de los ' + t.orden.length + ' paquetes tiene etiqueta todavia. Hay que crearlas primero.',
        fallos: junto.fallos.slice(0, 5) });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="tanda-' + cual + '.pdf"');
    /* Si alguna se ha quedado fuera se dice en una cabecera: el PDF sale igual
     * —mas vale imprimir 13 que ninguna— pero queda constancia de cual falta. */
    if (junto.fallos.length) res.setHeader('X-Billys-Fallos', String(junto.fallos.length));
    return res.status(200).end(junto.pdf);
  }

  return res.status(200).json({
    ok: true,
    enSeco: true,
    aviso: 'Esto NO ha creado ninguna etiqueta ni ha combinado nada. Solo mira.',
    cuenta,
    resumen: {
      pedidos: pedidos.length, totalQueDiceTikTok: total, listaCompleta: !corto,
      /* Desde donde se ha mirado lo ya enviado. Va a la vista para que, cuando
       * un PDF salga corto, se vea de un vistazo si el corte es el problema. */
      loYaEnviadoDesde: new Date(desde * 1000).toISOString(),
      /* Paquetes DESPUES de combinar, que son los que se van a etiquetar. */
      paquetes: lista.length,
      prendas: lista.reduce((a, p) => a + p.prendas, 0),
      gruposACombinar: grupos.length,
      pedidosDentroDeEsosGrupos: grupos.reduce((a, g) => a + g.pedidos.length, 0),
      /* De esos grupos, los que de verdad tocan a la lista de hoy. El resto
       * son de otros dias o ya enviados y no se van a tocar. */
      gruposQueTocanAHoy: lista.filter((p) => p.aCombinar).length,
      pedidosQueSeJuntan: lista.filter((p) => p.aCombinar).reduce((a, p) => a + p.pedidos.length, 0),
      /* Lo que se ahorra: cada pedido que se junta con otro es un porte menos. */
      portesQueSeAhorran: lista.filter((p) => p.aCombinar).reduce((a, p) => a + p.pedidos.length - 1, 0),
      paquetesQueYaTienenEtiqueta: lista.filter((p) => p.yaTieneEtiqueta).length,
      /* LO QUE HAY QUE MIRAR CUANDO SE IMPRIME DOS VECES EL MISMO DIA. */
      paquetesAMedias: lista.filter((p) => p.mixto).length,
      prendasSinEtiquetaEnEsosPaquetes: lista.filter((p) => p.mixto)
        .reduce((a, p) => a + p.sinEtiqueta.length, 0),
      pedidosSinPaquete: sueltos.length,
      paquetesFueraDeTanda: sinTanda.length
    },
    /* Lo que se llamaria si esto no fuera en seco. Escrito para poder contarlo
     * antes de apretar, no despues. */
    llamadasQueHaria: {
      'packages/combine': grupos.length,
      'packages/combine (solo los de hoy)': lista.filter((p) => p.aCombinar).length,
      'packages/{id}/ship': lista.length,
      'packages/{id}/shipping_documents': lista.length
    },
    tandas,
    sinTanda: sinTanda.map((p) => ({ paquete: p.paquete, prendas: p.prendas })),
    sueltos,
    ms: Date.now() - t0
  });
});
