-- Advisory reads only. The existing claim/begin functions remain the sole
-- authority for leases, source authorization, retries and provider delivery.
-- Include their recovery/expiry updates even when no delivery can be claimed.
create function private.worker_queue_readiness() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'ticketDeliveries', exists (
      select 1 from private.ticket_deliveries d
      where (d.status = 'sending' and d.locked_until < now())
        or (d.attempts < 8 and d.available_at <= now()
          and (d.status in ('queued', 'failed') or (d.status = 'claimed' and d.locked_until < now())))
    ),
    'crmNotifications', exists (
      select 1 from private.notification_requests r
      where r.source_kind = 'crm' and r.prepared_at is null
    ),
    'notificationDeliveries', exists (
      select 1 from private.notification_deliveries d
      where (d.state = 'sending' and d.locked_until < now())
        or (d.state in ('queued', 'deferred', 'claimed', 'failed') and d.expires_at <= now())
        or (d.attempts < 8 and d.available_at <= now()
          and (d.state in ('queued', 'deferred', 'failed') or (d.state = 'claimed' and d.locked_until < now())))
    ),
    'deferredMail', exists (
      select 1 from private.notification_deferred_mail d
      where (d.state = 'processing' and d.lease_until < now())
        or (d.state in ('queued', 'failed') and d.available_at <= now() and d.attempts < 5)
    ),
    'ticketScans', exists (
      select 1 from public.ticket_files f
      where f.deleted_at is null and f.scan_attempts < 12 and f.scan_available_at <= now()
        and (f.scan_status in ('pending', 'error') or (f.scan_status = 'scanning' and f.scan_locked_until < now()))
        and (f.message_id is not null or f.created_at > now() - interval '24 hours')
    ),
    'expiredTicketUploads', exists (
      select 1 from public.ticket_files f
      where f.message_id is null and f.storage_deleted_at is null
        and (f.deleted_at is not null or f.created_at < now() - interval '24 hours')
        and (f.scan_locked_until is null or f.scan_locked_until < now())
    ),
    -- This intentionally omits the cleanup RPC's signature/storage joins.
    -- A false positive costs a read; a false negative could retain an upload.
    'expiredSignatureUploads', exists (
      select 1 from private.work_order_signature_intents i
      where i.consumed_at is null and i.created_at < now() - interval '24 hours'
    )
  );
$$;

revoke all on function private.worker_queue_readiness() from public, anon, authenticated, service_role;
grant execute on function private.worker_queue_readiness() to service_role;

create function public.worker_queue_readiness() returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
begin
  if auth.jwt()->>'role' is distinct from 'service_role' then
    raise exception 'Service role required.' using errcode = '42501';
  end if;
  return private.worker_queue_readiness();
end;
$$;

revoke all on function public.worker_queue_readiness() from public, anon, authenticated, service_role;
grant execute on function public.worker_queue_readiness() to service_role;
comment on function public.worker_queue_readiness() is
  'Read-only worker queue hints, including interrupted/expired work. Claims still recheck current eligibility; concurrent arrivals run on the next minute tick.';
