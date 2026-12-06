/**
 * Límite de intentos en memoria (login, recuperación de contraseña).
 * Una sola réplica: alcanza. Con varias habría que pasarlo a Redis.
 *
 *   const lim = crearLimite({ max: 10, ventanaMs: 15 * 60 * 1000 });
 *   if (lim.bloqueado(clave)) return 429;  lim.sumar(clave);  lim.limpiar(clave);
 */
function crearLimite({ max, ventanaMs }) {
  const mapa = new Map(); // clave -> { n, desde }
  const vigente = (clave) => {
    const r = mapa.get(clave);
    if (!r) return null;
    if (Date.now() - r.desde > ventanaMs) { mapa.delete(clave); return null; }
    return r;
  };
  const t = setInterval(() => { for (const k of mapa.keys()) vigente(k); }, Math.min(ventanaMs, 60000));
  t.unref?.();
  return {
    bloqueado: (clave) => (vigente(clave)?.n || 0) >= max,
    sumar(clave) {
      const r = vigente(clave);
      if (r) r.n += 1; else mapa.set(clave, { n: 1, desde: Date.now() });
    },
    limpiar: (clave) => mapa.delete(clave),
    segundosRestantes(clave) {
      const r = vigente(clave);
      return r ? Math.ceil((ventanaMs - (Date.now() - r.desde)) / 1000) : 0;
    },
  };
}

module.exports = { crearLimite };
