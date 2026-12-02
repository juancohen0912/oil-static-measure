-- =====================================================================
-- 005 · Correo de invitación y de acceso
-- La Edge Function send-invite llama a public.invite_mail_target con el token
-- de quien invita. La base decide si puede enviar (segundo factor + administrador
-- de la organización o de la plataforma), qué tipo de correo corresponde y
-- limita los reenvíos. La función nunca recibe datos que el usuario no pueda ver.
-- =====================================================================

create table if not exists private.invite_mail_log (
  id       bigint generated always as identity primary key,
  org_id   uuid not null references public.organizations (id) on delete cascade,
  email    text not null check (email = lower(email)),
  kind     text not null check (kind in ('invite', 'member')),
  sent_by  uuid not null,
  sent_at  timestamptz not null default now()
);
create index if not exists invite_mail_log_recent on private.invite_mail_log (org_id, email, sent_at desc);
revoke all on private.invite_mail_log from public, anon, authenticated;

-- Devuelve el destinatario del correo y registra el envío.
--   kind = 'invite' : invitación vigente sin aceptar (correo de invitación)
--   kind = 'member' : la persona ya es miembro con cuenta confirmada (correo de acceso)
create or replace function public.invite_mail_target(p_org uuid, p_email text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  em  text := lower(btrim(coalesce(p_email, '')));
  inv public.invitations;
  mem public.memberships;
  org text;
  k   text;
  cu  uuid;
begin
  if uid is null then raise exception 'Inicie sesión' using errcode = '42501'; end if;
  if not private.aal2() then raise exception 'Confirme el segundo factor para enviar invitaciones' using errcode = '42501'; end if;
  if not (private.is_member(p_org, 'admin') or private.is_platform_admin()) then
    raise exception 'No tiene permiso para invitar en esta organización' using errcode = '42501';
  end if;
  select o.name into org from public.organizations o where o.id = p_org;
  if org is null then raise exception 'No se encontró la organización' using errcode = 'P0001'; end if;

  select * into inv from public.invitations i
   where i.org_id = p_org and i.email = em and i.accepted_at is null and i.expires_at > now()
   order by i.created_at desc limit 1;
  if inv.id is not null then
    k := 'invite';
    -- Si el correo ya tiene cuenta confirmada, la invitación no se aceptaría nunca (accept_invitations
    -- solo corre al crear o confirmar la cuenta): se acepta aquí, como hace admin_grant_trial.
    select u.id into cu from auth.users u where lower(u.email) = em and u.email_confirmed_at is not null;
    if cu is not null then
      insert into public.memberships (org_id, user_id, role, display_name, email)
      values (p_org, cu, inv.role, inv.display_name, em) on conflict (org_id, user_id) do nothing;
      update public.invitations set accepted_at = now() where id = inv.id;
      select m.* into mem from public.memberships m where m.org_id = p_org and m.user_id = cu;
      k := 'member';
    end if;
  else
    select m.* into mem from public.memberships m
      join auth.users u on u.id = m.user_id and u.email_confirmed_at is not null
     where m.org_id = p_org and lower(m.email) = em limit 1;
    if mem.user_id is null then raise exception 'Ese correo no tiene una invitación vigente ni acceso en la organización' using errcode = 'P0001'; end if;
    k := 'member';
  end if;

  perform pg_advisory_xact_lock(hashtext('osm_mail:' || p_org::text || em));
  if exists (select 1 from private.invite_mail_log l where l.org_id = p_org and l.email = em and l.sent_at > now() - interval '1 minute') then
    raise exception 'Ya se envió un correo a % hace menos de un minuto. Espere antes de reenviar.', em using errcode = 'P0001';
  end if;
  insert into private.invite_mail_log (org_id, email, kind, sent_by) values (p_org, em, k, uid);

  return jsonb_build_object('kind', k, 'email', em, 'org_name', org,
    'display_name', coalesce(inv.display_name, mem.display_name),
    'role', coalesce(inv.role, mem.role),
    'expires_at', inv.expires_at);
end $$;

revoke all on function public.invite_mail_target(uuid, text) from public, anon;
grant execute on function public.invite_mail_target(uuid, text) to authenticated;
