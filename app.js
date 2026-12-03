import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import * as XLSX from "https://esm.sh/xlsx@0.18.5";
import * as pdfjsLib from "https://esm.sh/pdfjs-dist@4.6.82/build/pdf.mjs";
import { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SCHEMA, VAPID_PUBLIC_KEY } from "./config.js";
import { renderizarImputacionDocx, puedeGenerarImputacion, buscarOficialConstato, tokens, construirDatosImputacion } from "./lib/imputacion.js";
import { renderizarActaNoDescargoDocx, puedeGenerarActaNoDescargo, plazoDescargoVencido, fechaLimiteDescargo, buscarInvestigado, construirDatosActaNoDescargo } from "./lib/actaNoDescargo.js";
import { renderizarOrdenSancionDocx, puedeGenerarOrdenSancion, opcionesTercio, analisisSinDescargoDefault, construirDatosOrdenSancion } from "./lib/ordenSancion.js";
import { renderizarArchivoProcedimientoDocx, puedeGenerarArchivoProcedimiento } from "./lib/archivoProcedimiento.js";
import { getInfraccion, normalizarCodigoInfraccion, ANEXO_I } from "./lib/anexoI.js";
import { listarDirectivas, directivasParaIA, guardarDirectiva, eliminarDirectiva, subirArchivoDirectiva } from "./lib/directivas.js";
import { listarDocumentosInstitucionales, listarFirmasDocumentos, firmarDocumento, actualizarContenidoDocumentoInstitucional } from "./lib/cumplimiento.js";
import { Chart } from "https://esm.sh/chart.js@4.4.4/auto";
import saveAs from "https://esm.sh/file-saver@2.0.5";
import { nombreCompletoVisible, cipDelEfectivoBuscado, tipoFalloBusqueda, normalizarNumeroOficio, sancionDelCaso, fechaCompacta, hechoConRolDeServicio } from "./lib/utils.js";
import { datosDelOficio, faltaParaElOficio, renderizarOficioRemisionDocx } from "./lib/oficioRemision.js";
import { fechaLima, horaLima, hoyLima } from "./lib/fechas.js";
import { esClaveInicial, validarClaveNueva } from "./lib/acceso.js";
import { interpretarResultadoRol, rolParaFecha } from "./lib/rolServicio.js";
import { leerPuestoDelRol, periodoDelRol, textoPorPosicion } from "./lib/lectorRol.js";
import { normalizarError, crearLimitador, sinParametros } from "./lib/errores.js";
import { restaurarNombres, seudonimizarInvestigados } from "./lib/privacidad.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = "https://esm.sh/pdfjs-dist@4.6.82/build/pdf.worker.mjs";

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  db: { schema: SUPABASE_SCHEMA },
});

// Llama a una función del servidor (Edge Function) con la misma respuesta que
// supabase.functions.invoke, pero si falla, el error trae el motivo real que
// envió el servidor ("La IA no devolvió...", "Debe iniciar sesión", etc.) en
// vez del genérico "Edge Function returned a non-2xx status code".
async function invocarFuncion(nombre, opciones) {
  const respuesta = await supabase.functions.invoke(nombre, opciones);
  if (!respuesta.error) return respuesta;
  const original = respuesta.error;
  let detalle = "";
  const contexto = original?.context;
  if (contexto?.clone) {
    try {
      const cuerpo = await contexto.clone().json();
      detalle = cuerpo?.error || cuerpo?.message || "";
    } catch (_) {
      try { detalle = (await contexto.clone().text()).slice(0, 300); } catch (_) { /* sin cuerpo legible */ }
    }
  }
  const estado = Number(contexto?.status) || 0;
  if (!detalle && [504, 546].includes(estado)) detalle = "El servidor tardó demasiado en responder. Intente de nuevo; si el documento es largo, pruebe con menos páginas.";
  if (!detalle) return respuesta;
  const error = new Error(detalle);
  error.context = contexto;
  error.original = original;
  return { ...respuesta, error };
}

// ---------- Lectura de PDF/imagen (texto seleccionable o IA con visión) ----------
// Antes esto usaba tesseract.js (OCR genérico corriendo en el navegador):
// lentísimo en documentos largos (minutos) y con errores frecuentes en
// escaneos reales (sellos, membretes, mala calidad). Ahora, cuando el PDF no
// tiene texto seleccionable, cada página se manda como imagen a la función
// "extraer-texto-vision" (Claude con visión) -- mucho más preciso, y corre
// en el servidor en vez de trabar el navegador del oficial.
// Una página por solicitud: con varias páginas densas la respuesta de la IA se
// cortaba (límite de salida) y la función respondía "formato no reconocible".
const PAGINAS_POR_LOTE_VISION = 1;

function canvasABase64Jpeg(canvas) {
  const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

async function blobABase64(blob) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

async function transcribirPaginasConIA(paginas, onEstado) {
  const lotes = [];
  for (let i = 0; i < paginas.length; i += PAGINAS_POR_LOTE_VISION) {
    lotes.push(paginas.slice(i, i + PAGINAS_POR_LOTE_VISION));
  }
  const textos = [];
  for (let i = 0; i < lotes.length; i++) {
    const desde = i * PAGINAS_POR_LOTE_VISION + 1;
    const hasta = Math.min((i + 1) * PAGINAS_POR_LOTE_VISION, paginas.length);
    onEstado?.(paginas.length > 1
      ? `Transcribiendo con IA: página${hasta > desde ? "s" : ""} ${desde}${hasta > desde ? `-${hasta}` : ""} de ${paginas.length}...`
      : "Transcribiendo la imagen con IA...");
    const { data, error } = await invocarFuncion("extraer-texto-vision", {
      body: { paginas: lotes[i] },
    });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    textos.push(data?.texto || "");
  }
  return textos.join("\n\n");
}

// Algunos PDFs escaneados traen una capa de texto muy pobre: pdf.js logra
// extraer el membrete o la primera línea, pero no el contenido del descargo.
// No basta con comprobar si hay "algo" de texto; se evalúa si hay texto útil
// por página y si solo predominan los datos de trámite.
function textoPdfPareceIncompleto(textosPorPagina) {
  const paginas = textosPorPagina.map((texto) => String(texto || "").replace(/\s+/g, " ").trim());
  const texto = paginas.join(" ");
  const letras = (texto.match(/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g) || []).length;
  const paginasConPocoTexto = paginas.filter((pagina) => {
    const letrasPagina = (pagina.match(/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g) || []).length;
    return letrasPagina < 140;
  }).length;
  const soloCabecera = /\b(administrado|sumilla|referencia|interpone descargo|notificaci[oó]n de presunta infracci[oó]n)\b/i.test(texto)
    && !/\b(alega|sostiene|manifiesta|señala|argumenta|solicita|pide|niega|reconoce|justifica|porque|adjunta|acredita|prueba)\b/i.test(texto);

  return letras < Math.max(450, paginas.length * 180)
    || paginasConPocoTexto / Math.max(paginas.length, 1) >= 0.6
    || soloCabecera;
}

// Renderiza y transcribe por lotes para que un descargo de muchas páginas no
// acumule todas las imágenes en memoria del navegador antes de llamar a la IA.
async function transcribirPdfConVisionIA(pdf, onEstado, textosPorPagina = []) {
  const textos = [];
  for (let inicio = 1; inicio <= pdf.numPages; inicio += PAGINAS_POR_LOTE_VISION) {
    const fin = Math.min(pdf.numPages, inicio + PAGINAS_POR_LOTE_VISION - 1);
    const paginas = [];
    for (let numero = inicio; numero <= fin; numero++) {
      const page = await pdf.getPage(numero);
      const viewport = page.getViewport({ scale: 1.8 });
      const canvas = document.createElement("canvas");
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      paginas.push({ data: canvasABase64Jpeg(canvas), mediaType: "image/jpeg" });
    }
    onEstado?.(inicio === fin ? `Leyendo con IA la página ${inicio} de ${pdf.numPages}...` : `Leyendo con IA las páginas ${inicio}-${fin} de ${pdf.numPages}...`);
    try {
      textos.push(await transcribirPaginasConIA(paginas));
    } catch (error) {
      // Si la IA falla con estas páginas, se usa el texto que el propio PDF
      // trae (muchos escaneos ya vienen con OCR) en vez de abortar todo.
      const propio = textosPorPagina.slice(inicio - 1, fin).join("\n").trim();
      if (!propio) throw error;
      console.warn(`La IA no pudo leer las páginas ${inicio}-${fin}; se usa el texto del PDF:`, error);
      textos.push(propio);
    }
  }
  return textos.join("\n\n");
}

async function extractPdfText(file, onEstado) {
  const buf = await file.arrayBuffer();
  // isEvalSupported: false -- la política de seguridad (CSP) no permite eval;
  // así pdf.js usa su camino sin eval y no deja avisos de bloqueo.
  const pdf = await pdfjsLib.getDocument({ data: buf, isEvalSupported: false }).promise;
  const textosPorPagina = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    textosPorPagina.push(content.items.map((it) => it.str).join(" "));
  }
  let text = textosPorPagina.join("\n");
  // También se activa para OCR interno incompleto: así la IA con visión lee
  // el documento real, no solo el encabezado que alcanzó a extraer el PDF.
  if (textoPdfPareceIncompleto(textosPorPagina)) {
    onEstado?.("El texto interno del PDF parece incompleto. Revisando todas las páginas con IA...");
    text = await transcribirPdfConVisionIA(pdf, onEstado, textosPorPagina);
  }
  return text;
}

async function extractImagenTextoConOcr(blob, onEstado) {
  const base64 = await blobABase64(blob);
  return await transcribirPaginasConIA([{ data: base64, mediaType: blob.type || "image/jpeg" }], onEstado);
}

const state = {
  session: null,
  role: null,
  email: null,
  cip: null,
  casos: [],
  efectivos: [],
  efectivoBuscado: null, // última persona hallada con "Buscar efectivo por CIP o DNI"
  directivas: [],
  expedientesRemitidos: [],
  rolesServicio: [],
  cumplimientoDocs: [],
  cumplimientoFirmas: [],
  currentCasoId: null,
};

const $ = (id) => document.getElementById(id);

// ---------- Registro de errores ----------
// Lo que falla en el navegador de un usuario llega a errores_app (lo ve el
// administrador en Historial). Sin sesión se guarda en cola hasta que entre.
// Si registro_de_errores.sql aún no se ejecutó, el envío falla en silencio.
const pasaError = crearLimitador(20);
const erroresPendientes = [];
function reportarError(tipo, datos) {
  const fila = normalizarError(tipo, datos);
  if (!pasaError(fila)) return;
  erroresPendientes.push(fila);
  void enviarErrores();
}
async function enviarErrores() {
  if (!state.session) return;
  while (erroresPendientes.length) {
    const f = erroresPendientes.shift();
    try {
      await supabase.rpc("registrar_error_app", {
        p_tipo: f.tipo, p_mensaje: f.mensaje, p_origen: f.origen,
        p_ruta: sinParametros(location.href), p_version: "web", p_agente: navigator.userAgent,
      });
    } catch (_) { /* sin red: no se insiste, para no generar más errores */ }
  }
}
window.addEventListener("error", (e) => reportarError("error", { mensaje: e.message, archivo: e.filename, linea: e.lineno, columna: e.colno }));
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason;
  reportarError("promesa", { mensaje: r?.message || String(r ?? ""), pila: r?.stack });
});
document.addEventListener("securitypolicyviolation", (e) => reportarError("csp", {
  mensaje: `${e.effectiveDirective || e.violatedDirective} bloqueó ${sinParametros(e.blockedURI) || "código en línea"}`,
  archivo: e.sourceFile, linea: e.lineNumber,
}));

const ICONOS_UI = {
  sol: '<circle cx="12" cy="12" r="3.5"/><path d="M12 2v2.2M12 19.8V22M4.9 4.9l1.6 1.6m11 11 1.6 1.6M2 12h2.2m15.6 0H22M4.9 19.1l1.6-1.6m11-11 1.6-1.6"/>',
  luna: '<path d="M20 15.2A8.5 8.5 0 0 1 8.8 4 8.5 8.5 0 1 0 20 15.2z"/>',
  campana: '<path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  celular: '<rect x="6" y="2.5" width="12" height="19" rx="2.2"/><path d="M10 18.5h4"/>',
  nube: '<path d="M7 18.5h10a4 4 0 0 0 .5-8A5.8 5.8 0 0 0 6.6 8.2 4.4 4.4 0 0 0 7 18.5z"/>',
  documento: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/>',
  carpeta: '<path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H10l2 2h6.5A2.5 2.5 0 0 1 21 8.5v9A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5z"/>',
  reloj: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2"/>',
  descarga: '<path d="M12 3v11m0 0 4-4m-4 4-4-4M5 20h14"/>',
  revisar: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4M8.5 11l1.7 1.7 3.4-3.4"/>',
  cerebro: '<path d="M9 4a3 3 0 0 0-5 2.2A3.5 3.5 0 0 0 5 13a3.4 3.4 0 0 0 5.3 2.8M15 4a3 3 0 0 1 5 2.2A3.5 3.5 0 0 1 19 13a3.4 3.4 0 0 1-5.3 2.8M12 3v18M8 8h4m0 5h4"/>',
  ojo: '<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z"/><circle cx="12" cy="12" r="2.5"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
};
function iconoSvg(nombre, clase = "ui-icon") {
  const trazos = ICONOS_UI[nombre] || ICONOS_UI.documento;
  return `<svg class="${clase}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${trazos}</svg>`;
}

function aplicarIconoDeBoton(id, icono, texto) {
  const boton = $(id);
  if (boton) boton.innerHTML = `${iconoSvg(icono, "button-icon")}${texto}`;
}
aplicarIconoDeBoton("btnResumenEjecutivo", "cerebro", "Resumen ejecutivo IA");
aplicarIconoDeBoton("btnConectarDrive", "nube", "Conectar Drive");
aplicarIconoDeBoton("btnRedactarHechoIA", "cerebro", "Redactar con IA");
aplicarIconoDeBoton("btnSugerirCodigoIA", "cerebro", "Sugerir código con IA");
const botonAsistente = $("btnAbrirAsistente");
if (botonAsistente) botonAsistente.innerHTML = iconoSvg("cerebro", "ui-icon");
// Mantiene el mismo comportamiento visual en cada tarea que tarda: guarda
// texto y estado originales para restaurarlos incluso cuando el botón empezó
// deshabilitado por alguna regla del formulario.
function ocuparBoton(btn, ocupado, texto = "Procesando...") {
  if (!btn) return;
  if (ocupado) {
    if (btn.dataset.ocupado !== "true") {
      btn.dataset.textoOriginal = btn.textContent;
      btn.dataset.estabaDeshabilitado = String(btn.disabled);
    }
    btn.dataset.ocupado = "true";
    btn.disabled = true;
    btn.classList.add("is-busy");
    btn.textContent = texto;
    return;
  }
  btn.disabled = btn.dataset.estabaDeshabilitado === "true";
  btn.classList.remove("is-busy");
  if (btn.dataset.textoOriginal !== undefined) btn.textContent = btn.dataset.textoOriginal;
  delete btn.dataset.ocupado;
  delete btn.dataset.textoOriginal;
  delete btn.dataset.estabaDeshabilitado;
}

// ---------- Aplicación móvil y alertas privadas ----------
let avisoInstalacionDiferido = null;
let registroMovil = null;
function mostrarEstadoMovil(texto) { const el = $("estadoAlertasMovil"); if (el) el.textContent = texto; }
function actualizarPanelMovil(alertasActivas) {
  const panel = $("panelMovil");
  const botonMostrar = $("btnMostrarPanelMovil");
  if (!panel || !botonMostrar) return;
  panel.classList.toggle("is-collapsed", Boolean(alertasActivas));
  botonMostrar.classList.toggle("hidden", !alertasActivas);
}
function claveVapidComoBytes(valor) { const texto = atob(valor.replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(texto, (caracter) => caracter.charCodeAt(0)); }
async function obtenerRegistroMovil() { if (!("serviceWorker" in navigator)) throw new Error("Este navegador no admite alertas."); if (!registroMovil) registroMovil = await navigator.serviceWorker.register("./sw.js", { scope: "./" }); return registroMovil; }
async function prepararAlertasMovil() {
  const boton = $("btnActivarAlertas");
  if (!state.session || !boton) return;
  if (!state.cip) { boton.disabled = true; actualizarPanelMovil(false); mostrarEstadoMovil("Ingrese con su CIP para recibir solamente sus alertas personales."); return; }
  try {
    const registro = await obtenerRegistroMovil();
    if (!("PushManager" in window) || !("Notification" in window)) { boton.disabled = true; actualizarPanelMovil(false); mostrarEstadoMovil("Este navegador no permite alertas. Use Chrome en Android."); return; }
    if (Notification.permission === "denied") { boton.disabled = true; actualizarPanelMovil(false); mostrarEstadoMovil("Las alertas están bloqueadas en este celular. Habilítelas desde los ajustes del navegador."); return; }
    const suscripcion = await registro.pushManager.getSubscription();
    if (suscripcion && Notification.permission === "granted") {
      boton.disabled = true;
      actualizarPanelMovil(true);
      mostrarEstadoMovil("Alertas activas para su CIP en este celular.");
    } else {
      boton.disabled = false;
      actualizarPanelMovil(false);
      mostrarEstadoMovil("Instale la aplicación y active alertas para recibir avisos internos de sanciones pendientes.");
    }
  } catch (error) { console.error(error); actualizarPanelMovil(false); mostrarEstadoMovil("No se pudo preparar las alertas en este dispositivo."); }
}
async function activarAlertasMovil() {
  const boton = $("btnActivarAlertas");
  if (!state.cip || !state.session) { mostrarEstadoMovil("Ingrese con su CIP para activar alertas personales."); return; }
  ocuparBoton(boton, true, "Activando...");
  try {
    const permiso = await Notification.requestPermission();
    if (permiso !== "granted") { mostrarEstadoMovil("No se activaron alertas. Debe permitirlas en el navegador."); return; }
    const registro = await obtenerRegistroMovil();
    const suscripcion = await registro.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: claveVapidComoBytes(VAPID_PUBLIC_KEY) });
    const datos = suscripcion.toJSON();
    const { error } = await supabase.from("suscripciones_movil").upsert({ user_id: state.session.user.id, cip: state.cip, endpoint: datos.endpoint, p256dh: datos.keys?.p256dh, auth: datos.keys?.auth, updated_at: new Date().toISOString() }, { onConflict: "endpoint" });
    if (error) throw error;
    actualizarPanelMovil(true);
    mostrarEstadoMovil("Alertas activas para su CIP en este celular.");
  } catch (error) { console.error(error); actualizarPanelMovil(false); mostrarEstadoMovil("No se pudieron activar las alertas. Intente nuevamente en unos minutos."); }
  finally { ocuparBoton(boton, false); }
}

window.addEventListener("beforeinstallprompt", (event) => { event.preventDefault(); avisoInstalacionDiferido = event; $("btnInstalarApp")?.classList.remove("hidden"); });
$("btnInstalarApp")?.addEventListener("click", async () => { if (!avisoInstalacionDiferido) return; avisoInstalacionDiferido.prompt(); await avisoInstalacionDiferido.userChoice; avisoInstalacionDiferido = null; $("btnInstalarApp")?.classList.add("hidden"); });
$("btnActivarAlertas")?.addEventListener("click", activarAlertasMovil);
$("btnMostrarPanelMovil")?.addEventListener("click", () => actualizarPanelMovil(false));
async function enviarAlertaSancionPendiente(casoId) { try { const { error } = await invocarFuncion("rapid-action", { body: { casoId } }); if (error) throw error; } catch (error) { console.error("No se pudo enviar la alerta móvil:", error); } }
// ---------- Tema claro/oscuro ----------
function actualizarIconoTema() {
  const claro = document.documentElement.getAttribute("data-theme") === "light";
  $("btnTemaToggle").innerHTML = iconoSvg(claro ? "luna" : "sol", "theme-icon");
  $("btnTemaToggle").title = claro ? "Cambiar a tema oscuro" : "Cambiar a tema claro";
}
actualizarIconoTema();
$("btnTemaToggle").addEventListener("click", () => {
  const claroAhora = document.documentElement.getAttribute("data-theme") === "light";
  if (claroAhora) {
    document.documentElement.removeAttribute("data-theme");
    localStorage.setItem("tema", "dark");
  } else {
    document.documentElement.setAttribute("data-theme", "light");
    localStorage.setItem("tema", "light");
  }
  actualizarIconoTema();
});

function escapeHtml(s) {
  return (s ?? "").toString()
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Acepta una fecha ("2026-09-10") o un instante de la base de datos: el
// instante se lleva a hora de Lima antes de cortar la fecha (en UTC, lo
// registrado después de las 19:00 aparecía con la fecha del día siguiente).
function formatDate(fechaISO) {
  if (!fechaISO) return "-";
  const fecha = fechaLima(String(fechaISO));
  if (!fecha) return "-";
  const [y, m, d] = fecha.split("-");
  return `${d}/${m}/${y}`;
}

// Fecha y hora de Lima para un instante (created_at, generado_at, etc.).
function formatInstante(instante) {
  if (!instante) return "-";
  const fecha = fechaLima(String(instante));
  return fecha ? `${formatDate(fecha)} ${horaLima(String(instante))}` : "-";
}

// Archiva en Storage y registra en documentos_generados cada versión de un
// documento generado -- "mejor esfuerzo": si falla (red, permisos), se deja
// constancia en consola pero NUNCA bloquea la descarga real del oficial,
// que ya ocurrió antes de llamar a esta función.
async function registrarVersionDocumento(casoId, tipo, blob, nombreArchivo) {
  try {
    const path = `${casoId}/generados/${tipo}_${Date.now()}_${nombreArchivo}`;
    const { error: upErr } = await supabase.storage.from("casos-imputacion-pnp").upload(path, blob);
    if (upErr) { console.error("No se pudo archivar la versión del documento:", upErr); return; }
    const { error } = await supabase.from("documentos_generados").insert({
      caso_id: casoId,
      tipo,
      archivo_path: path,
      archivo_nombre: nombreArchivo,
      generado_por: state.session.user.id,
      generado_por_email: state.email,
    });
    if (error) console.error("No se pudo registrar la versión del documento:", error);
  } catch (err) {
    console.error("No se pudo archivar la versión del documento:", err);
  }
}

function nombreArchivoDocumento(prefijo, caso) {
  return `${prefijo} - ${nombreInvestigadoVisible(caso, true)}.docx`.replace(/\s+/g, " ").trim();
}

function nombreInvestigadoVisible(caso, incluirGrado = false) {
  const nombre = nombreCompletoVisible(caso?.apellidos, caso?.nombres);
  return `${incluirGrado ? (caso?.grado || "").trim() : ""} ${nombre}`.replace(/\s+/g, " ").trim();
}

function segmentoRuta(texto, fallback = "sin-dato") {
  const limpio = String(texto || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[\\/:*?\"<>|]+/g, "-").replace(/\s+/g, " ").trim();
  return (limpio || fallback).slice(0, 90);
}

function datosRutaExpedienteCerrado(caso, archivoNombre) {
  const [anio, mes] = hoyLima().split("-");
  // Antes se llamaba buscarInvestigado(caso, efectivos) con los argumentos
  // cambiados: nunca encontraba a nadie y todo expediente se archivaba como
  // "CIP SIN-CIP". El CIP guardado en el caso es el dato confiable.
  const investigado = caso.investigado_cip ? null : buscarInvestigado(caso.apellidos, caso.nombres, state.efectivos);
  const cipInvestigado = caso.investigado_cip || investigado?.cip || "SIN-CIP";
  const carpeta = [
    caso.fecha_hecho || "sin-fecha", nombreInvestigadoVisible(caso),
    `CIP ${cipInvestigado}`, caso.codigo_infraccion || "SIN-CODIGO",
  ].map((valor) => segmentoRuta(valor)).join(" - ");
  const nombreSeguro = segmentoRuta(archivoNombre || "expediente_firmado.pdf", "expediente_firmado.pdf");
  return {
    carpeta,
    cipInvestigado,
    ruta: `expedientes_cerrados/${anio}/${mes}/${carpeta}/${Date.now()}_${nombreSeguro}`,
  };
}

function etiquetaEstadoRecepcion(estado) {
  return ({ remitido: "Por revisar", recibido: "Recibido", observado: "Observado", archivado: "Archivado" })[estado] || "Por revisar";
}

function esResumenDescargoInsuficiente(texto) {
  const resumen = String(texto || "").replace(/\s+/g, " ").trim();
  if (!resumen || /^El descargo presentado debe ser valorado junto con el archivo original\.?$/i.test(resumen)) return true;
  // Un encabezado OCR (Administrado, Sumilla, Referencia, destinatario) no es
  // una síntesis de defensa. La frase inicial automática se elimina antes de
  // buscar argumentos para no confundir "expone" con un argumento real.
  const contenido = resumen.replace(/^En su descargo, el investigado expone,? en síntesis,? los siguientes puntos relevantes:?\s*/i, "");
  const pareceEncabezado = /\b(administrado|sumilla|referencia|interpone descargo|notificaci[oó]n de presunta infracci[oó]n|señor(?:a)?\s+(?:comandante|coronel|mayor|capit[aá]n|teniente))\b/i.test(contenido);
  const tieneArgumento = /\b(alega|sostiene|manifiesta|señala|argumenta|solicita|pide|niega|reconoce|justifica|debido a|por cuanto|porque|adjunta|acredita|prueba|versi[oó]n de los hechos)\b/i.test(contenido);
  return contenido.length < 90 || (pareceEncabezado && !tieneArgumento);
}

// ---------- Borrador local de la Orden de Sanción ----------
// El expediente se guarda en Supabase al generar la orden. Mientras se
// redacta, el borrador se conserva solo en este navegador y para este usuario,
// evitando que un texto legal extenso se pierda al actualizar o navegar.
const PREFIJO_BORRADOR_SANCION = "pnp-ventanilla:borrador-orden:v1";
let temporizadorAutoguardadoSancion = null;

function claveBorradorSancion(casoId) {
  const usuario = state.session?.user?.id || state.email || state.cip || "usuario";
  return `${PREFIJO_BORRADOR_SANCION}:${usuario}:${casoId}`;
}

function leerBorradorSancion(casoId) {
  try {
    const borrador = JSON.parse(localStorage.getItem(claveBorradorSancion(casoId)) || "null");
    return borrador && typeof borrador === "object" ? borrador : null;
  } catch (_) {
    return null;
  }
}

function actualizarEstadoAutoguardado(fechaISO, recuperado = false) {
  const estado = $("sancionAutoguardado");
  if (!estado) return;
  const hora = fechaISO ? new Intl.DateTimeFormat("es-PE", { hour: "2-digit", minute: "2-digit", timeZone: "America/Lima" }).format(new Date(fechaISO)) : "";
  estado.textContent = recuperado ? `Se recuperó el borrador local (${hora}).` : `Borrador guardado a las ${hora}.`;
}

function guardarBorradorSancion(casoId) {
  const seleccion = datosSeleccionOrdenDesdePantalla();
  const actualizadoAt = new Date().toISOString();
  try {
    localStorage.setItem(claveBorradorSancion(casoId), JSON.stringify({ ...seleccion, actualizadoAt }));
    actualizarEstadoAutoguardado(actualizadoAt);
  } catch (err) {
    console.warn("No se pudo guardar el borrador local de la orden:", err);
  }
}

function programarAutoguardadoSancion(casoId) {
  clearTimeout(temporizadorAutoguardadoSancion);
  temporizadorAutoguardadoSancion = setTimeout(() => guardarBorradorSancion(casoId), 900);
}

function eliminarBorradorSancion(casoId) {
  clearTimeout(temporizadorAutoguardadoSancion);
  try { localStorage.removeItem(claveBorradorSancion(casoId)); } catch (_) { /* El documento ya se generó aunque el navegador bloquee Storage. */ }
}

// ---------- Control de calidad y vista previa de documentos ----------
// Estas comprobaciones usan los mismos criterios que los generadores. Así el
// oficial puede corregir todos los datos pendientes antes de descargar un
// documento, en vez de descubrirlos uno por uno al final.
function datosSeleccionOrdenDesdePantalla() {
  return {
    tercioValue: document.querySelector('input[name="sancionTercio"]:checked')?.value || "",
    analisisTexto: $("sSancionAnalisis")?.value.trim() || "",
    descargoTexto: $("sSancionDescargo")?.value.trim() || "",
  };
}

function bloqueosBaseExpediente(caso) {
  const bloqueos = [];
  if (!caso.fecha_hecho) bloqueos.push("Falta registrar la fecha del hecho.");
  if (!String(caso.apellidos || "").trim() || !String(caso.nombres || "").trim()) {
    bloqueos.push("Faltan los nombres o apellidos del investigado.");
  }
  if (!normalizarCodigoInfraccion(caso.codigo_infraccion) || !getInfraccion(caso.codigo_infraccion)) {
    bloqueos.push("El código de infracción no es un código Leve válido del Anexo I.");
  }
  if (!String(caso.descripcion_hecho || "").trim()) {
    bloqueos.push("Falta la descripción del hecho concreto.");
  }
  if (!buscarOficialConstato(caso.oficial_constato, state.efectivos)) {
    bloqueos.push(`No se ubica en Efectivos al oficial que constató: ${caso.oficial_constato || "sin registrar"}.`);
  }
  return bloqueos;
}

function revisionImputacion(caso) {
  return {
    titulo: "Inicio de Imputación",
    estado: puedeGenerarImputacion(caso, state.efectivos) ? "ok" : "bloqueado",
    mensajes: bloqueosBaseExpediente(caso),
  };
}

function revisionActaNoDescargo(caso) {
  if (!caso.imputacion_generada_at) {
    return { titulo: "Acta de No Descargo", estado: "info", mensajes: ["Se habilita después de registrar la notificación de la imputación."] };
  }
  if (caso.fecha_descargo) {
    return { titulo: "Acta de No Descargo", estado: "info", mensajes: ["No corresponde: el investigado presentó descargo."] };
  }
  if (!plazoDescargoVencido(caso)) {
    return { titulo: "Acta de No Descargo", estado: "info", mensajes: [`El plazo de descargo sigue vigente hasta el ${formatDate(fechaLimiteDescargo(caso))}.`] };
  }
  const mensajes = bloqueosBaseExpediente(caso);
  if (!buscarInvestigado(caso.apellidos, caso.nombres, state.efectivos)) {
    mensajes.push("No se ubica al investigado en Efectivos para completar su CIP y DNI en el acta.");
  }
  return { titulo: "Acta de No Descargo", estado: mensajes.length ? "bloqueado" : "ok", mensajes };
}

function revisionOrdenSancion(caso, seleccion = datosSeleccionOrdenDesdePantalla()) {
  if (!caso.imputacion_generada_at) {
    return { titulo: "Orden de Sanción", estado: "info", mensajes: ["Se habilita después de notificar la imputación."] };
  }
  if (!caso.fecha_descargo && !plazoDescargoVencido(caso)) {
    return { titulo: "Orden de Sanción", estado: "info", mensajes: [`Aún está vigente el plazo de descargo hasta el ${formatDate(fechaLimiteDescargo(caso))}.`] };
  }
  const mensajes = bloqueosBaseExpediente(caso);
  if (!buscarInvestigado(caso.apellidos, caso.nombres, state.efectivos)) {
    mensajes.push("No se ubica al investigado en Efectivos para completar su CIP en la orden.");
  }
  if (!seleccion.tercioValue) mensajes.push("Falta elegir el tercio de la sanción.");
  if (!seleccion.analisisTexto) mensajes.push("Falta redactar el Análisis y Evaluación.");
  if (caso.fecha_descargo && esResumenDescargoInsuficiente(seleccion.descargoTexto)) {
    mensajes.push("Falta un resumen del descargo con sus puntos relevantes y argumentos de defensa.");
  }
  return { titulo: "Orden de Sanción", estado: mensajes.length ? "bloqueado" : "ok", mensajes };
}

function renderRevisionExpediente(caso) {
  const contenedor = $("revisionExpedienteResultado");
  if (!contenedor) return;
  const revisiones = [revisionImputacion(caso), revisionActaNoDescargo(caso), revisionOrdenSancion(caso)];
  const icono = { ok: "✓", bloqueado: "!", info: "i" };
  const etiqueta = { ok: "Listo", bloqueado: "Requiere atención", info: "Aún no corresponde" };
  contenedor.innerHTML = `
    <div class="quality-header"><div><strong>Control de calidad del expediente</strong><span>Revise estos datos antes de generar o firmar un documento.</span></div></div>
    <div class="quality-checks">${revisiones.map((revision) => `
      <section class="quality-check quality-${revision.estado}">
        <div class="quality-check-title"><span class="quality-icon">${icono[revision.estado]}</span><strong>${escapeHtml(revision.titulo)}</strong><span class="quality-status">${etiqueta[revision.estado]}</span></div>
        ${revision.estado === "ok"
          ? '<p>Todos los datos requeridos están completos.</p>'
          : `<ul>${revision.mensajes.map((mensaje) => `<li>${escapeHtml(mensaje)}</li>`).join("")}</ul>`}
      </section>
    `).join("")}</div>`;
  contenedor.classList.remove("hidden");
  contenedor.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function renderVistaPreviaDocumento(titulo, campos) {
  const contenedor = $("vistaPreviaDocumento");
  if (!contenedor) return;
  $("vistaPreviaTitulo").textContent = `Datos que se insertarán · ${titulo}`;
  $("vistaPreviaContenido").innerHTML = `<p class="muted small">Revise estos datos antes de descargar el documento.</p><dl class="preview-grid">${campos.map(([etiqueta, valor]) => `
    <div><dt>${escapeHtml(etiqueta)}</dt><dd>${escapeHtml(valor || "—")}</dd></div>
  `).join("")}</dl>`;
  contenedor.classList.remove("hidden");
  contenedor.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function renderErrorVistaPrevia(titulo, error) {
  renderVistaPreviaDocumento(titulo, [["No se puede armar la vista previa todavía", error?.message || String(error)]]);
}

function renderVistaPreviaBloqueos(titulo, mensajes) {
  renderVistaPreviaDocumento(titulo, [["Complete antes de descargar", (mensajes || []).join("\n")]]);
}

function vistaPreviaImputacion(caso) {
  const revision = revisionImputacion(caso);
  if (revision.estado !== "ok") {
    renderVistaPreviaBloqueos("Inicio de Imputación", revision.mensajes);
    return;
  }
  try {
    const datos = construirDatosImputacion(caso, state.efectivos);
    renderVistaPreviaDocumento("Inicio de Imputación", [
      ["Investigado", datos.investigado_completo], ["Infracción", datos.codigo_infraccion_texto],
      ["Hecho concreto", datos.descripcion_hecho], ["Bien jurídico", datos.bien_juridico],
      ["Sanción prevista", datos.sancion_texto], ["Firma", datos.superior_completo],
      ["Cargo en sello", datos.oficial_cargo], ["Fecha", datos.fecha_larga],
    ]);
  } catch (error) { renderErrorVistaPrevia("Inicio de Imputación", error); }
}

function vistaPreviaActa(caso) {
  try {
    const datos = construirDatosActaNoDescargo(caso, state.efectivos);
    renderVistaPreviaDocumento("Acta de No Descargo", [
      ["Investigado", `${datos.investigado_grado} ${datos.investigado_nombres} ${datos.investigado_apellidos}`],
      ["CIP del investigado", datos.investigado_cip], ["Oficial que constata", `${datos.superior_grado} ${datos.superior_nombres} ${datos.superior_apellidos}`],
      ["CIP del oficial", datos.superior_cip], ["Fecha", datos.fecha_larga], ["Horario del acta", `${datos.hora_apertura} a ${datos.hora_cierre}`],
    ]);
  } catch (error) { renderErrorVistaPrevia("Acta de No Descargo", error); }
}

function vistaPreviaOrden(caso) {
  const revision = revisionOrdenSancion(caso);
  if (revision.estado !== "ok") {
    renderVistaPreviaBloqueos("Orden de Sanción", revision.mensajes);
    return;
  }
  try {
    const datos = construirDatosOrdenSancion(caso, state.efectivos, datosSeleccionOrdenDesdePantalla());
    renderVistaPreviaDocumento("Orden de Sanción", [
      ["Investigado", datos.investigado_completo], ["Infracción", datos.codigo_texto],
      ["Hecho concreto", datos.hecho_completo], ["Resumen del descargo", datos.descargo_texto],
      ["Sanción seleccionada", datos.sancion_rango], ["Análisis y evaluación", datos.analisis_texto],
      ["Decisión", datos.decision_texto], ["Firma", `${datos.signer_grado} ${datos.signer_nombre}`], ["Fecha", datos.fecha_larga_punto],
    ]);
  } catch (error) { renderErrorVistaPrevia("Orden de Sanción", error); }
}

// ---------- View switching ----------
const VISTAS_SOLO_ADMIN = new Set([
  "view-efectivos",
  "view-roles",
  "view-directivas",
  "view-agenda",
  "view-documentos",
  "view-recepcion",
  "view-panel",
  "view-historial",
]);

function showView(id) {
  // Aunque se oculte la pestaña, esta protección evita que una vista de
  // administración se abra por accidente para un usuario normal.
  if (VISTAS_SOLO_ADMIN.has(id) && state.role !== "admin") id = "view-dashboard";
  document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
  $(id).classList.remove("hidden");
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
  const map = { "view-dashboard": "casos", "view-seguimiento": "seguimiento", "view-cumplimiento": "cumplimiento", "view-roles": "roles", "view-efectivos": "efectivos", "view-directivas": "directivas", "view-agenda": "agenda", "view-documentos": "documentos", "view-recepcion": "recepcion", "view-panel": "panel", "view-historial": "historial" };
  if (map[id]) {
    document.querySelector(`.tab-btn[data-view="${map[id]}"]`)?.classList.add("active");
  }
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.view;
    if (target === "casos") { showView("view-dashboard"); loadCasos(); }
    if (target === "seguimiento") { showView("view-seguimiento"); loadCasos(); }
    if (target === "cumplimiento") { showView("view-cumplimiento"); loadCumplimientoView(); }
    if (target === "roles") { showView("view-roles"); loadRolesServicio(); }
    if (target === "efectivos") { showView("view-efectivos"); loadEfectivos(); }
    if (target === "directivas") { showView("view-directivas"); loadDirectivasView(); }
    if (target === "agenda") { showView("view-agenda"); renderAgenda(); }
    if (target === "documentos") { showView("view-documentos"); loadDocumentosGenerados(); }
    if (target === "recepcion") { showView("view-recepcion"); loadCasos().then(loadExpedientesRemitidos); }
    if (target === "panel") { showView("view-panel"); renderPanel(); }
    if (target === "historial") { showView("view-historial"); loadHistorial(); void loadErroresApp(); }
  });
});

$("btnVolverDashboard").addEventListener("click", () => { showView("view-dashboard"); loadCasos(); });

// ---------- Búsqueda global (Ctrl + K) ----------
// Reúne los expedientes y los efectivos en una sola búsqueda. Así el oficial
// no necesita abrir una pestaña adicional solo para encontrar a una persona.
function normalizarBusqueda(texto) {
  return String(texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function coincideBusqueda(consulta, valores) {
  const palabras = normalizarBusqueda(consulta).split(/\s+/).filter(Boolean);
  const contenido = normalizarBusqueda(valores.filter(Boolean).join(" "));
  return palabras.every((palabra) => contenido.includes(palabra));
}

function cerrarBusquedaGlobal() {
  $("modalBusquedaGlobal").classList.add("hidden");
}

function renderBusquedaGlobal() {
  const consulta = $("busquedaGlobalInput").value.trim();
  const ayuda = $("busquedaGlobalAyuda");
  const resultados = $("busquedaGlobalResultados");
  resultados.innerHTML = "";

  if (normalizarBusqueda(consulta).length < 2) {
    ayuda.textContent = "Escriba al menos dos letras para buscar en expedientes. El padrón completo es solo para administración.";
    return;
  }

  const casos = state.casos.filter((caso) => coincideBusqueda(consulta, [
    caso.nombres, caso.apellidos, caso.grado, caso.codigo_infraccion,
  ]));
  const efectivos = state.role === "admin" ? state.efectivos.filter((efectivo) => coincideBusqueda(consulta, [
    efectivo.apellidos_nombres, efectivo.grado, efectivo.cip,
  ])) : [];
  const total = casos.length + efectivos.length;
  ayuda.textContent = total
    ? `${total} coincidencia${total === 1 ? "" : "s"}. Puede abrir un expediente o consultar los datos permitidos.`
    : "No se encontraron personas ni expedientes con ese nombre o apellido.";

  const filasCasos = casos.map((caso) => `
    <button type="button" class="command-result btn-abrir-busqueda-caso" data-id="${escapeHtml(caso.id)}">
      <span class="command-result-copy">
        <strong>${escapeHtml(nombreInvestigadoVisible(caso, true))}</strong>
        <span>Expediente · ${escapeHtml(caso.codigo_infraccion || "Sin código")} · ${escapeHtml(estadoDeCaso(caso))}</span>
      </span>
      <span class="command-result-type">Abrir caso</span>
    </button>`).join("");
  const filasEfectivos = efectivos.map((efectivo) => `
    <article class="command-result">
      <span class="command-result-copy">
        <strong>${escapeHtml(efectivo.apellidos_nombres || "Sin nombre")}</strong>
        <span>${escapeHtml(efectivo.grado || "Sin grado")} · CIP ${escapeHtml(efectivo.cip || "No registrado")}</span>
      </span>
      <span class="command-result-type">Efectivo</span>
    </article>`).join("");

  resultados.innerHTML = filasCasos + filasEfectivos || '<div class="command-empty">No hay coincidencias para esta búsqueda.</div>';
  resultados.querySelectorAll(".btn-abrir-busqueda-caso").forEach((boton) => {
    boton.addEventListener("click", () => {
      cerrarBusquedaGlobal();
      openCasoDetail(boton.dataset.id);
    });
  });
}

function abrirBusquedaGlobal() {
  if (!state.session) return;
  $("modalBusquedaGlobal").classList.remove("hidden");
  $("busquedaGlobalInput").value = "";
  renderBusquedaGlobal();
  requestAnimationFrame(() => $("busquedaGlobalInput").focus());
}

$("btnBusquedaGlobal").addEventListener("click", abrirBusquedaGlobal);
$("btnCerrarBusquedaGlobal").addEventListener("click", cerrarBusquedaGlobal);
$("busquedaGlobalInput").addEventListener("input", renderBusquedaGlobal);
$("modalBusquedaGlobal").addEventListener("click", (event) => {
  if (event.target === $("modalBusquedaGlobal")) cerrarBusquedaGlobal();
});
document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    abrirBusquedaGlobal();
  }
  if (event.key === "Escape" && !$("modalBusquedaGlobal").classList.contains("hidden")) {
    cerrarBusquedaGlobal();
  }
});

// ---------- Anexo I datalist ----------
const anexoOptions = Object.entries(ANEXO_I)
  .map(([codigo, inf]) => `<option value="${codigo}">${escapeHtml(inf.infraccion.slice(0, 90))}</option>`)
  .join("");
$("listaAnexoI").innerHTML = anexoOptions;

function actualizarPreviewInfraccion() {
  const el = $("infraccionPreview");
  const codigo = $("fCodigoInfraccion").value.trim();
  const inf = getInfraccion(codigo);
  if (!inf) { el.classList.add("hidden"); return; }
  el.textContent = `${normalizarCodigoInfraccion(codigo)} — ${inf.bienJuridico}: ${inf.infraccion} (${inf.sancion})`;
  el.classList.remove("hidden");
}
$("fCodigoInfraccion").addEventListener("input", actualizarPreviewInfraccion);

// ---------- IA en el formulario de nuevo caso ----------
// El botón sirve para dos cosas distintas según lo que haya: si hay un
// archivo de sustento, la IA redacta la descripción desde ese documento
// (como antes); si no hay archivo pero el oficial ya escribió algo, la IA
// en cambio pule esa redacción propia (coherencia, formalidad, ortografía)
// sin inventar un documento que no existe -- antes esto solo estaba
// disponible con archivo, aunque la función ya recibía el texto propio.
function actualizarBotonRedactarIA() {
  const btn = $("btnRedactarHechoIA");
  const hayArchivo = !!$("fArchivoSustento").files[0];
  const hayTexto = !!$("fDescripcionHecho").value.trim();
  btn.disabled = !hayArchivo && !hayTexto;
  if (hayArchivo) {
    btn.innerHTML = `${iconoSvg("cerebro", "button-icon")}Redactar con IA`;
    btn.title = "";
  } else if (hayTexto) {
    btn.innerHTML = `${iconoSvg("cerebro", "button-icon")}Mejorar redacción con IA`;
    btn.title = "";
  } else {
    btn.innerHTML = `${iconoSvg("cerebro", "button-icon")}Redactar con IA`;
    btn.title = "Suba un archivo de sustento o escriba una descripción primero";
  }
}
$("fArchivoSustento").addEventListener("change", actualizarBotonRedactarIA);
$("fDescripcionHecho").addEventListener("input", actualizarBotonRedactarIA);

$("btnRedactarHechoIA").addEventListener("click", async () => {
  const file = $("fArchivoSustento").files[0];
  const statusEl = $("hechoIAStatus");
  const notasPrevias = $("fDescripcionHecho").value.trim();
  if (!file && !notasPrevias) return;
  const btn = $("btnRedactarHechoIA");
  ocuparBoton(btn, true, "Redactando...");
  statusEl.classList.remove("hidden");
  try {
    let texto = "";
    if (file) {
      statusEl.textContent = "Leyendo el archivo de sustento...";
      const esPdf = file.type === "application/pdf";
      const esImagen = file.type.startsWith("image/");
      texto = esPdf
        ? await extractPdfText(file, (msg) => { statusEl.textContent = msg; })
        : esImagen
        ? await extractImagenTextoConOcr(file, (msg) => { statusEl.textContent = msg; })
        : "";
    }

    statusEl.textContent = texto
      ? "Redactando la descripción del hecho con IA..."
      : "Mejorando la redacción con IA...";
    const codigo = normalizarCodigoInfraccion($("fCodigoInfraccion").value.trim());
    const infraccion = getInfraccion(codigo);
    // El puesto del rol entra en la redacción. Si aún no se buscó, se busca ahora.
    let puestoRol = $("fPuestoRol").value.trim();
    if (!puestoRol && $("fFechaHecho").value && personaDelFormulario()) {
      statusEl.textContent = "Buscando el puesto en el rol de servicio...";
      puestoRol = (await buscarPuestoEnRol()) || "";
      statusEl.textContent = texto ? "Redactando la descripción del hecho con IA..." : "Mejorando la redacción con IA...";
    }
    const { data, error } = await invocarFuncion("redactar-hecho-imputacion", {
      body: {
        investigadoCompleto: `${$("fGrado").value.trim()} ${$("fNombres").value.trim()} ${$("fApellidos").value.trim()}`.trim(),
        fechaHecho: $("fFechaHecho").value,
        codigoInfraccion: codigo || $("fCodigoInfraccion").value.trim(),
        infraccionTexto: infraccion?.infraccion || "",
        textoDocumento: texto,
        notasOficial: $("fDescripcionHecho").value.trim(),
        puestoRol,
        fechaRol: fechaCompacta($("fFechaHecho").value),
      },
    });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    if (data?.descripcion_hecho) {
      // Si la IA no integró el rol (p. ej. la función del servidor aún no se
      // actualizó), se intercala aquí, dentro de la misma oración.
      $("fDescripcionHecho").value = hechoConRolDeServicio(data.descripcion_hecho, {
        apellidos: $("fApellidos").value.trim(), nombres: $("fNombres").value.trim(),
        fecha_hecho: $("fFechaHecho").value, puesto_rol: puestoRol,
      });
      statusEl.textContent = "Listo — revise el texto redactado antes de guardar.";
    } else {
      statusEl.textContent = "La IA no devolvió una descripción. Escríbala usted mismo.";
    }
  } catch (err) {
    console.error(err);
    statusEl.textContent = "No se pudo redactar con IA: " + (err.message || err);
  } finally {
    ocuparBoton(btn, false);
    actualizarBotonRedactarIA();
  }
});

$("btnSugerirCodigoIA").addEventListener("click", async () => {
  const hecho = $("fDescripcionHecho").value.trim();
  const sugEl = $("codigoIASugerencia");
  if (!hecho) {
    sugEl.textContent = "Escriba primero la descripción del hecho.";
    sugEl.classList.remove("hidden");
    return;
  }
  const btn = $("btnSugerirCodigoIA");
  ocuparBoton(btn, true, "Consultando...");
  sugEl.classList.remove("hidden");
  sugEl.textContent = "Consultando el Anexo I con IA...";
  try {
    const catalogo = Object.entries(ANEXO_I).map(([codigo, inf]) => ({ codigo, ...inf }));
    const { data, error } = await invocarFuncion("sugerir-codigo-infraccion", {
      body: { descripcionHecho: hecho, catalogo },
    });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    if (data?.codigo_sugerido) {
      $("fCodigoInfraccion").value = data.codigo_sugerido;
      actualizarPreviewInfraccion();
      const alternativas = (data.alternativas || []).length ? ` (alternativas: ${data.alternativas.join(", ")})` : "";
      sugEl.textContent = `IA sugiere ${data.codigo_sugerido}${alternativas}: ${data.justificacion || ""}`;
    } else {
      sugEl.textContent = data?.justificacion || "La IA no pudo determinar un código con certeza. Elíjalo usted mismo.";
    }
  } catch (err) {
    console.error(err);
    sugEl.textContent = "No se pudo consultar la IA: " + (err.message || err);
  } finally {
    ocuparBoton(btn, false);
  }
});

// ---------- Auth ----------
async function loadProfile(userId, email) {
  let { data, error } = await supabase
    .from("perfiles")
    .select("email, role")
    .eq("id", userId)
    .single();
  if (error || !data) {
    // El trigger de la base de datos debería crear el perfil automáticamente
    // al registrarse; si por algo no existe todavía, se crea aquí como
    // respaldo (rol viewer por defecto).
    const ins = await supabase.from("perfiles").insert({ id: userId, email }).select("email, role").single();
    data = ins.data;
  }
  state.role = data?.role || "viewer";
  state.email = data?.email || email;
  // Los oficiales inician sesión con "{cip}@imputacionpnp.local" -- de ahí se
  // saca el CIP para poder autocompletar "Oficial que constató" con sus
  // propios datos. Si entró con un correo real (autoregistro), no hay CIP.
  const cipMatch = /^(\d+)@imputacionpnp\.local$/.exec(state.email || "");
  state.cip = cipMatch ? cipMatch[1] : null;
  // Para los oficiales creados por CIP se muestra ese identificador, no el
  // correo técnico interno que usa Supabase para iniciar sesión.
  $("userEmail").textContent = state.cip ? `CIP ${state.cip}` : state.email;
  $("userRole").textContent = state.role;
  document.querySelectorAll(".admin-only").forEach((el) => {
    el.classList.toggle("hidden", state.role !== "admin");
  });
}

// true si la base exige cambiar la clave antes de operar. Si la consulta falla
// (red, o seguridad_claves.sql aún no ejecutado) NO se bloquea el ingreso: el
// servidor ya no entrega datos a una cuenta pendiente, con o sin esta ventana.
async function necesitaCambiarClave() {
  try {
    const { data, error } = await supabase.rpc("necesita_cambiar_clave");
    if (error) { console.warn("necesita_cambiar_clave:", error.message); return false; }
    return data === true;
  } catch (err) {
    console.warn("necesita_cambiar_clave:", err);
    return false;
  }
}

async function onAuthed(session) {
  state.session = session;
  void enviarErrores();
  // El cambio de clave se exige en el SERVIDOR: si la clave es la inicial (= CIP),
  // la base marca la cuenta y no le da acceso a nada hasta que la cambie.
  // Aquí solo se muestra la ventana para hacerlo.
  try { await supabase.rpc("exigir_cambio_si_clave_inicial"); } catch (err) { console.warn(err); }
  if (await necesitaCambiarClave()) {
    $("topbar").classList.add("hidden");
    showView("view-login");
    abrirCambioClave({ obligatorio: true });
    return;
  }
  $("topbar").classList.remove("hidden");
  $("btnAbrirAsistente").classList.remove("hidden");
  await loadProfile(session.user.id, session.user.email);
  void prepararAlertasMovil();
  showView("view-dashboard");
  await loadEfectivos();
  loadCasos();
  // Se precarga en segundo plano (no se espera) para que estén listas en
  // cuanto se abra el formulario de Orden de Sanción, sin retrasar el login.
  loadDirectivasView();
  void loadCumplimientoView();
  void loadRolesServicio();
}

function onSignedOut() {
  state.session = null;
  state.role = null;
  $("topbar").classList.add("hidden");
  // El asistente usa IA del servidor: sin sesión no responde, así que no se ofrece.
  $("btnAbrirAsistente").classList.add("hidden");
  $("asistenteWidget").classList.add("hidden");
  showView("view-login");
}

supabase.auth.onAuthStateChange((event, session) => {
  // La renovación periódica del token y el cambio de clave no son un ingreso
  // nuevo: solo se actualiza la sesión, sin recargar toda la aplicación (antes
  // se recargaba todo cada hora y, al cambiar la clave, se cruzaba con el cierre
  // de la ventana de cambio).
  if (session && (event === "TOKEN_REFRESHED" || event === "USER_UPDATED")) { state.session = session; return; }
  if (session) onAuthed(session); else onSignedOut();
});

supabase.auth.getSession().then(({ data }) => {
  if (data.session) onAuthed(data.session); else onSignedOut();
});

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginError").classList.add("hidden");
  let email = $("loginEmail").value.trim();
  if (/^\d+$/.test(email)) email = `${email}@imputacionpnp.local`;
  const password = $("loginPassword").value;
  const submitBtn = e.target.querySelector("button[type=submit]");
  ocuparBoton(submitBtn, true, "Ingresando...");
  try {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) {
      $("loginError").textContent = "Correo o clave incorrectos.";
      $("loginError").classList.remove("hidden");
    } else {
      // Respaldo por si el servidor aún no tiene seguridad_claves.sql: si la
      // clave es el mismo CIP, se pide cambiarla igual. Nunca impide el ingreso.
      try {
        if (esClaveInicial($("loginEmail").value, password)) abrirCambioClave({ obligatorio: true, claveActual: password });
      } catch (err) { console.warn(err); }
    }
  } finally {
    ocuparBoton(submitBtn, false);
  }
});

$("btnLogout").addEventListener("click", async () => {
  await supabase.auth.signOut();
});

// ---------- Cambio de clave ----------
// Obligatorio al ingresar con la clave inicial (sin botón de cerrar: solo
// cambiarla o cerrar sesión); voluntario desde el botón "Cambiar clave".
let cambioClave = { obligatorio: false, claveActual: "" };

function abrirCambioClave({ obligatorio = false, claveActual = "" } = {}) {
  // Si ya está abierta como obligatoria, una segunda llamada no la vuelve opcional.
  const yaObligatorio = cambioClave.obligatorio && !$("modalCambiarClave").classList.contains("hidden");
  cambioClave = { obligatorio: obligatorio || yaObligatorio, claveActual: claveActual || cambioClave.claveActual };
  $("cambiarClaveForm").reset();
  $("ccError").classList.add("hidden");
  $("cambiarClaveAviso").classList.toggle("hidden", !cambioClave.obligatorio);
  $("btnCerrarCambiarClave").classList.toggle("hidden", cambioClave.obligatorio);
  $("modalCambiarClave").classList.remove("hidden");
  $("ccNueva").focus();
}

function cerrarCambioClave() {
  $("modalCambiarClave").classList.add("hidden");
  $("cambiarClaveForm").reset();
  cambioClave = { obligatorio: false, claveActual: "" };
}

$("btnCambiarClave").addEventListener("click", () => abrirCambioClave());
$("btnCerrarCambiarClave").addEventListener("click", cerrarCambioClave);
$("btnSalirCambiarClave").addEventListener("click", async () => {
  cerrarCambioClave();
  await supabase.auth.signOut();
});
$("cambiarClaveForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("ccError");
  errEl.classList.add("hidden");
  const problema = validarClaveNueva($("ccNueva").value, $("ccRepite").value, cambioClave.claveActual);
  if (problema) {
    errEl.textContent = problema;
    errEl.classList.remove("hidden");
    return;
  }
  const btn = $("btnGuardarClave");
  ocuparBoton(btn, true, "Guardando...");
  try {
    const { error } = await supabase.auth.updateUser({ password: $("ccNueva").value });
    if (error) {
      errEl.textContent = "No se pudo cambiar la clave: " + (error.message || "error de red o de sesión") + ".";
      errEl.classList.remove("hidden");
      return;
    }
    // El servidor comprueba que la clave cambió de verdad y levanta la marca.
    // Sin seguridad_claves.sql la función no existe: la clave ya cambió igual.
    const { data: confirmada, error: errConfirma } = await supabase.rpc("confirmar_cambio_clave");
    if ((errConfirma && tipoFalloBusqueda(errConfirma) !== "sin_funcion") || confirmada === false) {
      errEl.textContent = "La clave se guardó pero no pudo validarse. Cierre sesión, ingrese con la clave nueva y repita el cambio.";
      errEl.classList.remove("hidden");
      return;
    }
    const eraObligatorio = cambioClave.obligatorio;
    cerrarCambioClave();
    alert("✓ Clave actualizada.");
    if (eraObligatorio && state.session) await onAuthed(state.session);
  } finally {
    ocuparBoton(btn, false);
  }
});

// Las cuentas son "{cip}@imputacionpnp.local": no hay correo al que enviar un
// enlace, así que la clave temporal la genera un administrador.
$("btnOlvideClave").addEventListener("click", (e) => {
  e.preventDefault();
  $("olvideClaveAyuda").classList.toggle("hidden");
});

// ---------- Restablecer clave de otro usuario (solo administrador) ----------
function cerrarRestablecerClave() {
  $("modalRestablecerClave").classList.add("hidden");
  $("restablecerClaveForm").reset();
  $("rcResultado").classList.add("hidden");
  $("btnCopiarClaveTemporal").classList.add("hidden");
  $("rcError").classList.add("hidden");
  $("rcClave").textContent = "";
}
$("btnAbrirRestablecerClave").addEventListener("click", () => {
  cerrarRestablecerClave();
  $("modalRestablecerClave").classList.remove("hidden");
  $("rcCip").focus();
});
$("btnCerrarRestablecerClave").addEventListener("click", cerrarRestablecerClave);
$("btnCopiarClaveTemporal").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("rcClave").textContent);
    $("btnCopiarClaveTemporal").textContent = "Copiada";
  } catch (_) {
    alert("No se pudo copiar. Selecciónela y cópiela a mano.");
  }
});
$("restablecerClaveForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("rcError");
  errEl.classList.add("hidden");
  const cip = $("rcCip").value.trim();
  if (!/^\d{4,10}$/.test(cip)) {
    errEl.textContent = "Escriba un CIP válido (solo números).";
    errEl.classList.remove("hidden");
    return;
  }
  if (!confirm(`¿Generar una clave temporal para el CIP ${cip}? Su clave actual dejará de funcionar y se cerrarán sus sesiones abiertas.`)) return;
  const btn = $("btnRestablecerConfirmar");
  ocuparBoton(btn, true, "Generando...");
  try {
    const { data, error } = await supabase.rpc("restablecer_clave_usuario", { p_cip: cip });
    if (error) {
      errEl.textContent = tipoFalloBusqueda(error) === "sin_funcion"
        ? "Esta función aún no está activada en el servidor: falta ejecutar seguridad_claves.sql en Supabase."
        : (error.message || "No se pudo restablecer la clave.");
      errEl.classList.remove("hidden");
      return;
    }
    $("rcResultadoCip").textContent = cip;
    $("rcClave").textContent = String(data || "");
    $("rcResultado").classList.remove("hidden");
    $("btnCopiarClaveTemporal").textContent = "Copiar";
    $("btnCopiarClaveTemporal").classList.remove("hidden");
  } finally {
    ocuparBoton(btn, false);
  }
});

// ---------- Registro (autoservicio; nace con rol "viewer") ----------
$("linkMostrarRegistro").addEventListener("click", (e) => {
  e.preventDefault();
  showView("view-registro");
});
$("linkMostrarLogin").addEventListener("click", (e) => {
  e.preventDefault();
  showView("view-login");
});

$("registroForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("registroError");
  const okEl = $("registroOk");
  errEl.classList.add("hidden");
  okEl.classList.add("hidden");
  const email = $("regEmail").value.trim();
  const password = $("regPassword").value;
  const submitBtn = e.target.querySelector("button[type=submit]");
  ocuparBoton(submitBtn, true, "Creando cuenta...");
  try {
    const { error } = await supabase.auth.signUp({ email, password });
    if (error) { errEl.textContent = error.message; errEl.classList.remove("hidden"); return; }
    okEl.textContent = "Cuenta creada. Ya puede ingresar (si su proyecto exige confirmar el correo, revise su bandeja).";
    okEl.classList.remove("hidden");
    $("registroForm").reset();
  } finally {
    ocuparBoton(submitBtn, false);
  }
});

// ---------- Casos ----------
function casoConcluido(caso) { return Boolean(caso.orden_notificada_at || caso.archivo_procedimiento_generado_at); }

async function loadCasos() {
  const { data, error } = await supabase
    .from("casos")
    .select("*")
    .order("fecha_hecho", { ascending: false });
  if (error) { console.error(error); return; }
  state.casos = data || [];
  renderResumenRapido();
  renderBandejaAcciones();
  renderCasosTable(state.casos.filter((caso) => !casoConcluido(caso)), "casosTableBody", "casosEmpty");
  aplicarFiltrosCasos();
}

let casosVisibles = [];

function renderResumenRapido() {
  const casos = (state.casos || []).filter((caso) => !casoConcluido(caso));
  const pendientes = casos.filter((c) => !c.imputacion_generada_at).length;
  const vencidos = casos.filter((c) => c.imputacion_generada_at && !c.fecha_descargo && !c.sancion_generada_at && plazoDescargoVencido(c)).length;
  const conDescargo = casos.filter((c) => c.fecha_descargo && !c.sancion_generada_at).length;
  const porCerrar = casos.filter((c) => c.sancion_generada_at && !c.orden_notificada_at).length;
  $("casosResumenRapido").innerHTML = `
    <div class="quick-summary-copy">
      <span class="eyebrow">Centro operativo</span>
      <strong>${casos.length ? "Así está la carga de trabajo hoy" : "Aún no hay expedientes registrados"}</strong>
      <span class="muted small">${casos.length ? "Priorice los casos con plazo vencido o documentos pendientes." : "Cree el primer caso para iniciar el seguimiento."}</span>
    </div>
    <div class="quick-summary-stats">
      <div><b>${casos.length}</b><span>expedientes</span></div>
      <div><b>${pendientes}</b><span>por notificar</span></div>
      <div class="${vencidos ? "is-urgent" : ""}"><b>${vencidos}</b><span>plazo vencido</span></div>
      <div class="${conDescargo ? "is-ready" : ""}"><b>${conDescargo}</b><span>con descargo</span></div>
      <div class="${porCerrar ? "is-pending" : ""}"><b>${porCerrar}</b><span>por cerrar</span></div>
    </div>`;
}

function obtenerAccionesPrioritarias() {
function diasHastaFecha(fecha) {
  if (!fecha) return null;
  const aUtc = (iso) => { const [y, m, d] = iso.split("-").map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((aUtc(fecha) - aUtc(hoyLima())) / 86400000);
}

  return (state.casos || []).flatMap((caso) => {
    const nombre = nombreInvestigadoVisible(caso, true) || "Caso sin nombre";
    if (caso.archivo_procedimiento_generado_at) return [];
    if (caso.sancion_generada_at && !caso.orden_notificada_at) return [{ caso, nombre, prioridad: 0, tipo: "Cargar expediente firmado", detalle: "La Orden fue generada; corresponde subir el legajo completo firmado.", clase: "is-urgent" }];
    if (caso.imputacion_generada_at && !caso.fecha_descargo && !caso.sancion_generada_at && plazoDescargoVencido(caso)) {
      return [{ caso, nombre, prioridad: 1, tipo: "Plazo vencido", detalle: "Defina el siguiente trámite: acta de no descargo u orden de sanción.", clase: "is-urgent" }];
    }
    if (caso.imputacion_generada_at && !caso.fecha_descargo && !caso.sancion_generada_at && diasHastaFecha(fechaLimiteDescargo(caso)) === 1) {
      return [{ caso, nombre, prioridad: 1.5, tipo: "Plazo vence mañana", detalle: "Verifique la recepción del descargo o prepare el trámite que corresponde.", clase: "is-pending" }];
    }
    if (caso.fecha_descargo && !caso.sancion_generada_at) {
      return [{ caso, nombre, prioridad: 2, tipo: "Preparar Orden de Sanción", detalle: "El descargo ya fue registrado. Complete el análisis y genere la Orden.", clase: "is-ready" }];
    }
    if (!caso.imputacion_generada_at) {
      return [{ caso, nombre, prioridad: 3, tipo: "Generar imputación", detalle: "Complete o verifique los datos para notificar la imputación.", clase: "is-pending" }];
    }
    return [];
  }).sort((a, b) => a.prioridad - b.prioridad);
}

function renderBandejaAcciones() {
  const acciones = obtenerAccionesPrioritarias();
  const bandeja = $("bandejaAcciones");
  bandeja.classList.toggle("hidden", acciones.length === 0);
  if (!acciones.length) return;
  $("bandejaAccionesCount").textContent = `${acciones.length} pendiente${acciones.length === 1 ? "" : "s"}`;
  $("bandejaAccionesLista").innerHTML = acciones.slice(0, 5).map((accion) => `
    <article class="action-item ${accion.clase}">
      <span class="action-icon">${iconoSvg(accion.tipo.includes("Plazo") ? "reloj" : accion.tipo.includes("expediente") ? "carpeta" : "documento")}</span>
      <div class="action-item-copy">
        <span class="action-type">${escapeHtml(accion.tipo)}</span>
        <strong>${escapeHtml(accion.nombre)}</strong>
        <span class="muted small">${escapeHtml(accion.detalle)}</span>
      </div>
      <button type="button" class="btn-secondary btn-abrir-accion" data-id="${escapeHtml(accion.caso.id)}">${iconoSvg("chevron", "button-icon")}Resolver</button>
    </article>`).join("");
  document.querySelectorAll(".btn-abrir-accion").forEach((btn) => {
    btn.addEventListener("click", () => openCasoDetail(btn.dataset.id));
  });
}

function renderAgenda() {
  const query = $("buscarAgenda").value.trim().toLowerCase();
  const acciones = obtenerAccionesPrioritarias().filter((accion) =>
    !query || `${accion.nombre} ${accion.tipo} ${accion.detalle}`.toLowerCase().includes(query)
  );
  $("agendaEmpty").classList.toggle("hidden", acciones.length > 0);
  $("agendaLista").innerHTML = acciones.map((accion, index) => `
    <article class="agenda-item ${accion.clase}">
      <div class="agenda-order">${index + 1}</div>
      <div class="action-item-copy">
        <span class="action-type">${escapeHtml(accion.tipo)}</span>
        <strong>${escapeHtml(accion.nombre)}</strong>
        <span class="muted small">${escapeHtml(accion.detalle)}</span>
      </div>
      <button type="button" class="btn-primary btn-abrir-agenda" data-id="${escapeHtml(accion.caso.id)}">Abrir expediente</button>
    </article>`).join("");
  document.querySelectorAll(".btn-abrir-agenda").forEach((btn) => btn.addEventListener("click", () => openCasoDetail(btn.dataset.id)));
}

$("buscarAgenda").addEventListener("input", renderAgenda);

function exportarAgendaCalendario() {
  const fechaIcs = (fecha) => (fechaLima(String(fecha || "")) || hoyLima()).replaceAll("-", "");
  const escaparIcs = (texto) => String(texto || "").replace(/[\\,;]/g, "\\$&").replace(/\n/g, "\\n");
  const eventos = obtenerAccionesPrioritarias().map((accion, index) => {
    const fecha = accion.tipo === "Plazo vencido" ? fechaLimiteDescargo(accion.caso) : (accion.caso.created_at || new Date().toISOString());
    const stamp = `${Date.now()}-${index}@notificaciones-pnp`;
    return ["BEGIN:VEVENT", `UID:${stamp}`, `DTSTAMP:${fechaIcs(new Date().toISOString())}T000000Z`, `DTSTART;VALUE=DATE:${fechaIcs(fecha)}`, `SUMMARY:${escaparIcs(`${accion.tipo}: ${accion.nombre}`)}`, `DESCRIPTION:${escaparIcs(accion.detalle)}`, "END:VEVENT"].join("\r\n");
  });
  const contenido = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Notificaciones PNP//Agenda//ES", ...eventos, "END:VCALENDAR"].join("\r\n");
  saveAs(new Blob([contenido], { type: "text/calendar;charset=utf-8" }), `agenda_notificaciones_${hoyLima()}.ics`);
}

$("btnExportarAgenda").addEventListener("click", exportarAgendaCalendario);

let documentosGenerados = [];

async function loadDocumentosGenerados() {
  const { data, error } = await supabase.from("documentos_generados").select("*").order("generado_at", { ascending: false });
  if (error) { console.error(error); return; }
  documentosGenerados = data || [];
  await renderDocumentosGenerados();
}

async function renderDocumentosGenerados() {
  const query = $("buscarDocumentos").value.trim().toLowerCase();
  const docs = documentosGenerados.filter((doc) => !query || `${doc.tipo || ""} ${doc.archivo_nombre || ""} ${doc.generado_por_email || ""}`.toLowerCase().includes(query));
  $("documentosEmpty").classList.toggle("hidden", docs.length > 0);
  const etiquetas = { imputacion: "Imputación", acta_no_descargo: "Acta de No Descargo", orden_sancion: "Orden de Sanción", archivo_procedimiento: "Archivo del Procedimiento", oficio_remision: "Oficio de remisión" };
  const filas = await Promise.all(docs.map(async (doc) => {
    const enlace = await fileLinkHtml("casos-imputacion-pnp", doc.archivo_path, doc.archivo_nombre);
    return `<article class="document-item"><div><span class="action-type">${escapeHtml(etiquetas[doc.tipo] || doc.tipo || "Documento")}</span><strong>${escapeHtml(doc.archivo_nombre || "Sin nombre")}</strong><span class="muted small">Generado ${formatInstante(doc.generado_at || "")} · ${escapeHtml(doc.generado_por_email || "-")}</span></div><div>${enlace}</div></article>`;
  }));
  $("documentosLista").innerHTML = filas.join("");
}

$("buscarDocumentos").addEventListener("input", () => { renderDocumentosGenerados(); });

// ---------- Mesa de partes: expedientes cerrados ----------
// La carpeta es una ruta lógica dentro de Supabase Storage; no depende del
// equipo del oficial y permanece igual cuando se instale la futura APK.
async function loadExpedientesRemitidos() {
  const { data, error } = await supabase
    .from("expedientes_remitidos")
    .select("*")
    .order("remitido_at", { ascending: false });
  if (error) { console.error(error); alert("No se pudo cargar la recepción: " + error.message); return; }
  state.expedientesRemitidos = data || [];
  await cargarEstadoRespaldoDrive();
  await renderExpedientesRemitidos();
}

async function cargarEstadoRespaldoDrive() {
  const estado = $("estadoRespaldoDrive");
  const boton = $("btnConectarDrive");
  if (!estado || !boton || state.role !== "admin") return;
  try {
    const { data, error } = await supabase.rpc("estado_respaldo_drive");
    if (error) throw error;
    const conexion = Array.isArray(data) ? data[0] : data;
    if (conexion?.conectado) {
      estado.textContent = `✓ Respaldo en Drive conectado${conexion.cuenta_google ? `: ${conexion.cuenta_google}` : ""}. Cada archivo se copia en la carpeta institucional.`;
      boton.innerHTML = `${iconoSvg("nube", "button-icon")}Reconectar Drive`;
    } else {
      estado.textContent = "Google Drive aún no está conectado. Los expedientes continúan protegidos en Supabase.";
      boton.innerHTML = `${iconoSvg("nube", "button-icon")}Conectar Drive`;
    }
  } catch (error) {
    console.warn("No se pudo consultar Drive:", error);
    estado.textContent = "El estado de Drive estará disponible cuando se complete la configuración administrativa.";
  }
}

async function conectarGoogleDrive() {
  const boton = $("btnConectarDrive");
  if (!boton) return;
  ocuparBoton(boton, true, "Preparando conexión...");
  try {
    const { data, error } = await invocarFuncion("google-drive-conectar", { body: {} });
    if (error) throw error;
    if (!data?.authorizationUrl) throw new Error(data?.error || "No se recibió el enlace de autorización de Google.");
    window.location.assign(data.authorizationUrl);
  } catch (error) {
    alert("No se pudo iniciar la conexión con Drive: " + (error.message || error));
    ocuparBoton(boton, false);
  }
}

async function respaldarArchivoEnDrive(expedienteId, tipo, silencioso = false) {
  const { data, error } = await invocarFuncion("respaldar-expediente-drive", { body: { expedienteId, tipo } });
  if (error || data?.error) {
    const mensaje = data?.error || error?.message || "No se pudo copiar el archivo a Drive.";
    if (!silencioso) alert(mensaje);
    return { ok: false, error: mensaje };
  }
  return { ok: true, data };
}

async function respaldarExpedienteCompletoEnDrive(expediente, silencioso = false) {
  const tipos = ["expediente", expediente.archivo_ht_path ? "ht" : null, expediente.archivo_oficio_path ? "oficio" : null].filter(Boolean);
  const resultados = [];
  for (const tipo of tipos) resultados.push(await respaldarArchivoEnDrive(expediente.id, tipo, silencioso));
  const fallo = resultados.find((resultado) => !resultado.ok);
  if (!silencioso) alert(fallo ? `Se respaldaron algunos archivos. Revise: ${fallo.error}` : "✓ El expediente y sus documentos disponibles fueron respaldados en Drive.");
  await loadExpedientesRemitidos();
  return !fallo;
}

async function renderExpedientesRemitidos() {
  const consulta = normalizarBusqueda($("buscarRecepcion")?.value || "");
  const lista = state.expedientesRemitidos.filter((item) => !consulta || coincideBusqueda(consulta, [
    item.investigado_nombre, item.investigado_cip, item.codigo_infraccion,
    item.remitido_por_cip, item.remitido_por_email, item.fecha_hecho,
  ]));
  const porRevisar = state.expedientesRemitidos.filter((item) => item.estado === "remitido").length;
  const observados = state.expedientesRemitidos.filter((item) => item.estado === "observado").length;
  const archivados = state.expedientesRemitidos.filter((item) => item.estado === "archivado").length;
  $("recepcionResumen").innerHTML = `
    <div class="quick-summary-copy"><span class="eyebrow">Mesa de partes digital</span><strong>${porRevisar ? "Hay expedientes pendientes de revisión" : "La bandeja está al día"}</strong><span class="muted small">Cada archivo conserva una ruta automática para ubicarlo sin renombrarlo manualmente.</span></div>
    <div class="quick-summary-stats"><div class="is-pending"><b>${porRevisar}</b><span>por revisar</span></div><div class="is-urgent"><b>${observados}</b><span>observados</span></div><div class="is-ready"><b>${archivados}</b><span>archivados</span></div></div>`;
  $("recepcionEmpty").classList.toggle("hidden", lista.length > 0);
  const filas = await Promise.all(lista.map(async (item) => {
    const enlace = await fileLinkHtml("expedientes-terminados-pnp", item.archivo_path, item.archivo_nombre);
    const enlaceHt = await fileLinkHtml("expedientes-terminados-pnp", item.archivo_ht_path, item.archivo_ht_nombre);
    const enlaceOficio = await fileLinkHtml("expedientes-terminados-pnp", item.archivo_oficio_path, item.archivo_oficio_nombre);
    const estadoDrive = item.drive_expediente_url
      ? `<p class="muted small">☁ <a href="${escapeHtml(item.drive_expediente_url)}" target="_blank" rel="noopener">Copia respaldada en Drive</a>${item.drive_sync_at ? ` · ${formatInstante(item.drive_sync_at)}` : ""}</p>`
      : `<p class="muted small">☁ ${item.drive_error ? `Pendiente de respaldo: ${escapeHtml(item.drive_error)}` : "Aún no se respaldó en Drive."}</p>`;
    const esPendiente = item.estado === "remitido";
    return `<article class="reception-item estado-${escapeHtml(item.estado || "remitido")}">
      <div class="reception-item-main">
        <div class="reception-title-row"><span class="reception-status">${escapeHtml(etiquetaEstadoRecepcion(item.estado))}</span><strong>${escapeHtml(item.investigado_nombre || "Investigado sin nombre")}</strong></div>
        <div class="reception-meta"><span>📅 Falta: ${formatDate(item.fecha_hecho)}</span><span>⚖ ${escapeHtml(item.codigo_infraccion || "-")}</span><span>🪪 CIP investigado: ${escapeHtml(item.investigado_cip || "-")}</span></div>
        <p class="muted small">Registrado por ${escapeHtml(item.remitido_por_cip ? `CIP ${item.remitido_por_cip}` : (item.remitido_por_email || "-"))} · ${formatInstante(item.remitido_at || "")}</p>
        ${item.observacion ? `<p class="reception-observation"><b>Observación:</b> ${escapeHtml(item.observacion)}</p>` : ""}
        <p class="storage-path" title="Ruta en almacenamiento">📁 ${escapeHtml(item.carpeta_archivo || item.archivo_path || "")}</p>
        ${estadoDrive}
      </div>
      <div class="reception-actions"><div>${enlace}</div><button type="button" class="btn-secondary btn-respaldar-drive" data-id="${item.id}">☁ Respaldar en Drive</button>${esPendiente ? `<button type="button" class="btn-primary btn-recibir-expediente" data-id="${item.id}">✓ Recibir</button><button type="button" class="btn-secondary btn-observar-expediente" data-id="${item.id}">Observar</button>` : item.estado === "recibido" ? `<button type="button" class="btn-secondary btn-archivar-expediente" data-id="${item.id}">Archivar</button>` : ""}</div>
      <details class="reception-documents"><summary class="btn-secondary">HT y Oficio</summary><div class="reception-documents-body"><div><span class="muted small">HT</span>${enlaceHt}</div><div><span class="muted small">Oficio</span>${enlaceOficio}</div><form class="form-documentos-cierre" data-id="${item.id}"><label>Adjuntar HT<input type="file" class="f-ht-cierre" accept="application/pdf,image/*" /></label><label>Adjuntar Oficio<input type="file" class="f-oficio-cierre" accept="application/pdf,image/*" /></label><button type="submit" class="btn-secondary">Guardar documentos</button></form></div></details>
    </article>`;
  }));
  $("recepcionLista").innerHTML = filas.join("");
  document.querySelectorAll(".btn-recibir-expediente").forEach((btn) => btn.addEventListener("click", () => actualizarEstadoRecepcion(btn.dataset.id, "recibido")));
  document.querySelectorAll(".btn-archivar-expediente").forEach((btn) => btn.addEventListener("click", () => actualizarEstadoRecepcion(btn.dataset.id, "archivado")));
  document.querySelectorAll(".btn-observar-expediente").forEach((btn) => btn.addEventListener("click", () => {
    const observacion = prompt("Indique qué debe corregir o completar el oficial:");
    if (observacion?.trim()) actualizarEstadoRecepcion(btn.dataset.id, "observado", observacion.trim());
  }));
  document.querySelectorAll(".form-documentos-cierre").forEach((form) => form.addEventListener("submit", submitDocumentosCierre));
  document.querySelectorAll(".btn-respaldar-drive").forEach((btn) => btn.addEventListener("click", async () => {
    const registro = state.expedientesRemitidos.find((item) => item.id === btn.dataset.id);
    if (!registro) return;
    ocuparBoton(btn, true, "Respaldando...");
    try { await respaldarExpedienteCompletoEnDrive(registro); }
    finally { ocuparBoton(btn, false); }
  }));
  prepararFormularioRegistroRecepcion();
}

async function actualizarEstadoRecepcion(id, estado, observacion = null) {
  const cambios = { estado };
  if (estado === "recibido") { cambios.recibido_at = new Date().toISOString(); cambios.recibido_por = state.session.user.id; }
  if (observacion !== null) cambios.observacion = observacion;
  const { error } = await supabase.from("expedientes_remitidos").update(cambios).eq("id", id);
  if (error) { alert("No se pudo actualizar la recepción: " + error.message); return; }
  loadExpedientesRemitidos();
}

async function componentesExpedienteCompleto(caso) {
  const { data: docs, error } = await supabase.from("documentos_generados").select("tipo").eq("caso_id", caso.id);
  if (error) throw error;
  const tiene = (tipo) => (docs || []).some((doc) => doc.tipo === tipo);
  return [
    { etiqueta: "Inicio de Imputación", listo: tiene("imputacion") },
    { etiqueta: "Notificación y entrega de Imputación", listo: !!caso.imputacion_generada_at },
    caso.fecha_descargo ? { etiqueta: "Descargo del investigado adjunto", listo: !!caso.archivo_descargo_path } : { etiqueta: "Acta de No Descargo", listo: tiene("acta_no_descargo") },
    { etiqueta: "Orden de Sanción", listo: tiene("orden_sancion") },
    { etiqueta: "Cargo firmado de la Orden", listo: !!caso.orden_notificada_at && !!caso.archivo_orden_notificacion_path },
  ];
}

async function actualizarChecklistExpedienteCompleto() {
  const contenedor = $("checklistExpedienteRecibido"); const caso = state.casos.find((item) => item.id === $("fCasoRecibido").value);
  if (!contenedor) return;
  if (!caso) { contenedor.innerHTML = '<p class="muted small">Seleccione un expediente para revisar sus documentos firmados.</p>'; return; }
  try { const componentes = await componentesExpedienteCompleto(caso); contenedor.innerHTML = componentes.map((item) => `<div class="detail-field"><div class="label">${item.listo ? "✓" : "⚠"} ${escapeHtml(item.etiqueta)}</div><div class="value">${item.listo ? "Registrado digitalmente" : "Falta registrar o adjuntar"}</div></div>`).join(""); }
  catch (error) { contenedor.innerHTML = '<p class="error">No se pudo revisar los documentos del expediente.</p>'; console.error(error); }
}
function prepararFormularioRegistroRecepcion() {
  const panel = $("registroRecepcionPanel");
  const select = $("fCasoRecibido");
  if (!panel || !select) return;
  const registrados = new Set(state.expedientesRemitidos.map((item) => item.caso_id));
  const disponibles = (state.casos || []).filter((caso) =>
    caso.sancion_generada_at && caso.orden_notificada_at && !registrados.has(caso.id)
  );
  select.innerHTML = `<option value="">Seleccione un expediente cerrado...</option>${disponibles.map((caso) => `<option value="${escapeHtml(caso.id)}">${escapeHtml(`${nombreInvestigadoVisible(caso, true)} · Falta ${formatDate(caso.fecha_hecho)} · ${caso.codigo_infraccion}`)}</option>`).join("")}`;
  select.onchange = actualizarChecklistExpedienteCompleto;
  $("btnRegistrarExpedienteRecibido").onclick = () => { panel.classList.remove("hidden"); actualizarChecklistExpedienteCompleto(); };
  $("btnCancelarRegistroRecepcion").onclick = () => panel.classList.add("hidden");
  $("btnConectarDrive").onclick = conectarGoogleDrive;
  $("registroRecepcionForm").onsubmit = submitRegistroRecepcion;
}

async function submitRegistroRecepcion(e) {
  e.preventDefault();
  const errorEl = $("registroRecepcionError");
  errorEl.classList.add("hidden");
  const caso = state.casos.find((item) => item.id === $("fCasoRecibido").value);
  const archivo = $("fArchivoExpedienteRecibido").files[0];
  if (!caso || !archivo) { errorEl.textContent = "Seleccione un expediente cerrado y adjunte el PDF firmado."; errorEl.classList.remove("hidden"); return; }
  if (archivo.type !== "application/pdf" && !/\.pdf$/i.test(archivo.name)) { errorEl.textContent = "El expediente completo debe subirse como un único archivo PDF."; errorEl.classList.remove("hidden"); return; }
  const boton = e.target.querySelector("button[type=submit]");
  ocuparBoton(boton, true, "Verificando...");
  try {
    const componentes = await componentesExpedienteCompleto(caso);
    const faltantes = componentes.filter((item) => !item.listo).map((item) => item.etiqueta);
    if (faltantes.length) { errorEl.textContent = `No se puede recibir el expediente: faltan registros de ${faltantes.join(", ")}.`; errorEl.classList.remove("hidden"); return; }
    boton.textContent = "Registrando...";
    const ruta = datosRutaExpedienteCerrado(caso, archivo.name);
    const { error: uploadError } = await supabase.storage.from("expedientes-terminados-pnp").upload(ruta.ruta, archivo, { upsert: false });
    if (uploadError) throw uploadError;
    const ahora = new Date().toISOString();
    const { data: registroCreado, error } = await supabase.from("expedientes_remitidos").insert({
      caso_id: caso.id, investigado_nombre: nombreInvestigadoVisible(caso, true), investigado_cip: ruta.cipInvestigado,
      fecha_hecho: caso.fecha_hecho, codigo_infraccion: caso.codigo_infraccion,
      remitido_por: state.session.user.id, remitido_por_email: state.email, remitido_por_cip: state.cip,
      remitido_at: ahora, archivo_path: ruta.ruta, archivo_nombre: archivo.name, carpeta_archivo: ruta.carpeta,
      estado: "recibido", observacion: $("fObservacionExpedienteRecibido").value.trim() || null,
      recibido_por: state.session.user.id, recibido_at: ahora,
    }).select().single();
    if (error) throw error;
    $("registroRecepcionPanel").classList.add("hidden");
    e.target.reset();
    await respaldarArchivoEnDrive(registroCreado.id, "expediente", true);
    await loadExpedientesRemitidos();
  } catch (error) {
    errorEl.textContent = "No se pudo registrar el expediente: " + (error.message || error);
    errorEl.classList.remove("hidden");
  } finally { ocuparBoton(boton, false); }
}

async function submitDocumentosCierre(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const id = form.dataset.id;
  const registro = state.expedientesRemitidos.find((item) => item.id === id);
  const ht = form.querySelector(".f-ht-cierre").files[0];
  const oficio = form.querySelector(".f-oficio-cierre").files[0];
  if (!registro || (!ht && !oficio)) { alert("Adjunte por lo menos el HT o el Oficio."); return; }
  const boton = form.querySelector("button[type=submit]");
  ocuparBoton(boton, true, "Guardando...");
  try {
    const cambios = {};
    const tiposSubidos = [];
    for (const [tipo, archivo] of [["ht", ht], ["oficio", oficio]]) {
      if (!archivo) continue;
      const ruta = `${registro.caso_id}/cierre/${tipo}_${Date.now()}_${segmentoRuta(archivo.name, `${tipo}.pdf`)}`;
      const { error: uploadError } = await supabase.storage.from("expedientes-terminados-pnp").upload(ruta, archivo, { upsert: false });
      if (uploadError) throw uploadError;
      cambios[`archivo_${tipo}_path`] = ruta;
      cambios[`archivo_${tipo}_nombre`] = archivo.name;
      tiposSubidos.push(tipo);
    }
    const { error } = await supabase.from("expedientes_remitidos").update(cambios).eq("id", id);
    if (error) throw error;
    for (const tipo of tiposSubidos) await respaldarArchivoEnDrive(id, tipo, true);
    await loadExpedientesRemitidos();
  } catch (error) {
    alert("No se pudieron guardar los documentos: " + (error.message || error));
  } finally { ocuparBoton(boton, false); }
}

$("buscarRecepcion")?.addEventListener("input", renderExpedientesRemitidos);

function renderCasosTable(list, tbodyId = "casosTableBody", emptyId = "casosEmpty") {
  const esSeguimiento = tbodyId === "seguimientoTableBody";
  casosVisibles = list;
  const tbody = $(tbodyId);
  const empty = $(emptyId);
  if (!tbody || !empty) return;
  tbody.innerHTML = "";
  empty.classList.toggle("hidden", list.length > 0);
  for (const c of list) {
    const tr = document.createElement("tr");
    const puedeDescargar = !esSeguimiento && puedeGenerarImputacion(c, state.efectivos);
    tr.innerHTML = `
      <td class="case-grade">${escapeHtml(c.grado || "")}</td>
      <td class="case-person"><strong>${escapeHtml(nombreInvestigadoVisible(c))}</strong><span>${escapeHtml(c.unidad_investigado || "Expediente disciplinario")}</span></td>
      <td class="case-date">${formatDate(c.fecha_hecho)}</td>
      <td class="case-code">${escapeHtml(c.codigo_infraccion || "")}</td>
      <td class="case-official column-secondary">${escapeHtml(c.oficial_constato || "-")}</td>
      <td class="case-progress-cell">${progresoCasoHtml(c)}</td>
      <td class="row-actions">${puedeDescargar ? `<button type="button" class="btn-secondary btn-descargar-imputacion" title="Descargar Inicio de Imputación de Infracción Leve">⬇ Imputación</button>` : ""} <span class="row-chevron">›</span></td>
    `;
    tr.addEventListener("click", () => openCasoDetail(c.id));
    tr.querySelector(".btn-descargar-imputacion")?.addEventListener("click", (e) => {
      e.stopPropagation();
      handleDescargarImputacion(c, e.currentTarget);
    });
    tbody.appendChild(tr);
  }
}

async function handleDescargarImputacion(caso, btnEl) {
  const textoOriginal = btnEl ? btnEl.textContent : null;
  if (btnEl) { btnEl.disabled = true; btnEl.classList.add("is-busy"); btnEl.textContent = "Generando..."; }
  try {
    const blob = await renderizarImputacionDocx(caso, state.efectivos);
    const nombreArchivo = nombreArchivoDocumento("IMPUTACION LEVE", caso);
    saveAs(blob, nombreArchivo);
    registrarVersionDocumento(caso.id, "imputacion", blob, nombreArchivo);
    // Se registra la primera vez que se genera/descarga: es la fecha que se
    // usa como notificación al investigado para contar el plazo de descargo.
    if (!caso.imputacion_generada_at) {
      const ahora = new Date().toISOString();
      const { error } = await supabase.from("casos").update({ imputacion_generada_at: ahora }).eq("id", caso.id);
      if (!error) caso.imputacion_generada_at = ahora;
    }
  } catch (err) {
    console.error(err);
    alert(err.message || "No se pudo generar el documento de imputación.");
  } finally {
    if (btnEl) { btnEl.disabled = false; btnEl.classList.remove("is-busy"); btnEl.textContent = textoOriginal; }
  }
}

// Revisión de apoyo (no bloqueante) antes de generar la Imputación: la IA
// mira si la descripción del hecho es coherente con el código elegido, la
// fecha, y el archivo de sustento (si hay uno adjunto).
async function revisarConsistenciaImputacion(caso) {
  const btn = $("btnRevisarConsistencia");
  const resultadoEl = $("revisionIAResultado");
  btn.disabled = true;
  resultadoEl.classList.remove("hidden");
  resultadoEl.textContent = "Revisando con IA...";
  try {
    let textoDocumento = "";
    if (caso.archivo_sustento_path) {
      const { data: blob, error } = await supabase.storage.from("casos-imputacion-pnp").download(caso.archivo_sustento_path);
      if (!error && blob) {
        const esPdf = /\.pdf$/i.test(caso.archivo_sustento_nombre || "") || blob.type === "application/pdf";
        const esImagen = /\.(jpe?g|png|webp|bmp)$/i.test(caso.archivo_sustento_nombre || "") || blob.type.startsWith("image/");
        if (esPdf) textoDocumento = await extractPdfText(blob, () => {});
        else if (esImagen) textoDocumento = await extractImagenTextoConOcr(blob);
      }
    }
    const infraccion = getInfraccion(caso.codigo_infraccion);
    const { data, error } = await invocarFuncion("revisar-documento-ia", {
      body: {
        tipo: "imputacion",
        codigoInfraccion: normalizarCodigoInfraccion(caso.codigo_infraccion),
        infraccionTexto: infraccion?.infraccion || "",
        fechaHecho: caso.fecha_hecho,
        descripcionHecho: caso.descripcion_hecho || "",
        textoDocumento,
      },
    });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    if (data?.consistente) {
      resultadoEl.textContent = "✓ La IA no encontró inconsistencias evidentes.";
    } else {
      const observaciones = (data?.observaciones || []).join(" · ");
      resultadoEl.textContent = `⚠ ${observaciones || "La IA encontró posibles inconsistencias."}`;
    }
  } catch (err) {
    console.error(err);
    resultadoEl.textContent = "No se pudo revisar con IA: " + (err.message || err);
  } finally {
    btn.disabled = false;
  }
}

function aplicarFiltrosCasos() {
  const q = $("searchCasos").value.toLowerCase();
  const desde = $("filtroDesde").value;
  const hasta = $("filtroHasta").value;
  const filtered = state.casos.filter((c) => {
    if (!casoConcluido(c)) return false;
    const coincideTexto = !q || [c.nombres, c.apellidos, c.codigo_infraccion, c.grado]
      .filter(Boolean).join(" ").toLowerCase().includes(q);
    const coincideDesde = !desde || (c.fecha_hecho && c.fecha_hecho >= desde);
    const coincideHasta = !hasta || (c.fecha_hecho && c.fecha_hecho <= hasta);
    return coincideTexto && coincideDesde && coincideHasta;
  });
  renderCasosTable(filtered, "seguimientoTableBody", "seguimientoEmpty");
}

$("searchCasos").addEventListener("input", aplicarFiltrosCasos);
$("filtroDesde").addEventListener("change", aplicarFiltrosCasos);
$("filtroHasta").addEventListener("change", aplicarFiltrosCasos);
$("btnLimpiarFiltroFecha").addEventListener("click", () => {
  $("filtroDesde").value = "";
  $("filtroHasta").value = "";
  aplicarFiltrosCasos();
});

// ---------- Resumen ejecutivo (IA) ----------
function construirResumenEstadoCasos() {
  return state.casos.map((c) => ({
    investigado: nombreInvestigadoVisible(c, true),
    codigo_infraccion: c.codigo_infraccion || null,
    fecha_hecho: c.fecha_hecho || null,
    imputacion_notificada: !!c.imputacion_generada_at,
    fecha_notificacion_imputacion: c.imputacion_generada_at ? fechaLima(c.imputacion_generada_at) : null,
    plazo_descargo_vencido: plazoDescargoVencido(c),
    descargo_recibido: !!c.fecha_descargo,
    acta_no_descargo_generada: !!c.acta_no_descargo_generada_at,
    sancion_generada: !!c.sancion_generada_at,
    sancion_tercio: c.sancion_tercio_label || null,
    orden_notificada: !!c.orden_notificada_at,
  }));
}

async function generarResumenEjecutivo() {
  const btn = $("btnResumenEjecutivo");
  const panel = $("resumenEjecutivoPanel");
  const statusEl = $("resumenEjecutivoStatus");
  const contenidoEl = $("resumenEjecutivoContenido");
  panel.classList.remove("hidden");
  contenidoEl.textContent = "";
  statusEl.textContent = "Generando resumen ejecutivo con IA...";
  statusEl.classList.remove("hidden");
  ocuparBoton(btn, true, "Generando...");
  try {
    // La IA no necesita los nombres para redactar: cada investigado va como
    // "E01", "E02"… y los nombres se vuelven a poner solo en este navegador
    // (Ley 29733, minimización y transferencia fuera del país).
    const { casos, mapa: nombresPorAlias } = seudonimizarInvestigados(construirResumenEstadoCasos());
    const { data, error } = await invocarFuncion("generar-resumen-casos", {
      body: { fechaHoy: hoyLima(), casos },
    });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    contenidoEl.textContent = data?.resumen ? restaurarNombres(data.resumen, nombresPorAlias) : "No se pudo generar el resumen.";
    statusEl.classList.add("hidden");
  } catch (err) {
    console.error(err);
    statusEl.textContent = "No se pudo generar el resumen: " + (err.message || err);
  } finally {
    ocuparBoton(btn, false);
  }
}

$("btnResumenEjecutivo").addEventListener("click", generarResumenEjecutivo);
$("btnCerrarResumenEjecutivo").addEventListener("click", () => {
  $("resumenEjecutivoPanel").classList.add("hidden");
});

// ---------- Asistente de consulta flotante ----------
const state_asistenteHistorial = [];
const CATALOGO_ASISTENTE = Object.entries(ANEXO_I).map(([codigo, inf]) => ({ codigo, ...inf }));

function agregarMensajeAsistente(role, texto) {
  state_asistenteHistorial.push({ role, texto });
  const div = document.createElement("div");
  div.className = `asistente-msg ${role === "asistente" ? "asistente-msg-bot" : "asistente-msg-user"}`;
  div.textContent = texto;
  const mensajesEl = $("asistenteMensajes");
  mensajesEl.appendChild(div);
  mensajesEl.scrollTop = mensajesEl.scrollHeight;
}

$("btnAbrirAsistente").addEventListener("click", () => {
  $("asistenteWidget").classList.remove("hidden");
  if (!state_asistenteHistorial.length) {
    agregarMensajeAsistente("asistente", "Hola, soy el asistente de consulta de Notificación de Imputación PNP. Puede preguntarme sobre el procedimiento (Imputación → descargo → Acta de No Descargo u Orden de Sanción) o sobre cualquier código del Anexo I (L1–L117).");
  }
});
$("btnCerrarAsistente").addEventListener("click", () => {
  $("asistenteWidget").classList.add("hidden");
});

$("asistenteForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("asistenteInput");
  const pregunta = input.value.trim();
  if (!pregunta) return;
  agregarMensajeAsistente("oficial", pregunta);
  input.value = "";
  const submitBtn = e.target.querySelector("button[type=submit]");
  ocuparBoton(submitBtn, true, "Consultando...");
  try {
    const directivas = directivasParaIA(state.directivas.length ? state.directivas : await listarDirectivas(supabase));
    const { data, error } = await invocarFuncion("asistente-normativa", {
      body: {
        catalogo: CATALOGO_ASISTENTE,
        directivas,
        historial: state_asistenteHistorial.slice(0, -1).slice(-8),
        pregunta,
      },
    });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    agregarMensajeAsistente("asistente", data?.respuesta || "No se pudo obtener una respuesta.");
  } catch (err) {
    console.error(err);
    agregarMensajeAsistente("asistente", "Ocurrió un error al consultar: " + (err.message || err));
  } finally {
    ocuparBoton(submitBtn, false);
  }
});

// ---------- Panel de métricas ----------
let chartsPanel = {};

function estadoDeCaso(c) {
  if (c.archivo_procedimiento_generado_at) return "Archivado sin sanción";
  if (casoConcluido(c)) return "Expediente firmado registrado";
  if (!c.imputacion_generada_at) return "Notificación pendiente";
  if (c.sancion_generada_at) return "Sanción generada";
  if (c.fecha_descargo) return "Con descargo, evaluando";
  if (plazoDescargoVencido(c)) return "Plazo vencido, pendiente";
  return "Plazo de descargo vigente";
}

function claseEstadoCaso(c) {
  if (casoConcluido(c)) return "pill-yes";
  if (c.sancion_generada_at) return "pill-yes";
  if (c.fecha_descargo) return "pill-info";
  if (c.imputacion_generada_at && plazoDescargoVencido(c)) return "pill-danger";
  if (c.imputacion_generada_at) return "pill-warning";
  return "pill-neutral";
}

function progresoCasoHtml(c) {
  if (c.archivo_procedimiento_generado_at) return `<div class="case-progress is-concluida" title="Archivado sin sanción"><div class="case-progress-steps"><span class="is-done">1</span><span class="is-done">2</span><span class="is-done">3</span></div><span class="pill pill-yes">✓ Archivado sin sanción</span></div>`;
  const concluido = casoConcluido(c);
  const paso = concluido ? 4 : c.sancion_generada_at ? 4 : c.fecha_descargo ? 3 : c.imputacion_generada_at ? 2 : 1;
  const etiquetas = ["Registro", "Imputación", "Descargo", "Sanción"];
  return `<div class="case-progress" title="${escapeHtml(estadoDeCaso(c))}">
    <div class="case-progress-steps">${etiquetas.map((etiqueta, i) => `<span class="${i + 1 <= paso ? "is-done" : ""} ${!concluido && i + 1 === paso ? "is-current" : ""}">${i + 1}</span>`).join("")}</div>
    <span class="pill ${claseEstadoCaso(c)}">${concluido ? "✓ " : ""}${escapeHtml(estadoDeCaso(c))}</span>
  </div>`;
}

// Una sola recomendación visible evita que el oficial tenga que interpretar
// toda la ruta antes de saber qué acción corresponde realizar ahora.
function siguienteAccionCasoHtml(caso, isAdmin) {
  if (caso.archivo_procedimiento_generado_at) return `<aside class="next-action is-done" aria-label="Trámite concluido"><span class="next-action-icon">${iconoSvg("revisar")}</span><div><span class="eyebrow">Trámite concluido</span><strong>Archivo del Procedimiento</strong><p>El caso se cerró sin sanción mediante la resolución registrada.</p></div></aside>`;
  const hechoCompleto = Boolean(caso.fecha_hecho && caso.descripcion_hecho && getInfraccion(caso.codigo_infraccion));
  const imputacion = Boolean(caso.imputacion_generada_at);
  const plazoVencido = imputacion && !caso.fecha_descargo && plazoDescargoVencido(caso);
  const puedeEvaluar = imputacion && (Boolean(caso.fecha_descargo) || plazoVencido);
  const orden = Boolean(caso.sancion_generada_at);
  const notificacionOrden = Boolean(caso.orden_notificada_at);

  let icono = 'documento';
  let titulo = 'Complete los datos del hecho';
  let detalle = 'Registre fecha, infracción y el hecho constatado para continuar el trámite.';
  let tono = 'is-pending';
  if (hechoCompleto && !imputacion) {
    icono = 'descarga'; titulo = 'Genere la Imputación';
    detalle = 'Revise los datos y descargue la Imputación para iniciar el plazo del descargo.'; tono = 'is-ready';
  } else if (imputacion && !caso.fecha_descargo && !plazoVencido) {
    icono = 'reloj'; titulo = 'Espere o registre el descargo';
    detalle = `El plazo está vigente hasta el ${formatDate(fechaLimiteDescargo(caso))}. Si se presenta antes, regístrelo aquí.`;
  } else if (plazoVencido && !caso.acta_no_descargo_generada_at) {
    icono = 'documento'; titulo = 'Genere el Acta de No Descargo';
    detalle = 'El plazo venció sin descargo registrado. Genere el acta antes de continuar.'; tono = 'is-urgent';
  } else if (puedeEvaluar && !caso.sancion_analisis_texto) {
    icono = 'cerebro'; titulo = 'Complete la evaluación';
    detalle = 'Resuma el descargo, realice el análisis y elija el tercio de sanción.'; tono = 'is-ready';
  } else if (puedeEvaluar && !orden) {
    icono = 'descarga'; titulo = 'Genere la Orden de Sanción';
    detalle = 'La evaluación está lista. Revise los datos y descargue la orden.'; tono = 'is-ready';
  } else if (orden && !notificacionOrden) {
    icono = 'carpeta'; titulo = 'Cargue el expediente firmado';
    detalle = 'Suba el legajo completo firmado en un PDF y confirme su fecha de notificación.';
  } else if (orden && notificacionOrden && isAdmin) {
    icono = 'carpeta'; titulo = 'Registre el expediente cerrado';
    detalle = 'En Recepción, adjunte el expediente firmado, HT y Oficio para archivarlo y respaldarlo.'; tono = 'is-ready';
  } else if (orden && notificacionOrden) {
    icono = 'documento'; titulo = 'Trámite concluido';
    detalle = 'La Orden fue notificada. El cierre administrativo corresponde al administrador.'; tono = 'is-done';
  }
  return `<aside class="next-action ${tono}" aria-label="Siguiente acción recomendada">
    <span class="next-action-icon">${iconoSvg(icono)}</span>
    <div><span class="eyebrow">Siguiente paso</span><strong>${titulo}</strong><p>${escapeHtml(detalle)}</p></div>
  </aside>`;
}

function cronologiaCasoHtml(caso) {
  const hechoCompleto = Boolean(caso.fecha_hecho && caso.descripcion_hecho && getInfraccion(caso.codigo_infraccion));
  const imputacionNotificada = Boolean(caso.imputacion_generada_at);
  const plazoVencido = imputacionNotificada && !caso.fecha_descargo && plazoDescargoVencido(caso);
  const puedeEvaluar = imputacionNotificada && (Boolean(caso.fecha_descargo) || plazoVencido);
  const ordenGenerada = Boolean(caso.sancion_generada_at);
  const ordenNotificada = Boolean(caso.orden_notificada_at);
  const archivado = Boolean(caso.archivo_procedimiento_generado_at);
  const fechaLimite = fechaLimiteDescargo(caso);

  const pasos = [
    {
      titulo: "Hecho", estado: hechoCompleto ? "completo" : "pendiente",
      detalle: hechoCompleto ? `Registrado el ${formatDate(caso.fecha_hecho)}` : "Complete fecha, infracción y hecho concreto",
    },
    {
      titulo: "Imputación", estado: !hechoCompleto ? "no-disponible" : imputacionNotificada ? "completo" : "pendiente",
      detalle: !hechoCompleto ? "Complete primero los datos del hecho" : imputacionNotificada ? "Documento y notificación registrados" : "Lista para generar y notificar",
    },
    {
      titulo: "Notificación", estado: !hechoCompleto ? "no-disponible" : imputacionNotificada ? "completo" : "pendiente",
      detalle: imputacionNotificada ? formatDate(caso.imputacion_generada_at) : "Registre la fecha cuando se notifique",
    },
    {
      titulo: "Descargo", estado: !imputacionNotificada ? "no-disponible" : caso.fecha_descargo ? "completo" : plazoVencido ? "vencido" : "pendiente",
      detalle: !imputacionNotificada ? "Disponible después de la notificación" : caso.fecha_descargo ? `Recibido el ${formatDate(caso.fecha_descargo)}` : plazoVencido ? "Plazo vencido sin descargo" : `Plazo vigente hasta el ${formatDate(fechaLimite)}`,
    },
    {
      titulo: "Evaluación", estado: !puedeEvaluar ? "no-disponible" : (caso.sancion_analisis_texto || archivado) ? "completo" : "pendiente",
      detalle: !puedeEvaluar ? "Disponible al recibir el descargo o vencer el plazo" : archivado ? "Descargo evaluado y procedimiento archivado" : caso.sancion_analisis_texto ? "Análisis y tercio registrados" : "Resuma el descargo y complete el análisis",
    },
    {
      titulo: "Orden", estado: !puedeEvaluar ? "no-disponible" : archivado ? "no-disponible" : ordenGenerada ? "completo" : "pendiente",
      detalle: !puedeEvaluar ? "Disponible después de la evaluación" : archivado ? "No corresponde: caso archivado sin sanción" : ordenGenerada ? `Generada el ${formatDate(caso.sancion_generada_at)}` : "Pendiente de generar la orden",
    },
    {
      titulo: "Cierre", estado: archivado ? "completo" : !ordenGenerada ? "no-disponible" : ordenNotificada ? "completo" : "pendiente",
      detalle: archivado ? `Archivo generado el ${formatDate(caso.archivo_procedimiento_generado_at)}` : !ordenGenerada ? "Disponible después de generar la orden" : ordenNotificada ? `Orden notificada el ${formatDate(caso.orden_notificada_at)}` : "Registre la notificación de la orden",
    },
  ];
  const etiquetas = { completo: "Completo", pendiente: "Pendiente", vencido: "Vencido", "no-disponible": "No disponible" };
  return `<ol class="case-timeline case-timeline-guide">${pasos.map((paso) => `
    <li class="is-${paso.estado}">
      <span class="timeline-dot"></span>
      <div><strong>${paso.titulo}</strong><span class="timeline-stage-status">${etiquetas[paso.estado]}</span><small>${escapeHtml(paso.detalle)}</small></div>
    </li>
  `).join("")}</ol>`;
}

function colorTema(varName) {
  return getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
}

const MESES_CORTO_PANEL = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

function etiquetaMesPanel(ym) {
  const [anio, mes] = ym.split("-");
  const nombre = MESES_CORTO_PANEL[Number(mes) - 1] || mes;
  return `${nombre.charAt(0).toUpperCase()}${nombre.slice(1)} ${anio}`;
}

function calcularResumenMensual(ym) {
  const casos = state.casos.filter((caso) => (caso.fecha_hecho || "").slice(0, 7) === ym);
  const codigoCounts = {};
  const personas = new Map();
  casos.forEach((caso) => {
    const codigo = (caso.codigo_infraccion || "").trim() || "Sin código";
    codigoCounts[codigo] = (codigoCounts[codigo] || 0) + 1;
    const clave = normalizarBusqueda(`${caso.apellidos || ""} ${caso.nombres || ""}`) || "sin-identificar";
    const actual = personas.get(clave) || { grado: caso.grado || "", codigos: [] };
    actual.codigos.push(codigo); actual.grado = caso.grado || actual.grado;
    personas.set(clave, actual);
  });
  const lista = [...personas.values()];
  const masDe3 = lista.filter((p) => p.codigos.length > 3).sort((a, b) => b.codigos.length - a.codigos.length).map((p) => {
    const conteo = {}; p.codigos.forEach((codigo) => { conteo[codigo] = (conteo[codigo] || 0) + 1; });
    return { grado: p.grado, casos: p.codigos.length, conteo };
  });
  return { total: casos.length, efectivos: lista.length, reiterativos: lista.filter((p) => p.codigos.length > 1).length, codigoCounts, masDe3 };
}

function renderResumenMensual(ym) {
  if (!ym) return;
  const resumen = calcularResumenMensual(ym);
  $("resumenMensualStats").innerHTML = `<div class="stat-tile"><div class="stat-value">${resumen.total}</div><div class="stat-label">Casos registrados</div></div><div class="stat-tile"><div class="stat-value">${resumen.efectivos}</div><div class="stat-label">Efectivos distintos</div></div><div class="stat-tile"><div class="stat-value">${resumen.reiterativos}</div><div class="stat-label">Reiterativos (2+)</div></div><div class="stat-tile"><div class="stat-value">${resumen.masDe3.length}</div><div class="stat-label">Más de 3 casos</div></div>`;
  const codigos = Object.entries(resumen.codigoCounts).sort((a, b) => b[1] - a[1]);
  $("resumenCodigoBody").innerHTML = codigos.length ? codigos.map(([codigo, cantidad]) => `<tr><td><span class="pill pill-yes">${escapeHtml(codigo)}</span></td><td>${cantidad}</td></tr>`).join("") + `<tr class="total"><td>Total</td><td>${resumen.total}</td></tr>` : `<tr><td colspan="2" class="muted">Sin casos este mes.</td></tr>`;
  $("resumenReiterativosBody").innerHTML = resumen.masDe3.map((persona, indice) => `<tr><td>Reiterativo N.° ${indice + 1}</td><td>${escapeHtml(persona.grado || "-")}</td><td>${persona.casos}</td><td>${Object.entries(persona.conteo).map(([codigo, cantidad]) => `<span class="pill pill-yes">${escapeHtml(codigo)} ×${cantidad}</span>`).join(" ")}</td></tr>`).join("");
  $("resumenReiterativosEmpty").classList.toggle("hidden", resumen.masDe3.length > 0);
}

function inicializarResumenMensual() {
  const selector = $("resumenMesSelect");
  const meses = [...new Set(state.casos.map((caso) => (caso.fecha_hecho || "").slice(0, 7)).filter(Boolean))].sort().reverse();
  if (!meses.length) { selector.innerHTML = ""; return; }
  const previo = selector.value;
  selector.innerHTML = meses.map((mes) => `<option value="${mes}">${etiquetaMesPanel(mes)}</option>`).join("");
  selector.value = meses.includes(previo) ? previo : meses[0];
  renderResumenMensual(selector.value);
}
$("resumenMesSelect")?.addEventListener("change", (e) => renderResumenMensual(e.target.value));
function renderPanel() {
  const casos = state.casos;
  $("panelEmpty").classList.toggle("hidden", casos.length > 0);
  $("panelContenido").classList.toggle("hidden", casos.length === 0);
  Object.values(chartsPanel).forEach((c) => c.destroy());
  chartsPanel = {};
  if (!casos.length) return;
  inicializarResumenMensual();

  const text = colorTema("--text");
  const textMuted = colorTema("--text-muted");
  const border = colorTema("--border");
  const accent = colorTema("--accent");
  const accentSoft = colorTema("--accent-soft");

  const pendientesVencidos = casos.filter((c) =>
    c.imputacion_generada_at && !c.fecha_descargo && !c.sancion_generada_at && plazoDescargoVencido(c)
  ).length;
  const sancionados = casos.filter((c) => c.sancion_generada_at).length;
  $("panelStats").innerHTML = `
    <div class="stat-tile"><div class="stat-value">${casos.length}</div><div class="stat-label">Casos totales</div></div>
    <div class="stat-tile"><div class="stat-value">${pendientesVencidos}</div><div class="stat-label">Plazo vencido sin resolver</div></div>
    <div class="stat-tile"><div class="stat-value">${sancionados}</div><div class="stat-label">Con sanción generada</div></div>
  `;

  const estadoCounts = {};
  casos.forEach((c) => { const e = estadoDeCaso(c); estadoCounts[e] = (estadoCounts[e] || 0) + 1; });
  const paletaEstado = ["#1f9d55", "#d99a2b", "#4a90d9", "#8a6fd6", "#e5484d"];

  const codigoCounts = {};
  casos.forEach((c) => { const cod = (c.codigo_infraccion || "").trim() || "Sin código"; codigoCounts[cod] = (codigoCounts[cod] || 0) + 1; });
  const codigosOrdenados = Object.entries(codigoCounts).sort((a, b) => b[1] - a[1]).slice(0, 10);

  const mesesCounts = {};
  casos.forEach((c) => {
    if (!c.fecha_hecho) return;
    const mes = c.fecha_hecho.slice(0, 7);
    mesesCounts[mes] = (mesesCounts[mes] || 0) + 1;
  });
  const mesesOrdenados = Object.keys(mesesCounts).sort();
  const mesesLabels = mesesOrdenados.map((m) => {
    const [y, mm] = m.split("-");
    return `${MESES_CORTO_PANEL[Number(mm) - 1]} ${y}`;
  });

  chartsPanel.estado = new Chart($("chartEstado"), {
    type: "doughnut",
    data: {
      labels: Object.keys(estadoCounts),
      datasets: [{ data: Object.values(estadoCounts), backgroundColor: paletaEstado, borderColor: border, borderWidth: 2 }],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { position: "bottom", labels: { color: text, boxWidth: 12, padding: 10, font: { size: 11 } } } },
    },
  });

  chartsPanel.codigo = new Chart($("chartCodigo"), {
    type: "bar",
    data: {
      labels: codigosOrdenados.map((e) => e[0]),
      datasets: [{ data: codigosOrdenados.map((e) => e[1]), backgroundColor: accent, borderRadius: 4 }],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      indexAxis: "y",
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: textMuted, precision: 0 }, grid: { color: border } },
        y: { ticks: { color: text }, grid: { display: false } },
      },
    },
  });

  chartsPanel.tendencia = new Chart($("chartTendencia"), {
    type: "line",
    data: {
      labels: mesesLabels,
      datasets: [{
        data: mesesOrdenados.map((m) => mesesCounts[m]),
        borderColor: accent, backgroundColor: accentSoft,
        fill: true, tension: 0.3, pointRadius: 3, pointBackgroundColor: accent,
      }],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: textMuted }, grid: { display: false } },
        y: { ticks: { color: textMuted, precision: 0 }, grid: { color: border }, beginAtZero: true },
      },
    },
  });
}

$("btnExportarExcel").addEventListener("click", () => {
  if (!casosVisibles.length) { alert("No hay casos para exportar (revise el buscador)."); return; }
  const filas = casosVisibles.map((c) => ({
    "Grado": c.grado || "",
    "Nombres y apellidos": nombreInvestigadoVisible(c),
    "Fecha del hecho": formatDate(c.fecha_hecho),
    "Código infracción": c.codigo_infraccion || "",
    "Descripción del hecho": c.descripcion_hecho || "",
    "Oficial que constató": c.oficial_constato || "-",
    "Notificado": c.imputacion_generada_at ? "Sí" : "Pendiente",
  }));
  const hoja = XLSX.utils.json_to_sheet(filas);
  hoja["!cols"] = Object.keys(filas[0]).map((k) => ({ wch: Math.max(k.length, 14) }));
  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, hoja, "Casos");
  const fecha = hoyLima();
  XLSX.writeFile(libro, `casos_imputacion_${fecha}.xlsx`);
});

// ---------- Detalle de caso ----------
async function openCasoDetail(id) {
  const { data: caso, error } = await supabase
    .from("casos")
    .select("*")
    .eq("id", id)
    .single();
  if (error) { console.error(error); return; }
  state.currentCasoId = id;
  await renderCasoDetail(caso);
  showView("view-caso-detail");
}

async function fileLinkHtml(bucket, path, name) {
  if (!path) return '<span class="muted small">No adjuntado</span>';
  const { data, error } = await supabase.storage.from(bucket).createSignedUrl(path, 300);
  if (error || !data) return '<span class="muted small">Error al obtener archivo</span>';
  return `<a class="file-link" href="${data.signedUrl}" target="_blank" rel="noopener">📎 ${escapeHtml(name || "Ver archivo")}</a>`;
}

async function renderCasoDetail(caso) {
  const isAdmin = state.role === "admin";
  // El admin gestiona cualquier caso; un oficial gestiona el suyo (donde su
  // propio CIP quedó como oficial_constato_cip al crearlo) -- RLS exige
  // exactamente esto mismo del lado del servidor, esto solo decide qué
  // formularios mostrar.
  const puedeGestionar = isAdmin || (!!state.cip && caso.oficial_constato_cip === state.cip);
  const sustentoArchivo = await fileLinkHtml("casos-imputacion-pnp", caso.archivo_sustento_path, caso.archivo_sustento_nombre);
  const descargoArchivo = await fileLinkHtml("casos-imputacion-pnp", caso.archivo_descargo_path, caso.archivo_descargo_nombre);
  const expedienteFirmadoArchivo = await fileLinkHtml("casos-imputacion-pnp", caso.archivo_orden_notificacion_path, caso.archivo_orden_notificacion_nombre);
  const puedeDescargar = puedeGenerarImputacion(caso, state.efectivos);
  const infraccion = getInfraccion(caso.codigo_infraccion);
  const puedeActa = puedeGenerarActaNoDescargo(caso, state.efectivos);
  const plazoVencido = plazoDescargoVencido(caso);
  const fechaLimite = fechaLimiteDescargo(caso);
  const puedeSancion = puedeGenerarOrdenSancion(caso, state.efectivos);
  const puedeArchivoProcedimiento = puedeGenerarArchivoProcedimiento(caso, state.efectivos);
  const opcionesSancion = opcionesTercio(caso.codigo_infraccion) || [];
  const borradorSancion = leerBorradorSancion(caso.id);
  const tercioSancionInicial = borradorSancion?.tercioValue || caso.sancion_tercio_label || "";
  const descargoSancionInicial = borradorSancion?.descargoTexto ?? caso.sancion_descargo_texto ?? (caso.fecha_descargo ? "" : "El investigado no presentó su descargo por escrito dentro del plazo de un (01) día hábil establecido por ley, conforme acta respectiva, precluyendo su derecho a la defensa en la presente etapa procedimental.");
  const analisisSancionInicial = borradorSancion?.analisisTexto ?? caso.sancion_analisis_texto ?? "";

  const { data: versionesDocs } = await supabase
    .from("documentos_generados")
    .select("*")
    .eq("caso_id", caso.id)
    .order("generado_at", { ascending: false });
  const TIPO_DOCUMENTO_LABEL = { imputacion: "Imputación", acta_no_descargo: "Acta de No Descargo", orden_sancion: "Orden de Sanción", archivo_procedimiento: "Archivo del Procedimiento", oficio_remision: "Oficio de remisión" };
  const versionesHtml = versionesDocs?.length
    ? (await Promise.all(versionesDocs.map(async (v) => {
        const link = await fileLinkHtml("casos-imputacion-pnp", v.archivo_path, v.archivo_nombre);
        return `<div class="detail-field"><div class="label">${escapeHtml(TIPO_DOCUMENTO_LABEL[v.tipo] || v.tipo)} — ${formatInstante(v.generado_at)}</div><div class="value">${link} <span class="muted small">(${escapeHtml(v.generado_por_email || "-")})</span></div></div>`;
      }))).join("")
    : "";

  // El cierre (PDF firmado, HT y Oficio) permanece dentro de la bandeja de
  // recepción, pero el administrador también lo ve al final del expediente.
  const { data: expedienteCerrado } = isAdmin
    ? await supabase.from("expedientes_remitidos").select("*").eq("caso_id", caso.id).maybeSingle()
    : { data: null };
  const cierreArchivo = expedienteCerrado
    ? await fileLinkHtml("expedientes-terminados-pnp", expedienteCerrado.archivo_path, expedienteCerrado.archivo_nombre)
    : "";
  const cierreHt = expedienteCerrado
    ? await fileLinkHtml("expedientes-terminados-pnp", expedienteCerrado.archivo_ht_path, expedienteCerrado.archivo_ht_nombre)
    : "";
  const cierreOficio = expedienteCerrado
    ? await fileLinkHtml("expedientes-terminados-pnp", expedienteCerrado.archivo_oficio_path, expedienteCerrado.archivo_oficio_nombre)
    : "";

  $("casoDetailContent").innerHTML = `
    <div class="detail-card">
      <div class="detail-card-header">
        <h3>${escapeHtml(nombreInvestigadoVisible(caso, true))}</h3>
        <div style="display:flex; gap:8px">
          <button type="button" class="btn-secondary" id="btnRevisarExpediente">🔎 Revisar expediente</button>
          <button type="button" class="btn-secondary" id="btnVistaPreviaImputacion">👁 Datos de imputación</button>
          ${puedeDescargar ? `<button type="button" class="btn-secondary" id="btnRevisarConsistencia">🔍 Revisar con IA</button>` : ""}
          <button type="button" class="btn-secondary" id="btnDescargarImputacion" ${puedeDescargar ? "" : "disabled"}>⬇ Descargar Imputación</button>
        </div>
      </div>
      ${siguienteAccionCasoHtml(caso, isAdmin)}
      <div class="timeline-card">
        <div class="detail-card-header"><h3>Guía del trámite</h3><span class="muted small">Qué sigue en el expediente</span></div>
        ${cronologiaCasoHtml(caso)}
      </div>
      ${!puedeDescargar ? `<p class="muted small">Para poder generar el documento, verifique que el código de infracción sea Leve válido (Anexo I) y que el oficial que constató ("${escapeHtml(caso.oficial_constato || "")}") esté registrado en Efectivos.</p>` : ""}
      <p id="revisionIAResultado" class="muted small hidden"></p>
      <div id="revisionExpedienteResultado" class="quality-panel hidden" aria-live="polite"></div>
      <section id="vistaPreviaDocumento" class="document-preview hidden" aria-live="polite">
        <div class="detail-card-header"><h3 id="vistaPreviaTitulo">Datos que se insertarán</h3><button type="button" class="btn-ghost" id="btnCerrarVistaPrevia">Cerrar</button></div>
        <div id="vistaPreviaContenido"></div>
      </section>
      <div class="detail-grid">
        <div class="detail-field"><div class="label">Fecha del hecho</div><div class="value">${formatDate(caso.fecha_hecho)}</div></div>
        <div class="detail-field"><div class="label">Código de infracción</div><div class="value">${escapeHtml(caso.codigo_infraccion || "-")}${infraccion ? ` — ${escapeHtml(infraccion.bienJuridico)}` : ""}</div></div>
        <div class="detail-field"><div class="label">Oficial que constató</div><div class="value">${escapeHtml(caso.oficial_constato || "-")}</div></div>
        <div class="detail-field"><div class="label">Cargo para el sello</div><div class="value">${escapeHtml(caso.oficial_cargo || "OFICIAL DE PERMANENCIA")}</div></div>
        <div class="detail-field">
          <div class="label">Puesto / servicio según el rol</div>
          <div class="value">
            ${puedeGestionar && !caso.sancion_generada_at && !caso.archivo_procedimiento_generado_at ? `
              <form id="puestoRolForm" class="inline-edit">
                <input type="text" id="fPuestoRolEdit" value="${escapeHtml(caso.puesto_rol || "")}" placeholder="Sin registrar" />
                <button type="button" id="btnBuscarPuestoRol" class="btn-secondary">Buscar en el rol</button>
                <button type="submit" class="btn-secondary">Guardar</button>
              </form>
              <p id="puestoRolMsg" class="error small hidden" role="alert"></p>
            ` : escapeHtml(caso.puesto_rol || "-")}
          </div>
        </div>
        <div class="detail-field"><div class="label">Unidad / Sub-unidad</div><div class="value">${escapeHtml(caso.unidad_investigado || "-")}</div></div>
        <div class="detail-field"><div class="label">Archivo de sustento</div><div class="value">${sustentoArchivo}</div></div>
        <div class="detail-field">
          <div class="label">Fecha de notificación de la Imputación</div>
          <div class="value">
            ${puedeGestionar ? `
              <form id="notificacionForm" class="inline-edit">
                <input type="date" id="fNotificacion" value="${caso.imputacion_generada_at ? fechaLima(caso.imputacion_generada_at) : ""}" required />
                <button type="submit" class="btn-secondary">Guardar</button>
              </form>
              <p id="notificacionMsg" class="error small hidden"></p>
            ` : (caso.imputacion_generada_at ? formatDate(caso.imputacion_generada_at) : "Pendiente")}
          </div>
        </div>
      </div>
      <div class="detail-field" style="margin-top:10px">
        <div class="label">Descripción del hecho</div>
        <div class="value">${escapeHtml(caso.descripcion_hecho || "-")}</div>
      </div>
      ${isAdmin ? `<button class="btn-danger" id="btnEliminarCaso" style="margin-top:16px">Eliminar caso</button>` : ""}
    </div>

    <div class="detail-card">
      <h3>Acta de No Descargo</h3>
      ${!caso.imputacion_generada_at ? `
        <p class="muted small">Registre la fecha de notificación de la Imputación (arriba) para calcular el plazo de descargo.</p>
      ` : caso.fecha_descargo ? `
        <p class="muted small">El investigado sí presentó descargo — no corresponde generar el acta.</p>
        <div class="detail-grid">
          <div class="detail-field"><div class="label">Fecha de descargo</div><div class="value">${formatDate(caso.fecha_descargo)}</div></div>
          <div class="detail-field"><div class="label">N.º de documento</div><div class="value">${escapeHtml(caso.numero_descargo || "-")}</div></div>
          <div class="detail-field"><div class="label">Archivo</div><div class="value">${descargoArchivo}</div></div>
        </div>
        ${puedeGestionar && !caso.sancion_generada_at && !caso.archivo_procedimiento_generado_at ? `<button type="button" class="btn-danger" id="btnQuitarDescargo" style="margin-top:12px">Quitar descargo</button>` : ""}
      ` : `
        <p class="muted small">Plazo de descargo vence el ${formatDate(fechaLimite)}.</p>
        ${plazoVencido ? `
          ${puedeActa ? `<div class="modal-actions" style="justify-content:flex-start"><button type="button" class="btn-secondary" id="btnVistaPreviaActa">👁 Ver datos del Acta</button><button type="button" class="btn-secondary" id="btnDescargarActa">⬇ Descargar Acta de No Descargo</button></div>` : `<p class="muted small">Venció el plazo, pero no se pudo ubicar en Efectivos al oficial o al investigado para generar el acta.</p>`}
        ` : `<p class="muted small">El plazo aún está vigente, todavía no corresponde generar el acta.</p>`}
        ${puedeGestionar ? `
        <form id="descargoForm" style="margin-top:14px">
          <p class="muted small">Si el investigado sí presenta su descargo, regístrelo aquí para que ya no se genere el acta:</p>
          <div class="grid-2">
            <label>Fecha de descargo<input type="date" id="dFecha" required /></label>
            <label>N.º de documento<input type="text" id="dNumero" /></label>
          </div>
          <label>Archivo del descargo (PDF o foto)<input type="file" id="dArchivo" accept="application/pdf,image/*" capture="environment" /></label>
          <p id="descargoError" class="error hidden"></p>
          <button type="submit" class="btn-secondary">Registrar descargo recibido</button>
        </form>` : ""}
      `}
    </div>

    ${puedeGestionar && (caso.fecha_descargo || plazoVencido) && !caso.archivo_procedimiento_generado_at ? `
    <div class="detail-card">
      <h3>Orden de Sanción</h3>
      ${puedeSancion ? `
        <form id="sancionForm">
          <div class="label" style="margin-bottom:8px">Sanción a imponer (evaluando el descargo${caso.fecha_descargo ? " — puede marcarla usted o dejar que la IA la elija" : ""})</div>
          ${opcionesSancion.map((o) => {
            const marcado = tercioSancionInicial === o.value;
            return `<label class="checkbox-row"><input type="radio" name="sancionTercio" value="${o.value}" ${marcado ? "checked" : ""} required /> ${escapeHtml(o.label)}</label>`;
          }).join("")}
          <label>Descargo del investigado (resumen de puntos relevantes y argumentos de defensa${caso.fecha_descargo ? " — deje en blanco y presione \"Analizar con IA\" para que se lea solo del archivo subido" : ""})
            <textarea id="sSancionDescargo" rows="4" placeholder="${caso.fecha_descargo ? "Primero use 'Analizar con IA' o escriba un resumen propio. No copie el descargo completo." : ""}">${escapeHtml(descargoSancionInicial)}</textarea>
          </label>
          <label>Análisis y evaluación ${caso.fecha_descargo ? "(notas sueltas o texto final)" : "(se completa solo al elegir el tercio; puede editarlo)"}
            <textarea id="sSancionAnalisis" rows="6" required placeholder="Anote qué se acredita, qué alega el investigado, y por qué corresponde el tercio elegido... o escriba el texto final directamente.">${escapeHtml(analisisSancionInicial)}</textarea>
          </label>
          <p id="sancionAutoguardado" class="muted small" aria-live="polite">${borradorSancion?.actualizadoAt ? `Se recuperó el borrador local (${new Intl.DateTimeFormat("es-PE", { hour: "2-digit", minute: "2-digit", timeZone: "America/Lima" }).format(new Date(borradorSancion.actualizadoAt))}).` : "Los textos se guardan automáticamente en este navegador."}</p>
          ${caso.fecha_descargo ? `
          <div class="modal-actions" style="justify-content:flex-start; margin-bottom:10px">
            <button type="button" class="btn-secondary" id="btnAnalizarDescargoIA">✨ Analizar descargo con IA</button>
            <button type="button" class="btn-secondary" id="btnVistaPreviaOrden">👁 Ver datos de la Orden</button>
          </div>
          <p class="muted small">La IA lee el descargo, considera los antecedentes del investigado en este sistema, sugiere el tercio y redacta el análisis. Revise siempre antes de guardar.</p>
          <p id="sancionIAStatus" class="muted small hidden"></p>
          ` : `<div class="modal-actions" style="justify-content:flex-start; margin-bottom:10px"><button type="button" class="btn-secondary" id="btnVistaPreviaOrden">👁 Ver datos de la Orden</button></div><p class="muted small">Sin descargo: el texto se genera automáticamente según el tercio que elija arriba.</p>`}
          <p id="sancionError" class="error hidden"></p>
          <button type="submit" class="btn-primary">Guardar y descargar Orden de Sanción</button>
        </form>
        ${caso.sancion_generada_at ? `<p class="muted small">Generada por última vez el ${formatDate(caso.sancion_generada_at)}.</p>` : ""}
      ` : `<p class="muted small">Para generar la Orden de Sanción, verifique que el oficial que constató y el investigado estén registrados en Efectivos.</p>`}
    </div>
    ` : ""}

    ${puedeGestionar && caso.fecha_descargo && !caso.sancion_generada_at ? `
    <div class="detail-card">
      <h3>Archivo del Procedimiento (sin sanción)</h3>
      ${caso.archivo_procedimiento_generado_at ? `
        <p class="success-message">✓ Caso archivado sin sanción el ${formatDate(caso.archivo_procedimiento_generado_at)}.</p>
        <div class="detail-grid"><div class="detail-field"><div class="label">N.º de resolución</div><div class="value">${escapeHtml(caso.archivo_procedimiento_resolucion_numero || "-")}</div></div><div class="detail-field"><div class="label">Motivo</div><div class="value">${escapeHtml(caso.archivo_procedimiento_motivo || "-")}</div></div></div>
      ` : puedeArchivoProcedimiento ? `
        <p class="muted small">Úselo si, tras evaluar el descargo, concluye que el hecho no se adecúa a ningún código del Anexo I. Es una alternativa a la Orden de Sanción: al generarlo, el caso quedará cerrado sin sanción.</p>
        <p class="muted small">${caso.archivo_procedimiento_resolucion_numero ? `Número reservado para este caso: <strong>${escapeHtml(caso.archivo_procedimiento_resolucion_numero)}</strong>. Se conservará en cada reintento.` : "El número de Archivo se asignará automáticamente y en orden correlativo al confirmar."}</p>
        <form id="archivoProcedimientoForm">
          <label>Motivo del archivo<textarea id="apMotivo" rows="5" required placeholder="Explique por qué, luego de evaluar el descargo y los actuados, la conducta no se adecúa a ningún código del Anexo I."></textarea></label>
          <p id="archivoProcedimientoError" class="error hidden" role="alert"></p>
          <button type="submit" class="btn-primary">Guardar y descargar Archivo del Procedimiento</button>
        </form>
      ` : `<p class="muted small">Para archivarlo, registre el descargo y verifique que el oficial que constató esté en Efectivos.</p>`}
    </div>
    ` : ""}
    ${puedeGestionar && caso.sancion_generada_at ? `
    <div class="detail-card">
      <h3>Cargo del expediente firmado</h3>
      ${caso.orden_notificada_at ? `
        <p class="muted small">Legajo registrado el ${formatDate(caso.orden_notificada_at)}.</p>
        <div class="detail-grid"><div class="detail-field"><div class="label">Legajo firmado</div><div class="value">${expedienteFirmadoArchivo}</div></div>${caso.archivo_descargo_path ? `<div class="detail-field"><div class="label">Descargo adjunto por separado</div><div class="value">${descargoArchivo}</div></div>` : ""}</div>
      ` : `
        <p class="muted small">Suba el legajo completo firmado en un solo PDF: Imputación, constancia de notificación, Descargo o Acta, Orden y cargo de notificación. La IA revisa qué documentos contiene antes de guardar.</p>
        ${caso.archivo_descargo_path ? `<p class="success-message">✓ El descargo firmado ya está registrado (${escapeHtml(caso.archivo_descargo_nombre || "archivo adjunto")}) y se considera como documento ya disponible.</p>` : ""}
        <form id="ordenNotifForm">
          <label>Expediente firmado completo (un solo PDF)
            <input type="file" id="fOrdenNotifArchivo" accept="application/pdf" required />
          </label>
          <div class="modal-actions" style="justify-content:flex-start; margin:8px 0">
            <button type="button" class="btn-secondary" id="btnVerificarNotifIA">✨ Verificar con IA que esté completo</button>
          </div>
          <p id="ordenNotifIAStatus" class="muted small hidden"></p>
          <label>Fecha de notificación (la completa la IA si la detecta; verifíquela)
            <input type="date" id="fOrdenNotifFecha" required />
          </label>
          <p id="ordenNotifError" class="error hidden"></p>
          <button type="submit" class="btn-primary">Registrar expediente firmado</button>
        </form>
      `}
    </div>
    ` : ""}

    ${versionesDocs?.length ? `
    <div class="detail-card">
      <h3>Versiones generadas</h3>
      <p class="muted small">Cada vez que se genera un documento queda archivada esta copia exacta, aunque después se regenere con datos distintos.</p>
      <div class="detail-grid">${versionesHtml}</div>
    </div>
    ` : ""}

    ${isAdmin && caso.sancion_generada_at && caso.orden_notificada_at ? `
    <div class="detail-card cierre-administrativo-card">
      <div class="detail-card-header"><div><span class="eyebrow">Cierre administrativo</span><h3>Expediente, HT y Oficio</h3></div><span class="reception-status">${escapeHtml(expedienteCerrado ? etiquetaEstadoRecepcion(expedienteCerrado.estado) : "Pendiente de registro")}</span></div>
      ${expedienteCerrado ? `
        <div class="detail-grid cierre-administrativo-grid">
          <div class="detail-field"><div class="label">Expediente firmado</div><div class="value">${cierreArchivo}</div></div>
          <div class="detail-field"><div class="label">HT</div><div class="value">${cierreHt}</div></div>
          <div class="detail-field"><div class="label">Oficio</div><div class="value">${cierreOficio}</div></div>
          <div class="detail-field"><div class="label">Carpeta de archivo</div><div class="value storage-path">${escapeHtml(expedienteCerrado.carpeta_archivo || "-")}</div></div>
        </div>
        ${expedienteCerrado.observacion ? `<p class="reception-observation"><b>Observación:</b> ${escapeHtml(expedienteCerrado.observacion)}</p>` : ""}
      ` : `<p class="muted small">El expediente está cerrado, pero aún no fue registrado en Recepción. Regístrelo allí para adjuntar el PDF firmado, el HT y el Oficio.</p>`}
      ${caso.oficio_remision_numero ? `<p class="muted small">Oficio de remisión N.º ${escapeHtml(caso.oficio_remision_numero)} generado.</p>` : ""}
      <div class="modal-actions" style="justify-content:flex-start">
        <button type="button" id="btnGenerarOficioDesdeCaso" class="btn-primary">${caso.oficio_remision_numero ? "Volver a generar el oficio de remisión" : "Generar oficio de remisión"}</button>
        <button type="button" id="btnAbrirRecepcionDesdeCaso" class="btn-secondary">Abrir Recepción</button>
      </div>
    </div>
    ` : ""}
  `;

  $("btnDescargarImputacion")?.addEventListener("click", async (e) => {
    await handleDescargarImputacion(caso, e.currentTarget);
    openCasoDetail(caso.id);
  });
  $("btnRevisarExpediente")?.addEventListener("click", () => renderRevisionExpediente(caso));
  $("btnVistaPreviaImputacion")?.addEventListener("click", () => vistaPreviaImputacion(caso));
  $("btnVistaPreviaActa")?.addEventListener("click", () => vistaPreviaActa(caso));
  $("btnVistaPreviaOrden")?.addEventListener("click", () => vistaPreviaOrden(caso));
  $("btnCerrarVistaPrevia")?.addEventListener("click", () => $("vistaPreviaDocumento")?.classList.add("hidden"));
  $("btnRevisarConsistencia")?.addEventListener("click", () => revisarConsistenciaImputacion(caso));
  $("btnDescargarActa")?.addEventListener("click", (e) => handleDescargarActaNoDescargo(caso, e.currentTarget));
  $("notificacionForm")?.addEventListener("submit", (e) => submitNotificacion(e, caso.id));
  $("descargoForm")?.addEventListener("submit", (e) => submitDescargo(e, caso.id));
  $("btnQuitarDescargo")?.addEventListener("click", (e) => quitarDescargo(caso, e.currentTarget));
  $("puestoRolForm")?.addEventListener("submit", (e) => submitPuestoRol(e, caso.id));
  $("btnBuscarPuestoRol")?.addEventListener("click", (e) => buscarPuestoRolEnDetalle(caso, e.currentTarget));
  $("sancionForm")?.addEventListener("submit", (e) => submitSancion(e, caso));
  $("archivoProcedimientoForm")?.addEventListener("submit", (e) => submitArchivoProcedimiento(e, caso));
  $("btnAnalizarDescargoIA")?.addEventListener("click", () => analizarDescargoConIA(caso));
  $("btnVerificarNotifIA")?.addEventListener("click", () => verificarNotificacionOrdenIA(caso));
  $("ordenNotifForm")?.addEventListener("submit", (e) => submitNotificacionOrden(e, caso));
  $("btnGenerarOficioDesdeCaso")?.addEventListener("click", () => abrirOficio(caso));
  $("btnAbrirRecepcionDesdeCaso")?.addEventListener("click", () => { showView("view-recepcion"); loadCasos().then(loadExpedientesRemitidos); });

  const descargoSancionEl = $("sSancionDescargo");
  const analisisSancionEl = $("sSancionAnalisis");
  if (descargoSancionEl && analisisSancionEl) {
    descargoSancionEl.addEventListener("input", () => programarAutoguardadoSancion(caso.id));
    analisisSancionEl.addEventListener("input", () => programarAutoguardadoSancion(caso.id));
    document.querySelectorAll('input[name="sancionTercio"]').forEach((radio) => {
      radio.addEventListener("change", () => programarAutoguardadoSancion(caso.id));
    });
  }

  const analisisEl = $("sSancionAnalisis");
  if (analisisEl && !caso.fecha_descargo) {
    document.querySelectorAll('input[name="sancionTercio"]').forEach((radio) => {
      radio.addEventListener("change", () => {
        const esVacioOAutocompletado = !analisisEl.value.trim() || analisisEl.dataset.autofilled === "true";
        if (esVacioOAutocompletado) {
          analisisEl.value = analisisSinDescargoDefault(caso.codigo_infraccion, radio.value);
          analisisEl.dataset.autofilled = "true";
        }
      });
    });
    analisisEl.addEventListener("input", () => {
      analisisEl.dataset.autofilled = "false";
    });
  }

  if (isAdmin) {
    $("btnEliminarCaso")?.addEventListener("click", () => eliminarCaso(caso.id));
  }
}

async function handleDescargarActaNoDescargo(caso, btnEl) {
  const textoOriginal = btnEl ? btnEl.textContent : null;
  if (btnEl) { btnEl.disabled = true; btnEl.classList.add("is-busy"); btnEl.textContent = "Generando..."; }
  try {
    const blob = await renderizarActaNoDescargoDocx(caso, state.efectivos);
    const nombreArchivo = nombreArchivoDocumento("ACTA NO DESCARGO", caso);
    saveAs(blob, nombreArchivo);
    registrarVersionDocumento(caso.id, "acta_no_descargo", blob, nombreArchivo);
    if (!caso.acta_no_descargo_generada_at) {
      const ahora = new Date().toISOString();
      const { error } = await supabase.from("casos").update({ acta_no_descargo_generada_at: ahora }).eq("id", caso.id);
      if (!error) caso.acta_no_descargo_generada_at = ahora;
    }
  } catch (err) {
    console.error(err);
    alert(err.message || "No se pudo generar el acta de no descargo.");
  } finally {
    if (btnEl) { btnEl.disabled = false; btnEl.classList.remove("is-busy"); btnEl.textContent = textoOriginal; }
  }
}

async function submitNotificacion(e, casoId) {
  e.preventDefault();
  const msgEl = $("notificacionMsg");
  msgEl.classList.add("hidden");
  const fecha = $("fNotificacion").value;
  if (!fecha) return;
  const { error } = await supabase.from("casos").update({
    imputacion_generada_at: `${fecha}T12:00:00.000Z`,
  }).eq("id", casoId);
  if (error) { msgEl.textContent = "Error: " + error.message; msgEl.classList.remove("hidden"); return; }
  openCasoDetail(casoId);
}

async function submitDescargo(e, casoId) {
  e.preventDefault();
  const errEl = $("descargoError");
  errEl.classList.add("hidden");
  const fecha = $("dFecha").value;
  const numero = $("dNumero").value.trim();
  const file = $("dArchivo").files[0];

  let archivo_descargo_path = null;
  let archivo_descargo_nombre = null;
  if (file) {
    const path = `${casoId}/descargo_${Date.now()}_${file.name}`;
    const { error: upErr } = await supabase.storage.from("casos-imputacion-pnp").upload(path, file);
    if (upErr) { errEl.textContent = "Error al subir archivo: " + upErr.message; errEl.classList.remove("hidden"); return; }
    archivo_descargo_path = path;
    archivo_descargo_nombre = file.name;
  }

  const { error } = await supabase.from("casos").update({
    fecha_descargo: fecha,
    numero_descargo: numero,
    ...(archivo_descargo_path ? { archivo_descargo_path, archivo_descargo_nombre } : {}),
  }).eq("id", casoId);

  if (error) { errEl.textContent = "Error: " + error.message; errEl.classList.remove("hidden"); return; }
  openCasoDetail(casoId);
}

// Corrige el puesto del rol después de crear el caso (la IA pudo equivocarse o
// el rol se cargó después). Va a la Imputación y a la Orden que se generen luego.
async function submitPuestoRol(e, casoId) {
  e.preventDefault();
  const msgEl = $("puestoRolMsg");
  msgEl.classList.add("hidden", "error");
  msgEl.classList.remove("muted");
  const puesto_rol = $("fPuestoRolEdit").value.replace(/\s+/g, " ").trim() || null;
  const boton = e.target.querySelector("button[type=submit]");
  ocuparBoton(boton, true, "Guardando...");
  try {
    const { error } = await supabase.from("casos").update({ puesto_rol }).eq("id", casoId);
    if (error) { msgEl.textContent = "Error: " + error.message; msgEl.classList.remove("hidden"); return; }
    await openCasoDetail(casoId);
  } finally {
    ocuparBoton(boton, false);
  }
}

// Para un descargo registrado por error (otra persona, fecha equivocada). El
// resumen y el análisis de la Orden se basaban en ese descargo, así que también
// se limpian. El archivo queda en Storage y el cambio queda en el historial.
async function quitarDescargo(caso, btn) {
  if (caso.sancion_generada_at || caso.archivo_procedimiento_generado_at) {
    alert("El caso ya tiene Orden de Sanción o Archivo: el descargo ya no se puede quitar.");
    return;
  }
  if (!confirm("¿Quitar el descargo registrado? Se borrará también el resumen y el análisis redactados para la Orden de Sanción.")) return;
  ocuparBoton(btn, true, "Quitando...");
  try {
    const { error } = await supabase.from("casos").update({
      fecha_descargo: null,
      numero_descargo: null,
      archivo_descargo_path: null,
      archivo_descargo_nombre: null,
      sancion_descargo_texto: null,
      sancion_analisis_texto: null,
      sancion_tercio_label: null,
    }).eq("id", caso.id).is("sancion_generada_at", null);
    if (error) throw error;
    eliminarBorradorSancion(caso.id);
    await openCasoDetail(caso.id);
  } catch (error) {
    alert("No se pudo quitar el descargo: " + (error.message || error));
    ocuparBoton(btn, false);
  }
}

// Casos previos del mismo investigado (mismo criterio de emparejamiento por
// nombre que el resto de la app: al menos 2 palabras en común). Se le pasa a
// la IA como posible agravante para elegir el tercio.
function buscarAntecedentes(caso, todosCasos) {
  if (!caso?.apellidos || !todosCasos?.length) return [];
  const objetivo = tokens(`${caso.apellidos} ${caso.nombres || ""}`);
  if (!objetivo.length) return [];
  return todosCasos
    .filter((c) => c.id !== caso.id)
    .filter((c) => {
      const t = new Set(tokens(`${c.apellidos || ""} ${c.nombres || ""}`));
      return objetivo.filter((tok) => t.has(tok)).length >= 2;
    })
    .map((c) => ({ codigo_infraccion: c.codigo_infraccion || null, fecha_hecho: c.fecha_hecho || null }))
    .sort((a, b) => (b.fecha_hecho || "").localeCompare(a.fecha_hecho || ""));
}

async function extraerTextoDescargo(caso, onEstado) {
  if (!caso.archivo_descargo_path) return "";
  const { data: blob, error } = await supabase.storage.from("casos-imputacion-pnp").download(caso.archivo_descargo_path);
  if (error || !blob) return "";
  const nombre = caso.archivo_descargo_nombre || "";
  const esPdf = /\.pdf$/i.test(nombre) || blob.type === "application/pdf";
  const esImagen = /\.(jpe?g|png|webp|bmp)$/i.test(nombre) || blob.type.startsWith("image/");
  try {
    if (esPdf) return await extractPdfText(blob, onEstado);
    if (esImagen) return await extractImagenTextoConOcr(blob, onEstado);
  } catch (err) {
    console.error("No se pudo leer el archivo de descargo:", err);
  }
  return "";
}

// La lectura de un PDF puede incluir cientos de páginas, sellos repetidos o
// texto OCR. Enviar todo a la vez puede hacer que el proveedor rechace la
// petición por tamaño. Se conserva el inicio y el cierre, donde normalmente
// están los fundamentos y la firma del descargo, y se informa la omisión.
function recortarTextoParaIA(texto, limite, etiqueta) {
  const limpio = String(texto || "").trim();
  if (limpio.length <= limite) return limpio;
  const inicio = Math.ceil(limite * 0.7);
  const cierre = limite - inicio;
  return `${limpio.slice(0, inicio)}\n\n[Se omitió una parte extensa de ${etiqueta} para que el análisis pueda continuar.]\n\n${limpio.slice(-cierre)}`;
}

function prepararDirectivasParaAnalisis(directivas, limiteTotal = 45000) {
  let disponible = limiteTotal;
  return (directivas || []).map((directiva) => {
    if (disponible <= 0) return null;
    const contenido = recortarTextoParaIA(directiva.contenido, disponible, "las directivas internas");
    disponible -= contenido.length;
    return { ...directiva, contenido };
  }).filter(Boolean);
}

const CARACTERES_POR_BLOQUE_DESCARGO = 40000;

function dividirDescargoEnBloques(texto, limite = CARACTERES_POR_BLOQUE_DESCARGO) {
  const limpio = String(texto || "").trim();
  if (!limpio || limpio.length <= limite) return limpio ? [limpio] : [];

  const bloques = [];
  let bloqueActual = "";
  for (const parrafo of limpio.split(/\n\s*\n/)) {
    const fragmento = parrafo.trim();
    if (!fragmento) continue;
    if (fragmento.length > limite) {
      if (bloqueActual) bloques.push(bloqueActual);
      for (let inicio = 0; inicio < fragmento.length; inicio += limite) {
        bloques.push(fragmento.slice(inicio, inicio + limite));
      }
      bloqueActual = "";
      continue;
    }
    if (bloqueActual && bloqueActual.length + fragmento.length + 2 > limite) {
      bloques.push(bloqueActual);
      bloqueActual = fragmento;
    } else {
      bloqueActual += `${bloqueActual ? "\n\n" : ""}${fragmento}`;
    }
  }
  if (bloqueActual) bloques.push(bloqueActual);
  return bloques;
}

async function invocarAnalisisDescargoIA(body) {
  const { data, error } = await invocarFuncion("analizar-descargo-sancion", { body });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data || {};
}

async function detalleErrorAnalisisIA(err) {
  const respuesta = err?.context;
  if (respuesta?.clone) {
    try {
      const cuerpo = await respuesta.clone().json();
      if (cuerpo?.error) return cuerpo.error;
    } catch (_) {
      // Cuando la respuesta no es JSON se usa el mensaje estándar de abajo.
    }
  }
  return err?.message || String(err);
}

async function analizarDescargoConIA(caso) {
  const btn = $("btnAnalizarDescargoIA");
  const statusEl = $("sancionIAStatus");
  const errEl = $("sancionError");
  errEl.classList.add("hidden");

  const opciones = opcionesTercio(caso.codigo_infraccion) || [];
  const infraccion = getInfraccion(caso.codigo_infraccion);

  btn.disabled = true;
  btn.classList.add("is-busy");
  statusEl.classList.remove("hidden");
  try {
    let textoDescargo = $("sSancionDescargo").value.trim();
    // Las órdenes creadas antes de esta corrección pudieron guardar una frase
    // genérica. No debe analizarse como si fuera el descargo: se vuelve a leer
    // el archivo original para obtener sus argumentos reales.
    if (esResumenDescargoInsuficiente(textoDescargo)) textoDescargo = "";
    if (!textoDescargo && caso.archivo_descargo_path) {
      statusEl.textContent = "Leyendo el archivo del descargo ya subido...";
      textoDescargo = (await extraerTextoDescargo(caso, (msg) => { statusEl.textContent = msg; })).trim();
    }
    if (!textoDescargo) {
      throw new Error("No se encontró texto legible del descargo. Revise que el archivo esté cargado o escriba un resumen manual.");
    }

    statusEl.textContent = "Consultando directivas internas y antecedentes...";
    const directivas = prepararDirectivasParaAnalisis(
      directivasParaIA(state.directivas.length ? state.directivas : await listarDirectivas(supabase))
    );
    const antecedentes = buscarAntecedentes(caso, state.casos);
    const datosBase = {
      investigadoCompleto: nombreInvestigadoVisible(caso, true),
      codigoInfraccion: normalizarCodigoInfraccion(caso.codigo_infraccion),
      infraccionTexto: infraccion?.infraccion || "",
      sancionTexto: infraccion?.sancion || "",
      descripcionHecho: caso.descripcion_hecho || "",
      tercios: opciones.map((o) => ({ value: o.value, label: o.label, extremo: o.extremo })),
    };

    const bloques = dividirDescargoEnBloques(textoDescargo);
    let textoParaAnalisis = textoDescargo;
    if (bloques.length > 1) {
      const resumenes = [];
      for (let indice = 0; indice < bloques.length; indice += 1) {
        statusEl.textContent = `Leyendo el descargo: parte ${indice + 1} de ${bloques.length}...`;
        const resultadoBloque = await invocarAnalisisDescargoIA({
          ...datosBase,
          modo: "resumir_bloque",
          textoDescargo: bloques[indice],
          antecedentes: [],
          directivas: [],
        });
        const resumen = String(resultadoBloque.resumen_descargo || "").trim();
        if (resumen) resumenes.push(`Parte ${indice + 1}: ${resumen}`);
      }
      if (!resumenes.length) throw new Error("No se pudo obtener un resumen de las partes del descargo.");
      textoParaAnalisis = `El siguiente es un resumen completo por partes de un descargo extenso (${bloques.length} partes). Valore todas las partes como un solo descargo:\n\n${resumenes.join("\n\n")}`;
    }

    statusEl.textContent = "Analizando el descargo con IA...";
    const data = await invocarAnalisisDescargoIA({
      ...datosBase,
      antecedentes,
      textoDescargo: textoParaAnalisis,
      directivas,
    });
    if (data?.resumen_descargo && !esResumenDescargoInsuficiente(data.resumen_descargo)) {
      $("sSancionDescargo").value = data.resumen_descargo;
    } else {
      throw new Error("No se pudo obtener un resumen útil del descargo. Revise el archivo o redacte un resumen de los puntos relevantes y argumentos de defensa antes de generar la orden.");
    }
    if (data?.analisis_texto) {
      $("sSancionAnalisis").value = data.analisis_texto;
      $("sSancionAnalisis").dataset.autofilled = "false";
    }
    if (data?.tercio_value) {
      const radio = [...document.querySelectorAll('input[name="sancionTercio"]')].find((r) => r.value === data.tercio_value);
      if (radio) radio.checked = true;
    }
    guardarBorradorSancion(caso.id);
    statusEl.textContent = "Listo — la IA evaluó el descargo y eligió el tercio. Revise antes de guardar.";
  } catch (err) {
    console.error(err);
    statusEl.classList.add("hidden");
    errEl.textContent = "No se pudo analizar con IA: " + await detalleErrorAnalisisIA(err);
    errEl.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.classList.remove("is-busy");
  }
}

function componentesEsperadosExpediente(caso) {
  return [
    { clave: "imputacion", etiqueta: "Inicio de Imputación firmado", yaConsta: false },
    { clave: "notificacion", etiqueta: "Constancia de notificación o entrega", yaConsta: false },
    { clave: "descargo_o_acta", etiqueta: caso.archivo_descargo_path ? "Descargo firmado" : "Acta de no descargo firmada", yaConsta: Boolean(caso.archivo_descargo_path) },
    { clave: "orden", etiqueta: "Orden de sanción firmada", yaConsta: false },
    { clave: "cargo", etiqueta: "Cargo de notificación de la Orden firmado", yaConsta: false },
  ];
}

async function verificarNotificacionOrdenIA(caso) {
  const file = $("fOrdenNotifArchivo").files[0];
  const statusEl = $("ordenNotifIAStatus");
  if (!file) {
    statusEl.textContent = "Seleccione primero el PDF del expediente firmado.";
    statusEl.classList.remove("hidden");
    return;
  }
  const btn = $("btnVerificarNotifIA");
  ocuparBoton(btn, true, "Verificando...");
  statusEl.classList.remove("hidden");
  statusEl.textContent = "Leyendo el PDF del expediente...";
  try {
    const textoDocumento = await extractPdfText(file, (mensaje) => { statusEl.textContent = mensaje; });
    if (!textoDocumento.trim()) throw new Error("No se pudo leer texto del PDF. Use un PDF con texto seleccionable o una copia escaneada legible.");
    statusEl.textContent = "Comprobando los documentos del legajo con IA...";
    const infraccion = getInfraccion(caso.codigo_infraccion);
    const sancionImpuesta = caso.sancion_tercio_label === "amonestacion" ? "amonestación" : `${caso.sancion_tercio_label || ""} días de Sanción Simple`.trim();
    const { data, error } = await invocarFuncion("revisar-documento-ia", {
      body: {
        tipo: "expediente_completo",
        investigadoCompleto: nombreInvestigadoVisible(caso, true),
        codigoInfraccion: normalizarCodigoInfraccion(caso.codigo_infraccion),
        sancionImpuesta,
        componentesEsperados: componentesEsperadosExpediente(caso),
        textoDocumento,
      },
    });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    if (data?.fecha_detectada) $("fOrdenNotifFecha").value = data.fecha_detectada;
    const presentes = (data?.presentes || []).join(" · ");
    const faltantes = (data?.faltantes || []).join(" · ");
    const observaciones = (data?.observaciones || []).join(" · ");
    statusEl.innerHTML = data?.consistente
      ? `<strong>✓ Legajo completo según la revisión automática.</strong>${presentes ? `<br><span class="muted">Documentos identificados: ${escapeHtml(presentes)}.</span>` : ""}${observaciones ? `<br><span class="muted">${escapeHtml(observaciones)}</span>` : ""}`
      : `<strong>⚠ Revise antes de guardar.</strong>${faltantes ? `<br>Faltaría verificar: ${escapeHtml(faltantes)}.` : ""}${observaciones ? `<br><span class="muted">${escapeHtml(observaciones)}</span>` : ""}`;
  } catch (err) {
    console.error(err);
    statusEl.textContent = "No se pudo verificar con IA: " + (err.message || err);
  } finally {
    ocuparBoton(btn, false);
  }
}

async function submitNotificacionOrden(e, caso) {
  e.preventDefault();
  const errEl = $("ordenNotifError");
  errEl.classList.add("hidden");
  const file = $("fOrdenNotifArchivo").files[0];
  const fecha = $("fOrdenNotifFecha").value;
  if (!file || !fecha) return;

  const boton = e.target.querySelector("button[type=submit]");
  ocuparBoton(boton, true, "Registrando...");
  try {
    const path = `${caso.id}/expediente_firmado_${Date.now()}_${file.name}`;
    const { error: upErr } = await supabase.storage.from("casos-imputacion-pnp").upload(path, file);
    if (upErr) throw new Error("Error al subir el expediente: " + upErr.message);

    const { error } = await supabase.from("casos").update({
      orden_notificada_at: `${fecha}T12:00:00.000Z`,
      archivo_orden_notificacion_path: path,
      archivo_orden_notificacion_nombre: file.name,
    }).eq("id", caso.id);
    if (error) throw new Error("Error al registrar el expediente: " + error.message);
    openCasoDetail(caso.id);
  } catch (error) {
    errEl.textContent = error.message || error;
    errEl.classList.remove("hidden");
  } finally {
    ocuparBoton(boton, false);
  }
}

async function submitSancion(e, caso) {
  e.preventDefault();
  const errEl = $("sancionError");
  errEl.classList.add("hidden");
  const tercioValue = document.querySelector('input[name="sancionTercio"]:checked')?.value;
  const analisisTexto = $("sSancionAnalisis").value.trim();
  const descargoTexto = $("sSancionDescargo").value.trim();

  const revision = revisionOrdenSancion(caso, { tercioValue, analisisTexto, descargoTexto });
  if (revision.estado !== "ok") {
    errEl.textContent = revision.mensajes.join(" ");
    errEl.classList.remove("hidden");
    renderRevisionExpediente(caso);
    return;
  }

  const submitBtn = e.target.querySelector("button[type=submit]");
  const textoOriginal = submitBtn.textContent;
  submitBtn.disabled = true;
  submitBtn.classList.add("is-busy");
  submitBtn.textContent = "Generando...";
  try {
    const blob = await renderizarOrdenSancionDocx(caso, state.efectivos, { tercioValue, analisisTexto, descargoTexto });
    const nombreArchivo = nombreArchivoDocumento("ORDEN DE SANCION", caso);
    saveAs(blob, nombreArchivo);
    registrarVersionDocumento(caso.id, "orden_sancion", blob, nombreArchivo);
    const { data: actualizado, error } = await supabase.from("casos").update({
      sancion_generada_at: new Date().toISOString(),
      sancion_tercio_label: tercioValue,
      sancion_analisis_texto: analisisTexto,
      sancion_descargo_texto: descargoTexto,
    }).eq("id", caso.id).select("id, oficial_constato_cip").single();
    if (error) { errEl.textContent = "Se generó el documento, pero no se pudo guardar la decisión: " + error.message; errEl.classList.remove("hidden"); return; }
    if (actualizado?.oficial_constato_cip) void enviarAlertaSancionPendiente(actualizado.id);
    eliminarBorradorSancion(caso.id);
    openCasoDetail(caso.id);
  } catch (err) {
    console.error(err);
    errEl.textContent = err.message || "No se pudo generar la Orden de Sanción.";
    errEl.classList.remove("hidden");
  } finally {
    submitBtn.disabled = false;
    submitBtn.classList.remove("is-busy");
    submitBtn.textContent = textoOriginal;
  }
}

async function reservarCorrelativoArchivoProcedimiento(casoId) {
  const { data, error } = await supabase.rpc("reservar_correlativo_archivo_procedimiento", {
    p_caso_id: casoId,
    p_anio: Number(hoyLima().slice(0, 4)),
  });
  if (error) {
    throw new Error(tipoFalloBusqueda(error) === "sin_funcion"
      ? "El Archivo del Procedimiento aún no está activado en el servidor: falta ejecutar archivo_procedimiento.sql en Supabase."
      : "No se pudo asignar el número correlativo: " + error.message);
  }
  const registro = Array.isArray(data) ? data[0] : data;
  const correlativo = Number(registro?.correlativo);
  const resolucionNumero = String(registro?.resolucion_numero || "").trim();
  if (!Number.isInteger(correlativo) || correlativo < 1 || !resolucionNumero) {
    throw new Error("Supabase no devolvió un número correlativo válido.");
  }
  return { correlativo, resolucionNumero };
}

async function submitArchivoProcedimiento(e, caso) {
  e.preventDefault();
  const errorEl = $("archivoProcedimientoError");
  errorEl.classList.add("hidden");
  const motivoTexto = $("apMotivo").value.trim();
  if (!motivoTexto) {
    errorEl.textContent = "Escriba el motivo del archivo.";
    errorEl.classList.remove("hidden");
    return;
  }
  if (!confirm("¿Confirmar el Archivo del Procedimiento? Se asignará un número único, el caso quedará cerrado sin sanción y ya no podrá generar una Orden de Sanción.")) return;
  const boton = e.target.querySelector("button[type=submit]");
  ocuparBoton(boton, true, "Asignando número...");
  try {
    const { correlativo, resolucionNumero } = await reservarCorrelativoArchivoProcedimiento(caso.id);
    ocuparBoton(boton, true, "Generando...");
    const blob = await renderizarArchivoProcedimientoDocx(caso, state.efectivos, { resolucionNumero, motivoTexto });
    const nombre = nombreArchivoDocumento(`ARCHIVO DEL PROCEDIMIENTO ${String(correlativo).padStart(3, "0")}`, caso);
    saveAs(blob, nombre);
    await registrarVersionDocumento(caso.id, "archivo_procedimiento", blob, nombre);
    const { error } = await supabase.from("casos").update({
      archivo_procedimiento_generado_at: new Date().toISOString(),
      archivo_procedimiento_motivo: motivoTexto,
    }).eq("id", caso.id);
    if (error) throw new Error("El documento se descargó, pero no se pudo registrar el archivo: " + error.message);
    await loadCasos();
    await openCasoDetail(caso.id);
  } catch (error) {
    console.error(error);
    errorEl.textContent = error.message || "No se pudo generar el Archivo del Procedimiento.";
    errorEl.classList.remove("hidden");
  } finally {
    ocuparBoton(boton, false);
  }
}
// ---------- Oficio de remisión ----------
// Se hace con el expediente firmado ya registrado. Casi todo sale de lo
// registrado en el caso; solo dos cosas se confirman a mano: el jefe de la
// DIVOPUS, que cambia cada tanto, y el comisario que firma. Ambos quedan
// recordados en este equipo y la pantalla dice desde cuándo, para notar
// cuándo cambiaron.
const MEMORIA_OFICIO = "pnp-ventanilla:oficio:firmantes:v1";
let casoDelOficio = null;
let generandoOficio = false;

function firmantesRecordados() {
  try {
    const previo = JSON.parse(localStorage.getItem(MEMORIA_OFICIO) || "null");
    return previo && typeof previo === "object" ? previo : {};
  } catch (_) {
    return {};
  }
}

function recordarFirmantes(datos) {
  try { localStorage.setItem(MEMORIA_OFICIO, JSON.stringify({ ...datos, confirmado: hoyLima() })); } catch (_) { /* sin memoria, se escriben cada vez */ }
}

// Quien IMPUSO la sanción es el oficial que constató y firmó la Orden; quien
// FIRMA el oficio es el comisario. Pueden ser personas distintas.
function oficialQueSanciono(caso) {
  const oficial = buscarOficialConstato(caso?.oficial_constato, state.efectivos || []);
  if (!oficial) return {};
  const grado = String(oficial.grado || "").replace(/\bPNP\b/gi, "").trim();
  const { apellidos, nombres } = splitApellidosNombres(oficial.apellidos_nombres);
  return { grado, nombre: nombreCompletoVisible(apellidos, nombres) };
}

function quienRedactaOficio() {
  const yo = (state.efectivos || []).find((e) => String(e.cip || "") === String(state.cip || ""));
  return yo?.apellidos_nombres || "";
}

// Lo que trae el expediente según lo registrado: descargo o acta, la
// imputación notificada y el cargo de la Orden.
function piezasDelCaso(caso) {
  return {
    descargo: Boolean(caso.fecha_descargo),
    acta_no_descargo: !caso.fecha_descargo,
    notificacion_firmada: Boolean(caso.orden_notificada_at),
  };
}

function datosDelOficioEnPantalla() {
  return datosDelOficio({
    nota: { ...casoDelOficio, ...sancionDelCaso(casoDelOficio) },
    piezas: piezasDelCaso(casoDelOficio),
    jefe: { grado: $("ofJefeGrado").value.trim(), nombre: $("ofJefeNombre").value.trim(), cargo: $("ofJefeCargo").value.trim() },
    comisario: {
      grado: $("ofComisarioGrado").value.trim(), nombre: $("ofComisarioNombre").value.trim(),
      oa: $("ofComisarioOa").value.trim(), cargo: $("ofComisarioCargo").value.trim(),
    },
    sanciona: oficialQueSanciono(casoDelOficio),
    numeroOficio: normalizarNumeroOficio($("ofNumero").value) || $("ofNumero").value.trim(),
    fecha: hoyLima(),
    redactadoPor: quienRedactaOficio(),
  });
}

function refrescarResumenOficio() {
  if (!casoDelOficio) return;
  const datos = datosDelOficioEnPantalla();
  const falta = faltaParaElOficio(datos);
  if ($("ofNumero").value.trim() && !normalizarNumeroOficio($("ofNumero").value)) falta.push("un número de oficio válido (correlativo y año, p. ej. 045-2026)");
  if (!$("ofConfirmarFirmantes").checked) falta.push("confirmar los firmantes actuales");
  $("ofResumen").textContent = falta.length
    ? `Falta ${falta.join(", ")}.`
    : `Se remite: Orden de Sanción con ${datos.sancion}${datos.orden_notificacion}, ${datos.documentos}.`;
  $("btnGenerarOficio").disabled = falta.length > 0;
}

function abrirOficio(caso) {
  if (generandoOficio) return;
  casoDelOficio = caso;
  const previo = firmantesRecordados();
  $("ofCaso").textContent = `Expediente de ${nombreInvestigadoVisible(caso, true)} · ${caso.codigo_infraccion || "sin código"}`;
  $("ofNumero").value = caso.oficio_remision_numero || "";
  $("ofJefeGrado").value = previo.jefeGrado || "CORONEL PNP";
  $("ofJefeNombre").value = previo.jefeNombre || "";
  $("ofJefeCargo").value = previo.jefeCargo || "JEFE DE LA DIVOPUS 03 VENTANILLA";
  $("ofComisarioGrado").value = previo.comisarioGrado || "";
  $("ofComisarioNombre").value = previo.comisarioNombre || "";
  $("ofComisarioOa").value = previo.comisarioOa || "";
  $("ofComisarioCargo").value = previo.comisarioCargo || "COMISARIO DE VENTANILLA";
  $("ofConfirmarFirmantes").checked = false;
  $("ofJefeDesde").textContent = previo.confirmado
    ? `Firmantes confirmados por última vez el ${formatDate(previo.confirmado)}. Si cambiaron, corríjalos aquí.`
    : "Todavía no se confirmó ningún firmante: escríbalos y quedarán recordados en este equipo.";
  $("ofError").classList.add("hidden");
  refrescarResumenOficio();
  $("modalOficio").classList.remove("hidden");
}

function cerrarOficio() {
  if (generandoOficio) return;
  $("modalOficio").classList.add("hidden");
  casoDelOficio = null;
}

// Sin oficio_remision.sql la columna no existe: el oficio se genera igual,
// sin guardar ni comprobar el número.
const faltaColumnaOficio = (error) => error?.code === "42703" || error?.code === "PGRST204" || /oficio_remision_numero/.test(String(error?.message || ""));

async function comprobarOficioLibre(casoId, numero) {
  const { data, error } = await supabase.from("casos").select("id").eq("oficio_remision_numero", numero).neq("id", casoId).limit(1);
  if (error) {
    if (faltaColumnaOficio(error)) return false;
    throw new Error("No se pudo comprobar si el número de oficio ya se usó. Reintente.");
  }
  if (data?.length) throw new Error(`El oficio ${numero} ya figura en otro caso. Revise el número.`);
  return true;
}

["ofNumero", "ofJefeGrado", "ofJefeNombre", "ofJefeCargo", "ofComisarioGrado", "ofComisarioNombre", "ofComisarioOa", "ofComisarioCargo"]
  .forEach((id) => $(id)?.addEventListener("input", () => {
    if (id !== "ofNumero") $("ofConfirmarFirmantes").checked = false;
    refrescarResumenOficio();
  }));
$("ofConfirmarFirmantes")?.addEventListener("change", refrescarResumenOficio);
$("btnCerrarModalOficio")?.addEventListener("click", cerrarOficio);
$("btnCancelarOficio")?.addEventListener("click", cerrarOficio);

$("btnGenerarOficio")?.addEventListener("click", async (e) => {
  if (!casoDelOficio) return;
  const btn = e.currentTarget;
  if (btn.disabled || generandoOficio) return;
  const errEl = $("ofError");
  const caso = casoDelOficio;
  const datos = datosDelOficioEnPantalla();
  errEl.classList.add("hidden");
  generandoOficio = true;
  const controles = $("modalOficio").querySelectorAll("input, #btnCancelarOficio, #btnCerrarModalOficio");
  controles.forEach((el) => { el.disabled = true; });
  ocuparBoton(btn, true, "Generando...");
  try {
    const falta = faltaParaElOficio(datos);
    if (!$("ofConfirmarFirmantes").checked) falta.push("confirmar los firmantes actuales");
    if (falta.length) throw new Error(`Falta ${falta.join(", ")}.`);
    const numero = normalizarNumeroOficio(datos.numero_oficio);
    if (!numero) throw new Error("Escriba el número de oficio como correlativo y año, por ejemplo 045-2026.");
    const columnaLista = await comprobarOficioLibre(caso.id, numero);
    const blob = await renderizarOficioRemisionDocx({ ...datos, numero_oficio: numero });
    const nombreArchivo = nombreArchivoDocumento(`OFICIO REMISION ${numero}`, caso);
    saveAs(blob, nombreArchivo);
    await registrarVersionDocumento(caso.id, "oficio_remision", blob, nombreArchivo);
    let aviso = "✓ Oficio generado. Adjúntelo en Recepción junto con la Hoja de Trámite cuando la reciba.";
    if (columnaLista) {
      const { error } = await supabase.from("casos").update({ oficio_remision_numero: numero }).eq("id", caso.id);
      if (error) aviso = `El oficio se generó, pero su número (${numero}) no quedó guardado en el caso: ${error.message}`;
    }
    recordarFirmantes({
      jefeGrado: $("ofJefeGrado").value.trim(), jefeNombre: $("ofJefeNombre").value.trim(), jefeCargo: $("ofJefeCargo").value.trim(),
      comisarioGrado: $("ofComisarioGrado").value.trim(), comisarioNombre: $("ofComisarioNombre").value.trim(),
      comisarioOa: $("ofComisarioOa").value.trim(), comisarioCargo: $("ofComisarioCargo").value.trim(),
    });
    generandoOficio = false;
    cerrarOficio();
    alert(aviso);
    await openCasoDetail(caso.id);
  } catch (err) {
    console.error("No se pudo generar el oficio:", err);
    errEl.textContent = "No se pudo generar el oficio: " + (err.message || err);
    errEl.classList.remove("hidden");
  } finally {
    generandoOficio = false;
    controles.forEach((el) => { el.disabled = false; });
    ocuparBoton(btn, false);
    if (casoDelOficio) refrescarResumenOficio();
  }
});

async function eliminarCaso(id) {
  if (!confirm("¿Eliminar este caso? Esta acción no se puede deshacer.")) return;
  const { error } = await supabase.from("casos").delete().eq("id", id);
  if (error) { alert("No se pudo eliminar: " + error.message); return; }
  showView("view-dashboard");
  loadCasos();
}

// ---------- Roles de servicio (biblioteca por fecha) ----------
async function loadRolesServicio() {
  const { data, error } = await supabase.from("roles_servicio").select("*").order("fecha", { ascending: false });
  if (error) { console.error(error); return; }
  state.rolesServicio = data || [];
  await renderRolesServicioTabla();
}


async function renderRolesServicioTabla() {
  const tbody = $("rolesTableBody");
  if (!tbody) return;
  tbody.innerHTML = "";
  $("rolesEmpty").classList.toggle("hidden", state.rolesServicio.length > 0);
  for (const rol of state.rolesServicio) {
    const enlace = await fileLinkHtml("casos-imputacion-pnp", rol.archivo_path, rol.archivo_nombre);
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${formatDate(rol.fecha)}${rol.fecha_fin && rol.fecha_fin !== rol.fecha ? ` a ${formatDate(rol.fecha_fin)}` : ""}</td><td>${enlace}</td><td class="row-actions">${state.role === "admin" ? `<button type="button" class="btn-danger btn-borrar-rol" data-id="${rol.id}" data-path="${escapeHtml(rol.archivo_path)}">Eliminar</button>` : ""}</td>`;
    tbody.appendChild(tr);
  }
  tbody.querySelectorAll(".btn-borrar-rol").forEach((boton) => boton.addEventListener("click", () => eliminarRolServicio(boton.dataset.id, boton.dataset.path)));
}

async function eliminarRolServicio(id, path) {
  if (!confirm("¿Eliminar este rol de servicio?")) return;
  const { error } = await supabase.from("roles_servicio").delete().eq("id", id);
  if (error) { alert("No se pudo eliminar: " + error.message); return; }
  if (path) await supabase.storage.from("casos-imputacion-pnp").remove([path]);
  await loadRolesServicio();
}

// Texto de un rol en PDF armado por la posición de cada fragmento en la hoja
// (ver lib/lectorRol.js). Si el PDF es una imagen escaneada (casi sin texto),
// se usa la lectura general, que pasa por la IA con visión.
async function textoDeRolPdf(archivo, onEstado) {
  try {
    const pdf = await pdfjsLib.getDocument({ data: await archivo.arrayBuffer(), isEvalSupported: false }).promise;
    const paginas = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const contenido = await (await pdf.getPage(i)).getTextContent();
      paginas.push(contenido.items.map((it) => ({ str: it.str, x: it.transform?.[4], y: it.transform?.[5], h: it.height })));
    }
    const texto = textoPorPosicion(paginas);
    if ((texto.match(/[A-Za-zÁÉÍÓÚÑáéíóúñ]/g) || []).length >= 400) return texto;
  } catch (error) {
    console.warn("No se pudo leer el rol por posición:", error);
  }
  return extractPdfText(archivo, onEstado);
}

async function textoDeRolArchivo(archivo, onEstado) {
  const esPdf = archivo.type === "application/pdf" || /\.pdf$/i.test(archivo.name || "");
  return esPdf ? textoDeRolPdf(archivo, onEstado) : extractImagenTextoConOcr(archivo, onEstado);
}

// Texto de un rol ya guardado. Se vuelve a leer el PDF original por posición
// (los roles subidos antes guardaron el texto con los encabezados fuera de
// lugar); si no se puede descargar, se usa el texto guardado.
const textosDeRolesGuardados = new Map();
async function textoDeRolGuardado(rol) {
  const clave = `${rol.id}:${rol.archivo_path}`;
  if (textosDeRolesGuardados.has(clave)) return textosDeRolesGuardados.get(clave);
  let texto = rol.texto_extraido || "";
  if (/\.pdf$/i.test(rol.archivo_path || "")) {
    try {
      const { data: blob, error } = await supabase.storage.from("casos-imputacion-pnp").download(rol.archivo_path);
      if (!error && blob) {
        const releido = await textoDeRolPdf(new File([blob], rol.archivo_nombre || "rol.pdf", { type: "application/pdf" }));
        if (releido.trim()) texto = releido;
      }
    } catch (error) {
      console.warn("No se pudo releer el rol guardado:", error);
    }
  }
  textosDeRolesGuardados.set(clave, texto);
  return texto;
}

// Ubica a la persona en el rol: primero con la lectura directa del formato del
// rol de Ventanilla (exacta, sin costo, no depende del servidor) y, solo si no
// la encuentra, con la IA.
async function ubicarEnRol(texto, { apellidos, nombres }, fecha) {
  const directo = leerPuestoDelRol(texto, { apellidos, nombres });
  if (directo.encontrado) return directo;
  const ia = await extraerPuestoRolIA(texto, `${apellidos || ""} ${nombres || ""}`.trim(), fecha);
  return { ...ia, fecha_rol_inicio: ia?.fecha_rol_inicio || directo.fecha_rol_inicio, fecha_rol_fin: ia?.fecha_rol_fin || directo.fecha_rol_fin };
}

async function extraerPuestoRolIA(texto, persona, fecha) {
  const { data, error } = await invocarFuncion("extraer-puesto-rol", { body: { texto, persona, fecha } });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data;
}

// ---------- Puesto según el rol de servicio (formulario de nuevo caso) ----------
// Una sola búsqueda para todos los caminos: escribir los apellidos, usar
// «Buscar» por CIP/DNI, cambiar la fecha o adjuntar el rol. Antes solo se
// buscaba al salir de los campos de apellidos/nombres o al cambiar la fecha:
// si la persona se llenaba con «Buscar» (lo habitual), nunca se consultaba el
// rol y el puesto quedaba vacío sin aviso.
let busquedaRol = { clave: "", promesa: null };

// El rol guardado para la fecha; si no está en memoria (otro usuario lo subió
// después de que esta sesión cargó la lista), se vuelve a consultar una vez.
async function rolGuardadoParaFechaActualizado(fecha) {
  let rol = rolParaFecha(state.rolesServicio, fecha);
  if (!rol) {
    await loadRolesServicio();
    rol = rolParaFecha(state.rolesServicio, fecha);
  }
  return rol;
}

function personaDelFormulario() {
  return `${$("fApellidos")?.value.trim() || ""} ${$("fNombres")?.value.trim() || ""}`.trim();
}

function mostrarEstadoRol(texto) {
  const estado = $("rolAutoStatus");
  estado.textContent = texto;
  estado.classList.toggle("hidden", !texto);
}

// Pone el puesto encontrado. No pisa lo que el usuario escribió a mano.
function aplicarResultadoRolFormulario({ puesto, mensaje }) {
  const campo = $("fPuestoRol");
  const escritoAMano = campo.value.trim() && campo.dataset.auto !== "true";
  if (puesto && !escritoAMano) { campo.value = puesto; campo.dataset.auto = "true"; }
  else if (!puesto && campo.dataset.auto === "true") { campo.value = ""; delete campo.dataset.auto; }
  mostrarEstadoRol(escritoAMano && puesto && puesto !== campo.value.trim()
    ? `${mensaje} (Se conservó el puesto que usted escribió.)`
    : mensaje);
}

// Devuelve el puesto hallado (o null). Si ya se buscó con los mismos datos,
// reutiliza esa búsqueda.
function buscarPuestoEnRol() {
  const fecha = $("fFechaHecho")?.value;
  const persona = personaDelFormulario();
  const archivo = $("fArchivoRol")?.files[0] || null;
  if (!fecha || !persona) {
    if (archivo) mostrarEstadoRol("Complete la fecha del hecho y los apellidos y nombres: el rol se analizará en cuanto estén.");
    return Promise.resolve(null);
  }
  const clave = `${fecha}|${normalizarBusqueda(persona)}|${archivo ? `${archivo.name}:${archivo.size}` : "guardado"}`;
  if (busquedaRol.clave === clave && busquedaRol.promesa) return busquedaRol.promesa;
  const vigente = () => busquedaRol.clave === clave;
  const promesa = (async () => {
    try {
      let texto = "";
      if (archivo) {
        mostrarEstadoRol("Leyendo el rol adjunto...");
        texto = await textoDeRolArchivo(archivo, (m) => { if (vigente()) mostrarEstadoRol(m); });
      } else {
        const rol = await rolGuardadoParaFechaActualizado(fecha);
        if (!vigente()) return null;
        if (!rol) {
          mostrarEstadoRol(`No hay rol de servicio guardado para el ${formatDate(fecha)}. Pida que lo suban en la pestaña «Roles» o adjunte aquí el de ese día.`);
          return null;
        }
        mostrarEstadoRol(`Leyendo el rol del ${formatDate(rol.fecha)}...`);
        texto = await textoDeRolGuardado(rol);
        if (!vigente()) return null;
        if (!texto.trim()) {
          mostrarEstadoRol(`El rol guardado del ${formatDate(rol.fecha)} no tiene texto legible. Adjúntelo aquí o escriba el puesto a mano.`);
          return null;
        }
      }
      if (!vigente()) return null;
      mostrarEstadoRol(`Buscando a ${persona} en el rol con IA...`);
      const resultado = interpretarResultadoRol(await ubicarEnRol(texto, { apellidos: $("fApellidos").value.trim(), nombres: $("fNombres").value.trim() }, fecha), fecha);
      if (!vigente()) return null;
      aplicarResultadoRolFormulario(resultado);
      return resultado.puesto;
    } catch (error) {
      console.error(error);
      if (vigente()) {
        mostrarEstadoRol("No se pudo consultar el rol: " + (error.message || error) + ". Escriba el puesto a mano.");
        busquedaRol = { clave: "", promesa: null }; // se reintentará
      }
      return null;
    }
  })();
  busquedaRol = { clave, promesa };
  return promesa;
}

function reiniciarBusquedaRol() {
  busquedaRol = { clave: "", promesa: null };
  delete $("fPuestoRol").dataset.auto;
  mostrarEstadoRol("");
}

$("fArchivoRol")?.addEventListener("change", () => { void buscarPuestoEnRol(); });
$("fFechaHecho")?.addEventListener("change", () => { void buscarPuestoEnRol(); });
$("fApellidos")?.addEventListener("blur", () => { void buscarPuestoEnRol(); });
$("fNombres")?.addEventListener("blur", () => { void buscarPuestoEnRol(); });
$("fPuestoRol")?.addEventListener("input", () => { delete $("fPuestoRol").dataset.auto; });

// En el detalle de un caso ya creado: busca el puesto en el rol guardado de la
// fecha del hecho y lo deja en el campo para revisarlo y guardarlo.
async function buscarPuestoRolEnDetalle(caso, boton) {
  const msgEl = $("puestoRolMsg");
  msgEl.classList.remove("hidden", "error");
  msgEl.classList.add("muted");
  ocuparBoton(boton, true, "Buscando...");
  try {
    const rol = await rolGuardadoParaFechaActualizado(caso.fecha_hecho);
    if (!rol) { msgEl.textContent = `No hay rol de servicio guardado para el ${formatDate(caso.fecha_hecho)}. Súbalo en la pestaña «Roles».`; return; }
    const textoRol = await textoDeRolGuardado(rol);
    if (!textoRol.trim()) { msgEl.textContent = `El rol del ${formatDate(rol.fecha)} no tiene texto legible. Vuelva a subirlo en «Roles».`; return; }
    const { puesto, mensaje } = interpretarResultadoRol(await ubicarEnRol(textoRol, { apellidos: caso.apellidos, nombres: caso.nombres }, caso.fecha_hecho), caso.fecha_hecho);
    if (puesto) $("fPuestoRolEdit").value = puesto;
    msgEl.textContent = puesto ? `${mensaje.replace(" Verifíquelo antes de guardar.", "")} Verifíquelo y presione «Guardar» para registrarlo.` : mensaje;
  } catch (error) {
    console.error(error);
    msgEl.textContent = "No se pudo consultar el rol: " + (error.message || error);
  } finally {
    ocuparBoton(boton, false);
  }
}

$("rolForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fecha = $("rolFecha").value;
  const file = $("rolArchivo").files[0];
  const errorEl = $("rolFormError");
  const status = $("rolFormStatus");
  errorEl.classList.add("hidden");
  if (!fecha || !file) { errorEl.textContent = "Elija la fecha y el archivo del rol."; errorEl.classList.remove("hidden"); return; }
  const boton = e.target.querySelector("button[type=submit]");
  ocuparBoton(boton, true, "Subiendo...");
  status.classList.remove("hidden");
  try {
    const texto = await textoDeRolArchivo(file, (m) => { status.textContent = m; });
    let fechaFin = null;
    let avisoFecha = "";
    try {
      // El periodo se lee del encabezado del rol; la IA solo si no se reconoce.
      const periodo = periodoDelRol(texto);
      const meta = periodo.inicio ? { fecha_rol_inicio: periodo.inicio, fecha_rol_fin: periodo.fin } : await extraerPuestoRolIA(texto, "(verificación de fecha)", fecha);
      fechaFin = meta?.fecha_rol_fin || null;
      if (meta?.fecha_rol_inicio && meta.fecha_rol_inicio !== fecha) {
        avisoFecha = ` ⚠ El encabezado del rol dice ${formatDate(meta.fecha_rol_inicio)}, pero se guardó con la fecha elegida (${formatDate(fecha)}). Si no coincide, elimínelo y súbalo con la fecha correcta.`;
      }
    } catch (_) { /* el rol se guarda aun si falla la lectura IA */ }
    const path = `roles_servicio/${fecha}_${Date.now()}_${segmentoRuta(file.name, "rol.pdf")}`;
    const { error: uploadError } = await supabase.storage.from("casos-imputacion-pnp").upload(path, file);
    if (uploadError) throw uploadError;
    const { error } = await supabase.from("roles_servicio").upsert({ fecha, fecha_fin: fechaFin, archivo_path: path, archivo_nombre: file.name, texto_extraido: texto, subido_por: state.session.user.id, updated_at: new Date().toISOString() }, { onConflict: "fecha" });
    if (error) throw error;
    e.target.reset(); status.textContent = `✓ Rol guardado.${avisoFecha}`; await loadRolesServicio();
  } catch (error) { console.error(error); errorEl.textContent = "No se pudo subir el rol: " + (error.message || error); errorEl.classList.remove("hidden"); }
  finally { ocuparBoton(boton, false); }
});
// ---------- Efectivos ----------
async function loadEfectivos() {
  const { data, error } = await supabase
    .from("efectivos")
    .select("*")
    .order("apellidos_nombres", { ascending: true });
  if (error) { console.error(error); return; }
  state.efectivos = data || [];
  renderEfectivosTable(state.efectivos);
}

function renderEfectivosTable(list) {
  const tbody = $("efectivosTableBody");
  tbody.innerHTML = "";
  $("efectivosEmpty").classList.toggle("hidden", list.length > 0);
  for (const ef of list) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(ef.grado || "")}</td>
      <td>${escapeHtml(ef.apellidos_nombres || "")}</td>
      <td>${escapeHtml(ef.cip || "")}</td>
      <td>${escapeHtml(ef.dni || "")}</td>
    `;
    tbody.appendChild(tr);
  }
}

$("searchEfectivos").addEventListener("input", (e) => {
  const q = e.target.value.toLowerCase();
  const filtered = state.efectivos.filter((ef) =>
    [ef.cip, ef.dni, ef.apellidos_nombres, ef.grado].filter(Boolean).join(" ").toLowerCase().includes(q)
  );
  renderEfectivosTable(filtered);
});

$("btnNuevoEfectivo").addEventListener("click", () => {
  $("efectivoForm").reset();
  $("efectivoFormError").classList.add("hidden");
  $("modalNuevoEfectivo").classList.remove("hidden");
});
$("btnCerrarModalEfectivo").addEventListener("click", () => $("modalNuevoEfectivo").classList.add("hidden"));
$("btnCancelarEfectivo").addEventListener("click", () => $("modalNuevoEfectivo").classList.add("hidden"));

$("efectivoForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("efectivoFormError");
  errEl.classList.add("hidden");
  const submitBtn = e.target.querySelector("button[type=submit]");
  ocuparBoton(submitBtn, true, "Guardando...");
  try {
    const { error } = await supabase.from("efectivos").insert({
      grado: $("efGrado").value.trim(), cip: $("efCip").value.trim(),
      dni: $("efDni").value.trim(), apellidos_nombres: $("efApellidosNombres").value.trim(),
    });
    if (error) { errEl.textContent = "Error: " + error.message; errEl.classList.remove("hidden"); return; }
    $("modalNuevoEfectivo").classList.add("hidden");
    await loadEfectivos();
  } finally {
    ocuparBoton(submitBtn, false);
  }
});

// ---------- Nuevo caso modal ----------
function abrirModalNuevoCaso() {
  $("casoForm").reset();
  state.efectivoBuscado = null;
  $("fUnidad").value = "DIVOPUS 3-CPNP VENTANILLA.";
  $("fOficialCargo").value = "OFICIAL DE PERMANENCIA";
  $("lookupResult").classList.add("hidden");
  $("casoFormError").classList.add("hidden");
  $("infraccionPreview").classList.add("hidden");
  $("hechoIAStatus").classList.add("hidden");
  $("codigoIASugerencia").classList.add("hidden");
  reiniciarBusquedaRol();
  actualizarBotonRedactarIA();
  // Quien crea el caso normalmente ES el oficial que constató -- se
  // autocompleta con sus propios datos (buscados por su CIP de sesión), sin
  // impedir que lo edite si en realidad está cargando el caso de otro.
  const yoMismo = state.cip ? state.efectivos.find((ef) => ef.cip === state.cip) : null;
  $("fOficialConstato").value = yoMismo ? `${yoMismo.grado || ""} ${yoMismo.apellidos_nombres || ""}`.replace(/\s+/g, " ").trim() : "";
  $("modalNuevoCaso").classList.remove("hidden");
}

$("btnNuevoCaso").addEventListener("click", abrirModalNuevoCaso);
$("btnCrearPrimerCaso")?.addEventListener("click", abrirModalNuevoCaso);
$("btnCerrarModal").addEventListener("click", closeModal);
$("btnCancelarCaso").addEventListener("click", closeModal);
function closeModal() { $("modalNuevoCaso").classList.add("hidden"); }

// Separa "apellidos_nombres" en sus dos partes. Si trae coma (formato de los
// oficiales, p.ej. "ROJAS VEGA,CARLOS ALBERTO") corta ahí; si no (la
// mayoría de suboficiales, p.ej. "TORRES SALAS LUIS ENRIQUE") asume que
// las primeras 1-2 palabras son los apellidos.
function splitApellidosNombres(full) {
  const txt = (full || "").replace(/\s*\([^)]*\)\s*$/, "").trim();
  if (txt.includes(",")) {
    const [ap, no] = txt.split(",");
    return { apellidos: ap.trim(), nombres: (no || "").trim() };
  }
  const words = txt.split(/\s+/).filter(Boolean);
  if (words.length <= 2) return { apellidos: txt, nombres: "" };
  return { apellidos: words.slice(0, 2).join(" "), nombres: words.slice(2).join(" ") };
}

$("btnBuscarEfectivo").addEventListener("click", async () => {
  const q = $("lookupCipDni").value.trim();
  const resultEl = $("lookupResult");
  if (!q) return;
  // 1.º en la lista ya cargada: el administrador tiene el padrón completo.
  let found = state.efectivos.find((ef) => ef.cip === q || ef.dni === q);
  let fallo = null;
  // 2.º un oficial solo recibe su propia ficha y la de los investigados de sus
  // casos (el padrón completo trae el DNI de todo el personal), así que antes
  // decía "no se encontró" para cualquiera que no fuera él mismo. Si no está en
  // la lista se consulta al servidor por ese CIP/DNI EXACTO (una sola persona).
  // El administrador no lo necesita: su lista YA es el padrón completo, y si ahí
  // no está, de verdad no existe.
  if (!found && state.role !== "admin") {
    const btn = $("btnBuscarEfectivo");
    ocuparBoton(btn, true, "Buscando...");
    try {
      const { data, error } = await supabase.rpc("buscar_efectivo", { p_q: q });
      if (error) { console.warn("buscar_efectivo:", error.message); fallo = tipoFalloBusqueda(error); }
      else found = Array.isArray(data) ? data[0] : data;
    } catch (err) {
      console.warn("buscar_efectivo:", err);
      fallo = "error";
    } finally {
      ocuparBoton(btn, false);
    }
  }
  if (!found) {
    state.efectivoBuscado = null;
    resultEl.textContent = fallo === "sin_funcion"
      ? "La búsqueda de efectivos todavía no está activada en el servidor. Avise al administrador: falta ejecutar busqueda_efectivos_oficiales.sql en Supabase."
      : fallo
        ? "No se pudo consultar el padrón en este momento. Intente de nuevo o avise al administrador."
        : "No se encontró ningún efectivo con ese CIP/DNI.";
    resultEl.classList.remove("hidden");
    return;
  }
  state.efectivoBuscado = found;
  $("fGrado").value = found.grado || "";
  // La mayoría de los efectivos NO tienen coma en apellidos_nombres (solo los
  // oficiales, p.ej. "ROJAS VEGA,CARLOS ALBERTO") -- para el resto (p.ej.
  // "TORRES SALAS LUIS ENRIQUE") hay que asumir que las primeras 1-2
  // palabras son los apellidos, igual que ya hace el resto de la app.
  const { apellidos, nombres } = splitApellidosNombres(found.apellidos_nombres);
  $("fApellidos").value = apellidos;
  $("fNombres").value = nombres;
  resultEl.textContent = `Encontrado: ${found.grado || ""} ${found.apellidos_nombres || ""}`;
  resultEl.classList.remove("hidden");
  void buscarPuestoEnRol();
});

$("casoForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("casoFormError");
  errEl.classList.add("hidden");

  const codigo = normalizarCodigoInfraccion($("fCodigoInfraccion").value.trim());
  if (!codigo || !getInfraccion(codigo)) {
    errEl.textContent = "El código de infracción debe ser uno del Anexo I de infracciones Leves (L1 a L117).";
    errEl.classList.remove("hidden");
    return;
  }

  // Si el puesto está vacío, se termina (o se hace) la búsqueda en el rol antes
  // de guardar. Si aparece un puesto, se deja a la vista para verificarlo.
  if (!$("fPuestoRol").value.trim() && $("fFechaHecho").value && personaDelFormulario()) {
    const botonGuardar = e.target.querySelector("button[type=submit]");
    ocuparBoton(botonGuardar, true, "Revisando el rol...");
    let hallado = null;
    try { hallado = await buscarPuestoEnRol(); } finally { ocuparBoton(botonGuardar, false); }
    if (hallado) {
      errEl.textContent = `Se encontró el puesto en el rol de servicio: ${hallado}. Verifíquelo y presione «Guardar caso» de nuevo.`;
      errEl.classList.remove("hidden");
      $("fPuestoRol").scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
  }

  const oficialConstatoTexto = $("fOficialConstato").value.trim();
  const payload = {
    grado: $("fGrado").value.trim(),
    apellidos: $("fApellidos").value.trim(),
    nombres: $("fNombres").value.trim(),
    codigo_infraccion: codigo,
    fecha_hecho: $("fFechaHecho").value,
    descripcion_hecho: $("fDescripcionHecho").value.trim(),
    unidad_investigado: $("fUnidad").value.trim(),
    oficial_constato: oficialConstatoTexto,
    oficial_cargo: $("fOficialCargo").value.trim(),
    // Igual que en moral-y-disciplina: la política de RLS usa este CIP para
    // decidir qué casos puede ver cada oficial, no solo el admin.
    oficial_constato_cip: buscarOficialConstato(oficialConstatoTexto, state.efectivos)?.cip || null,
    // Un oficial no tiene al investigado en `state.efectivos`: si lo halló con
    // "Buscar por CIP o DNI", se toma el CIP de esa búsqueda (si el nombre sigue
    // siendo el suyo). Sin este dato las alertas y los documentos del caso fallan.
    investigado_cip: buscarInvestigado($("fApellidos").value.trim(), $("fNombres").value.trim(), state.efectivos)?.cip
      || cipDelEfectivoBuscado($("fApellidos").value.trim(), $("fNombres").value.trim(), state.efectivoBuscado)
      || null,
    puesto_rol: $("fPuestoRol")?.value.trim() || null,
  };

  const submitBtn = e.target.querySelector("button[type=submit]");
  ocuparBoton(submitBtn, true, "Guardando...");
  try {
    const { data: inserted, error } = await supabase.from("casos").insert(payload).select().single();
  if (error) { errEl.textContent = "Error: " + error.message; errEl.classList.remove("hidden"); return; }

  const file = $("fArchivoSustento").files[0];
  if (file && inserted) {
    const path = `${inserted.id}/sustento_${Date.now()}_${file.name}`;
    const { error: upErr } = await supabase.storage.from("casos-imputacion-pnp").upload(path, file);
    if (!upErr) {
      await supabase.from("casos").update({
        archivo_sustento_path: path, archivo_sustento_nombre: file.name,
      }).eq("id", inserted.id);
    }
  }

    closeModal();
    await loadCasos();
  } finally {
    ocuparBoton(submitBtn, false);
  }
});

// ---------- Cumplimiento: políticas y firma electrónica simple ----------
function fechaHoraFirma(valor) {
  if (!valor) return "";
  return new Intl.DateTimeFormat("es-PE", { dateStyle: "medium", timeStyle: "short", timeZone: "America/Lima" }).format(new Date(valor));
}

async function loadCumplimientoView() {
  try {
    [state.cumplimientoDocs, state.cumplimientoFirmas] = await Promise.all([
      listarDocumentosInstitucionales(supabase), listarFirmasDocumentos(supabase),
    ]);
  } catch (error) {
    console.error(error);
    state.cumplimientoDocs = []; state.cumplimientoFirmas = [];
  }
  renderCumplimientoLista();
}

function renderCumplimientoLista() {
  const contenedor = $("cumplimientoLista");
  if (!contenedor) return;
  const esAdmin = state.role === "admin";
  const miId = state.session?.user?.id;
  $("cumplimientoEmpty").classList.toggle("hidden", state.cumplimientoDocs.length > 0);
  contenedor.innerHTML = state.cumplimientoDocs.map((doc) => {
    const firmas = state.cumplimientoFirmas.filter((f) => f.documento_id === doc.id);
    const vigentes = firmas.filter((f) => f.documento_version === doc.version);
    const miFirma = vigentes.find((f) => f.firmante_id === miId);
    return `<article class="directiva-card cumplimiento-card" data-id="${doc.id}">
      <div class="directiva-card-header"><h3>${escapeHtml(doc.titulo)}</h3><span class="pill ${miFirma ? "pill-yes" : "pill-warning"}">${miFirma ? "Firmado por usted" : "Pendiente de firma"}</span></div>
      <div class="directiva-contenido">${escapeHtml(doc.contenido)}</div>
      <p class="muted small">Versión ${doc.version} · ${vigentes.length} firma(s) vigente(s)${firmas.length > vigentes.length ? ` · ${firmas.length - vigentes.length} de versión anterior` : ""}</p>
      ${vigentes.length ? `<div class="firmas-lista">${vigentes.map((f) => `<div class="firma-item">${iconoSvg("revisar")}<span><strong>${escapeHtml(f.firmante_nombre)}</strong>${f.firmante_grado ? ` — ${escapeHtml(f.firmante_grado)}` : ""} · ${escapeHtml(f.firmante_cargo)}<br><small class="muted">${fechaHoraFirma(f.firmado_at)}</small></span></div>`).join("")}</div>` : ""}
      ${miFirma ? "" : `<form class="firma-form" data-id="${doc.id}" data-version="${doc.version}"><div class="grid-2"><label>Grado<input class="firma-grado" placeholder="Ej. Comandante PNP" /></label><label>Nombre y apellidos<input class="firma-nombre" required placeholder="Ej. Juan PEREZ LOPEZ" /></label></div><label>Cargo<input class="firma-cargo" required placeholder="Ej. Oficial de Permanencia" /></label><p class="firma-error error hidden" role="alert"></p><button type="submit" class="btn-primary">${iconoSvg("revisar", "button-icon")}Firmar constancia</button></form>`}
      ${esAdmin ? `<button type="button" class="btn-secondary btn-editar-cumplimiento">Editar texto y crear nueva versión</button>` : ""}
    </article>`;
  }).join("");
  contenedor.querySelectorAll(".firma-form").forEach((form) => form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorEl = form.querySelector(".firma-error"); errorEl.classList.add("hidden");
    const boton = form.querySelector("button[type=submit]");
    ocuparBoton(boton, true, "Firmando...");
    try {
      await firmarDocumento(supabase, { documentoId: form.dataset.id, version: Number(form.dataset.version), firmanteId: state.session.user.id, grado: form.querySelector(".firma-grado").value.trim(), nombre: form.querySelector(".firma-nombre").value.trim(), cargo: form.querySelector(".firma-cargo").value.trim() });
      await loadCumplimientoView();
    } catch (error) { errorEl.textContent = "No se pudo registrar la firma: " + (error.message || error); errorEl.classList.remove("hidden"); ocuparBoton(boton, false); }
  }));
  contenedor.querySelectorAll(".btn-editar-cumplimiento").forEach((boton) => boton.addEventListener("click", async () => {
    const doc = state.cumplimientoDocs.find((d) => d.id === boton.closest(".cumplimiento-card").dataset.id);
    const contenido = prompt(`Editar política: ${doc.titulo}`, doc.contenido);
    if (contenido === null || !contenido.trim() || contenido.trim() === doc.contenido) return;
    ocuparBoton(boton, true, "Guardando...");
    try { await actualizarContenidoDocumentoInstitucional(supabase, { id: doc.id, contenido: contenido.trim(), version: doc.version, userId: state.session.user.id }); await loadCumplimientoView(); }
    catch (error) { alert("No se pudo actualizar: " + (error.message || error)); ocuparBoton(boton, false); }
  }));
}
// ---------- Historial de actividad ----------
async function loadHistorial() {
  const { data, error } = await supabase
    .from("audit_log")
    .select("*")
    .order("changed_at", { ascending: false })
    .limit(200);
  if (error) { console.error(error); return; }
  renderHistorialTable(data || []);
}

const TIPOS_ERROR = { error: "Programa", promesa: "Programa", aviso: "Mensaje", csp: "Protección" };
async function loadErroresApp() {
  const estado = $("erroresEstado");
  const tbody = $("erroresTableBody");
  if (!estado || !tbody) return;
  const desde = new Date(Date.now() - 7 * 86400000).toISOString();
  const [{ data, error }, { data: perfiles }] = await Promise.all([
    supabase.from("errores_app").select("user_id, tipo, mensaje, origen, ruta, version, veces, ultimo_at")
      .gte("ultimo_at", desde).order("ultimo_at", { ascending: false }).limit(200),
    supabase.from("perfiles").select("id, email"),
  ]);
  tbody.innerHTML = "";
  if (error) {
    $("erroresN").textContent = "";
    estado.textContent = "El registro de errores aún no está activado en Supabase (falta ejecutar registro_de_errores.sql).";
    return;
  }
  const quien = new Map((perfiles || []).map((p) => {
    const cip = /^(\d+)@imputacionpnp\.local$/i.exec(p.email || "")?.[1];
    return [p.id, cip ? `CIP ${cip}` : (p.email || "-")];
  }));
  $("erroresN").textContent = String((data || []).length);
  estado.textContent = (data || []).length ? "" : "Sin errores en los últimos 7 días.";
  for (const e of data || []) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${formatInstante(e.ultimo_at)}</td>
      <td>${escapeHtml(quien.get(e.user_id) || "-")}</td>
      <td><span class="pill pill-inactive">${escapeHtml(TIPOS_ERROR[e.tipo] || e.tipo)}</span></td>
      <td class="small">${escapeHtml(e.mensaje)}</td>
      <td class="small">${escapeHtml([e.origen, e.version].filter(Boolean).join(" · ") || "-")}</td>
      <td>${escapeHtml(e.veces)}</td>`;
    tbody.appendChild(tr);
  }
}

// Para UPDATE, arma una lista legible de "campo: antes → después" comparando
// el jsonb guardado por el trigger; para INSERT/DELETE no hay comparación
// posible (solo existe un lado), así que se muestra un texto fijo.
function diffResumenHistorial(entry) {
  if (entry.action === "INSERT") return "Registro creado.";
  if (entry.action === "DELETE") return "Registro eliminado.";
  const anterior = entry.old_data || {};
  const nuevo = entry.new_data || {};
  const campos = new Set([...Object.keys(anterior), ...Object.keys(nuevo)]);
  const cambios = [];
  campos.forEach((c) => {
    if (c === "updated_at" || c === "created_at") return;
    const a = anterior[c];
    const b = nuevo[c];
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      cambios.push(`${escapeHtml(c)}: ${escapeHtml(String(a ?? "-"))} → ${escapeHtml(String(b ?? "-"))}`);
    }
  });
  return cambios.length ? cambios.join(" · ") : "Sin cambios en los campos.";
}

// ---------- Directivas internas ----------
async function loadDirectivasView() {
  try {
    state.directivas = await listarDirectivas(supabase);
  } catch (err) {
    console.error(err);
    state.directivas = [];
  }
  renderDirectivasList(state.directivas);
}

function renderDirectivasList(list) {
  const container = $("directivasList");
  if (!container) return;
  $("directivasEmpty").classList.toggle("hidden", list.length > 0);
  const isAdmin = state.role === "admin";
  container.innerHTML = list.map((d) => `
    <div class="directiva-card" data-id="${d.id}">
      <div class="directiva-card-header">
        <h3>${escapeHtml(d.titulo)}${d.numero_documento ? ` <span class="muted small">(${escapeHtml(d.numero_documento)})</span>` : ""}</h3>
        <span class="pill ${d.activa ? "pill-yes" : "pill-inactive"}">${d.activa ? "Activa" : "Inactiva"}</span>
      </div>
      <div class="directiva-contenido">${escapeHtml(d.contenido)}</div>
      ${isAdmin ? `
        <div class="directiva-actions">
          <button type="button" class="btn-secondary btn-editar-directiva">Editar</button>
          <button type="button" class="btn-danger btn-eliminar-directiva">Eliminar</button>
        </div>
      ` : ""}
    </div>
  `).join("");

  if (!isAdmin) return;
  container.querySelectorAll(".btn-editar-directiva").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const id = e.currentTarget.closest(".directiva-card").dataset.id;
      const directiva = state.directivas.find((d) => String(d.id) === id);
      if (directiva) abrirModalDirectiva(directiva);
    });
  });
  container.querySelectorAll(".btn-eliminar-directiva").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const id = e.currentTarget.closest(".directiva-card").dataset.id;
      if (!confirm("¿Eliminar esta directiva? Esta acción no se puede deshacer.")) return;
      try {
        await eliminarDirectiva(supabase, id);
        loadDirectivasView();
      } catch (err) {
        alert("No se pudo eliminar: " + (err.message || err));
      }
    });
  });
}

function abrirModalDirectiva(directiva) {
  $("directivaForm").reset();
  $("dvId").value = directiva?.id || "";
  $("dvTitulo").value = directiva?.titulo || "";
  $("dvNumero").value = directiva?.numero_documento || "";
  $("dvContenido").value = directiva?.contenido || "";
  $("dvActiva").checked = directiva ? !!directiva.activa : true;
  $("dvArchivoStatus").classList.add("hidden");
  $("directivaError").classList.add("hidden");
  $("directivaModalTitulo").textContent = directiva ? "Editar directiva" : "Nueva directiva";
  $("modalDirectiva").classList.remove("hidden");
}
function closeModalDirectiva() { $("modalDirectiva").classList.add("hidden"); }

$("btnNuevaDirectiva")?.addEventListener("click", () => abrirModalDirectiva(null));
$("btnCerrarModalDirectiva")?.addEventListener("click", closeModalDirectiva);
$("btnCancelarDirectiva")?.addEventListener("click", closeModalDirectiva);

$("dvArchivo")?.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  const statusEl = $("dvArchivoStatus");
  if (!file) { statusEl.classList.add("hidden"); return; }
  statusEl.textContent = "Leyendo archivo...";
  statusEl.classList.remove("hidden");
  try {
    let texto = "";
    if (file.type === "application/pdf") {
      texto = await extractPdfText(file, (msg) => { statusEl.textContent = msg; });
    } else if (file.type.startsWith("image/")) {
      texto = await extractImagenTextoConOcr(file, (msg) => { statusEl.textContent = msg; });
    }
    texto = texto.trim();
    if (texto) {
      if (!$("dvContenido").value.trim()) $("dvContenido").value = texto;
      statusEl.textContent = "Texto extraído del archivo con IA. Revíselo antes de guardar — puede tener errores puntuales en fragmentos poco legibles.";
    } else {
      statusEl.textContent = "No se pudo extraer texto del archivo. Péguelo usted mismo en el campo de abajo.";
    }
  } catch (err) {
    console.error(err);
    statusEl.textContent = "No se pudo leer el archivo automáticamente. Péguelo usted mismo en el campo de abajo.";
  }
});

$("directivaForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("directivaError");
  errEl.classList.add("hidden");
  const id = $("dvId").value || null;
  const titulo = $("dvTitulo").value.trim();
  const numero_documento = $("dvNumero").value.trim();
  const contenido = $("dvContenido").value.trim();
  const activa = $("dvActiva").checked;
  if (!titulo || !contenido) return;

  const submitBtn = e.target.querySelector("button[type=submit]");
  ocuparBoton(submitBtn, true, "Guardando...");
  try {
    const savedId = await guardarDirectiva(supabase, { id, titulo, numero_documento, contenido, activa, userId: state.session.user.id });
    const file = $("dvArchivo").files[0];
    if (file) {
      const { path, nombre } = await subirArchivoDirectiva(supabase, savedId, file);
      await guardarDirectiva(supabase, { id: savedId, titulo, numero_documento, contenido, activa, archivo_path: path, archivo_nombre: nombre });
    }
    closeModalDirectiva();
    loadDirectivasView();
  } catch (err) {
    console.error(err);
    errEl.textContent = "Error: " + (err.message || err);
    errEl.classList.remove("hidden");
  } finally {
    ocuparBoton(submitBtn, false);
  }
});

function renderHistorialTable(entries) {
  const tbody = $("historialTableBody");
  tbody.innerHTML = "";
  $("historialEmpty").classList.toggle("hidden", entries.length > 0);
  for (const e of entries) {
    const tr = document.createElement("tr");
    const pillClase = e.action === "INSERT" ? "pill-yes" : e.action === "DELETE" ? "pill-no" : "pill-inactive";
    tr.innerHTML = `
      <td>${formatInstante(e.changed_at)}</td>
      <td>${escapeHtml(e.changed_by_email || "-")}</td>
      <td>${escapeHtml(e.table_name)}</td>
      <td><span class="pill ${pillClase}">${escapeHtml(e.action)}</span></td>
      <td class="small">${diffResumenHistorial(e)}</td>
    `;
    tbody.appendChild(tr);
  }
}
