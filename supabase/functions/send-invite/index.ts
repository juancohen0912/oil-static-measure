// =====================================================================
// send-invite · Envía el correo de invitación o de acceso de Oil Static Measure.
//
// Seguridad
//  - verify_jwt: el gateway de Supabase solo deja pasar tokens válidos del proyecto.
//  - La autorización la decide la base: public.invite_mail_target se llama con el
//    token de quien invita (exige segundo factor y ser administrador de la
//    organización o de la plataforma) y limita los reenvíos a uno por minuto.
//  - La llave de servicio solo se usa aquí, en el servidor, para pedirle a
//    Supabase Auth que envíe el correo. Nunca llega al navegador.
//  - El enlace del correo solo puede volver a orígenes de la lista permitida.
//
// Correos (plantillas de Supabase Auth → Authentication → Email Templates)
//  - Invitación vigente, sin cuenta  → "Invite user": la persona abre el enlace,
//    crea su contraseña y configura el segundo factor.
//  - Invitación vigente, cuenta sin confirmar → se reenvía "Confirm signup".
//  - Ya es miembro con cuenta confirmada (p. ej. prueba gratis a una cuenta
//    existente) → "Magic Link": enlace de acceso; igual exige segundo factor.
// =====================================================================
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const PROD = "https://oil-static-measure.vercel.app/";
const ALLOWED = [
  /^https:\/\/oil-static-measure\.vercel\.app$/,
  /^https:\/\/oil-static-measure-[a-z0-9-]+-jgcohen\.vercel\.app$/,
  /^http:\/\/localhost:\d{2,5}$/,
];
const okOrigin = (o: string | null) => !!o && ALLOWED.some((r) => r.test(o));

function cors(origin: string | null) {
  return {
    "Access-Control-Allow-Origin": okOrigin(origin) ? origin! : PROD.slice(0, -1),
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin",
  };
}

function json(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(origin), "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// Mensajes de Supabase Auth traducidos para quien invita
function authError(status: number, body: Record<string, unknown>): string {
  const code = String(body.error_code ?? body.code ?? "");
  const m = String(body.msg ?? body.message ?? body.error_description ?? body.error ?? "");
  if (status === 429 || /rate.?limit/i.test(code + m)) {
    return "El servidor de correo de Supabase alcanzó su límite de envíos por hora. Intente más tarde o configure un SMTP propio en Supabase (Authentication → SMTP).";
  }
  if (/redirect/i.test(m)) return "La dirección de retorno no está autorizada en Supabase (Authentication → URL Configuration → Redirect URLs).";
  return "Supabase no pudo enviar el correo" + (m ? ": " + m : ".");
}

async function auth(path: string, body: unknown, redirect: string) {
  const r = await fetch(`${URL_}/auth/v1/${path}?redirect_to=${encodeURIComponent(redirect)}`, {
    method: "POST",
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data: data as Record<string, unknown> };
}

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  if (req.method !== "POST") return json({ error: "Método no permitido" }, 405, origin);

  const bearer = req.headers.get("Authorization") ?? "";
  if (!/^Bearer\s+\S+/.test(bearer)) return json({ error: "Inicie sesión" }, 401, origin);

  let p: { org_id?: string; email?: string; site?: string };
  try { p = await req.json(); } catch { return json({ error: "Solicitud inválida" }, 400, origin); }
  const email = String(p.email ?? "").trim().toLowerCase();
  const org = String(p.org_id ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(org) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 160) {
    return json({ error: "Datos de la invitación incompletos" }, 400, origin);
  }
  let site = PROD;
  try {
    const u = new URL(String(p.site ?? ""));
    if (okOrigin(u.origin)) site = u.origin + u.pathname;
  } catch { /* se usa el sitio de producción */ }

  // 1) Autorización y destinatario: lo decide la base con el token de quien invita
  const apikey = req.headers.get("apikey") || ANON;
  const t = await fetch(`${URL_}/rest/v1/rpc/invite_mail_target`, {
    method: "POST",
    headers: { apikey, Authorization: bearer, "Content-Type": "application/json" },
    body: JSON.stringify({ p_org: org, p_email: email }),
  });
  const target = await t.json().catch(() => ({}));
  if (!t.ok) {
    const msg = String(target?.message ?? "No se pudo validar la invitación");
    return json({ error: msg }, t.status === 401 || t.status === 403 ? 403 : 400, origin);
  }

  // 2) Envío por Supabase Auth
  if (target.kind === "invite") {
    const r = await auth("invite", { email, data: { display_name: target.display_name, invited_org: target.org_name } }, site);
    if (r.ok) return json({ sent: true, mode: "invitacion", email }, 200, origin);
    const already = r.status === 422 || /already|registered|exists/i.test(JSON.stringify(r.data));
    if (!already) return json({ error: authError(r.status, r.data) }, 502, origin);
    // Ya se registró pero no ha confirmado: se reenvía el correo de confirmación
    const c = await auth("resend", { type: "signup", email }, site);
    if (c.ok) return json({ sent: true, mode: "confirmacion", email }, 200, origin);
    return json({ error: authError(c.status, c.data) }, 502, origin);
  }
  if (target.kind === "member") {
    const r = await auth("otp", { email, create_user: false }, site);
    if (r.ok) return json({ sent: true, mode: "acceso", email }, 200, origin);
    return json({ error: authError(r.status, r.data) }, 502, origin);
  }
  return json({ error: "Tipo de correo no reconocido" }, 400, origin);
});
