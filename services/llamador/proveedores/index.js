/**
 * Proveedores de voz del Llamador IA. Todo el resto del código habla con esta interfaz; para
 * cambiar de proveedor se agrega un archivo acá con las mismas funciones (ver LLAMADOR-IA.md):
 *
 *   configurado()                 ¿están las variables de entorno?   faltantes() -> nombres de variables
 *   sincronizarAgente(def, prev)  crea/actualiza el agente de una campaña -> { agente, llm }
 *        def = { nombre, prompt, apertura, voz, maxDuracionSeg, contestador: { accion, mensaje },
 *                transferirA, analisis, webhookUrl, funcionesUrl }
 *   llamar({ agente, desde, a, variables, metadata })  -> { id }
 *   obtener(id)                   -> evento normalizado (o null si no existe)
 *   colgar(id)
 *   grabacion(id)                 -> { url } (link fresco para reproducir; nunca se guarda ni se muestra)
 *   borrarGrabacion(id)           borra la llamada (grabación y transcripción) en el proveedor
 *   verificarFirma(req)           ¿el webhook viene del proveedor?
 *   evento(body)                  webhook -> evento normalizado
 *   funcion(body)                 llamada a función durante la charla -> { nombre, args, id, metadata }
 *
 * Evento normalizado: { id, tipo: 'iniciada'|'terminada'|'analizada', estado, metadata, inicio, fin,
 *   duracionSeg, transcripcion, motivoCorte, contestador, noAtendio, fallo, transferida,
 *   analisis: { resumen, resultado, puntaje, volver_fecha, acepta_whatsapp, pidio_no_llamar, pidio_persona } | null,
 *   proveedorUsd, tieneGrabacion }
 */
const PROVEEDORES = { retell: () => require('./retell') };
const NOMBRES = Object.keys(PROVEEDORES);

function proveedor(nombre = 'retell') {
  const p = PROVEEDORES[nombre];
  if (!p) throw Object.assign(new Error(`Proveedor de voz desconocido: ${nombre}`), { status: 400 });
  return p();
}

/** Estado de cada proveedor para el panel (solo si está configurado; nunca valores). */
function estado() {
  return NOMBRES.map((n) => {
    const p = proveedor(n);
    return { nombre: n, titulo: p.TITULO, configurado: p.configurado(), faltantes: p.faltantes() };
  });
}

module.exports = { proveedor, estado, NOMBRES };
