/**
 * Emails del sistema (invitaciones, recuperación de contraseña). Siempre con
 * la marca de la plataforma: "Alluma CRM", aunque el CRM del cliente tenga
 * su propio nombre y logo.
 *
 *   RESEND_API_KEY  si está, se manda por la API HTTP de Resend.
 *   MAIL_FROM       remitente, ej. "Alluma CRM <no-responder@sandocall.com.ar>"
 *                   (el dominio tiene que estar verificado en Resend). El nombre que se muestra
 *                   es siempre "Alluma CRM": de MAIL_FROM se usa solo la dirección (así no hay
 *                   que cambiar la variable para cambiar el nombre).
 *   Sin RESEND_API_KEY: en desarrollo se loguea el email completo (con el link)
 *   para poder probar; en producción solo se avisa que no se mandó.
 *   MAIL_TRANSPORT=memoria  (tests) guarda los emails en mailer.enviados.
 *   MAIL_TRANSPORT=archivo + MAIL_ARCHIVO=<ruta>  (tests con el server en otro
 *   proceso) agrega cada email como una línea JSON.
 */
const axios = require('axios');
const marca = require('../marca');

const enviados = [];
const escapar = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function plantilla({ titulo, parrafos = [], boton, link, pie }) {
  const ps = parrafos.map((p) => `<p style="margin:0 0 14px;color:#4C5466;font-size:15px;line-height:1.5">${escapar(p)}</p>`).join('');
  // Marca Alluma CRM: isotipo + "Alluma" en tinta y "CRM" en azul
  return `<!doctype html><html><body style="margin:0;background:#F4F6FB;font-family:'DM Sans',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6FB;padding:32px 12px"><tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #DFE3EC;border-radius:14px;padding:32px">
<tr><td>
<table cellpadding="0" cellspacing="0" style="margin-bottom:24px"><tr>
<td style="padding-right:10px"><img src="${escapar(marca.logoUrl())}" width="36" height="36" alt="" style="display:block;border-radius:9px"></td>
<td style="font-family:Syne,Arial,sans-serif;font-weight:800;font-size:20px;color:#080E1E">Alluma <span style="color:${marca.COLOR}">CRM</span></td>
</tr></table>
<h1 style="margin:0 0 16px;color:#080E1E;font-size:22px">${escapar(titulo)}</h1>
${ps}
${link ? `<p style="margin:24px 0"><a href="${escapar(link)}" style="background:${marca.COLOR};color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:600;display:inline-block">${escapar(boton || 'Abrir')}</a></p>
<p style="margin:0 0 14px;color:#4C5466;font-size:12px;word-break:break-all">Si el botón no funciona, copiá este link: ${escapar(link)}</p>` : ''}
${pie ? `<p style="margin:24px 0 0;color:#8A92A6;font-size:12px">${escapar(pie)}</p>` : ''}
</td></tr></table>
<p style="color:#8A92A6;font-size:12px;margin-top:16px">${escapar(marca.NOMBRE)} · ${escapar(marca.FRASE)}</p>
</td></tr></table></body></html>`;
}

const textoPlano = ({ titulo, parrafos = [], link, pie }) => [titulo, '', ...parrafos, '', link || '', '', pie || ''].join('\n').trim();

/** "Alluma CRM <dirección de MAIL_FROM>": el nombre visible es siempre el de la marca. */
function remitente() {
  const v = String(process.env.MAIL_FROM || '').trim();
  const dir = (v.match(/<([^>]+)>/) || [null, v])[1].trim() || 'no-responder@pymeatenta.com.ar';
  return `${marca.NOMBRE} <${dir}>`;
}

/**
 * enviar({ para, asunto, titulo, parrafos, boton, link, pie })
 * Devuelve { ok, via } y nunca tira: un email que no sale no rompe el flujo.
 */
async function enviar(msg) {
  // Usuarios de los CRMs viejos que entran con un nombre: no hay a dónde mandarles un email
  if (!/@/.test(String(msg.para || ''))) return { ok: false, motivo: 'sin_email', link: msg.link };
  const html = plantilla(msg);
  const text = textoPlano(msg);
  if (process.env.MAIL_TRANSPORT === 'memoria') {
    enviados.push({ ...msg, html, text });
    return { ok: true, via: 'memoria' };
  }
  if (process.env.MAIL_TRANSPORT === 'archivo' && process.env.MAIL_ARCHIVO) {
    require('fs').appendFileSync(process.env.MAIL_ARCHIVO, JSON.stringify({ para: msg.para, asunto: msg.asunto, link: msg.link || null, adjuntos: (msg.adjuntos || []).map((a) => a.nombre) }) + '\n');
    return { ok: true, via: 'archivo' };
  }
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    if (process.env.NODE_ENV === 'production') {
      console.warn(`[mail] sin RESEND_API_KEY: no se mandó "${msg.asunto}" a ${msg.para}`);
      return { ok: false, via: 'ninguna' };
    }
    console.log(`[mail] (desarrollo, sin RESEND_API_KEY) para ${msg.para}: ${msg.asunto}\n${text}`);
    return { ok: true, via: 'consola' };
  }
  try {
    await axios.post('https://api.resend.com/emails', {
      from: remitente(),
      to: [msg.para],
      subject: msg.asunto,
      html,
      text,
      // adjuntos: [{ nombre, contenido (Buffer o base64) }] (ej. la factura en PDF)
      ...(msg.adjuntos?.length ? { attachments: msg.adjuntos.map((a) => ({ filename: a.nombre, content: Buffer.isBuffer(a.contenido) ? a.contenido.toString('base64') : a.contenido })) } : {}),
    }, { headers: { Authorization: `Bearer ${key}` }, timeout: 15000 });
    return { ok: true, via: 'resend' };
  } catch (e) {
    console.error(`[mail] no se pudo mandar "${msg.asunto}" a ${msg.para}:`, e.response?.data?.message || e.message);
    return { ok: false, via: 'resend' };
  }
}

module.exports = { enviar, enviados, plantilla, remitente };
