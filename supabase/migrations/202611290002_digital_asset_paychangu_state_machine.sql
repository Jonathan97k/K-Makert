-- Digital marketplace payment state machine.
-- Separate from the legacy physical-goods orders/payments workflow.

create unique index if not exists digital_asset_one_open_paychangu_payment_per_order
on public.digital_asset_payments(order_id)
where status in ('initiated','pending');

create or replace function public.finalize_digital_asset_paychangu_payment(
  p_tx_ref text,
  p_verified_status text,
  p_verified_amount numeric,
  p_verified_currency text,
  p_provider_transaction_id text default null,
  p_verified_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_payment public.digital_asset_payments%rowtype;
  v_order public.digital_asset_orders%rowtype;
  v_asset public.digital_asset_listings%rowtype;
  v_access_method text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  if p_tx_ref is null or length(p_tx_ref) > 180 then
    raise exception 'Invalid payment reference';
  end if;

  select * into v_payment
  from public.digital_asset_payments
  where provider = 'paychangu' and provider_reference = p_tx_ref
  for update;
  if not found then raise exception 'Digital payment reference not found'; end if;

  select * into v_order
  from public.digital_asset_orders
  where id = v_payment.order_id
  for update;
  if not found then raise exception 'Digital order not found'; end if;

  if v_payment.status = 'succeeded' then
    return jsonb_build_object('ok', true, 'already_paid', true, 'order_id', v_order.id);
  end if;

  if lower(coalesce(p_verified_status, '')) in ('failed','cancelled','canceled') then
    update public.digital_asset_payments
      set status = case when lower(p_verified_status) in ('cancelled','canceled') then 'cancelled' else 'failed' end,
          failure_reason = 'PayChangu verified that payment did not complete',
          provider_metadata = coalesce(provider_metadata, '{}'::jsonb) || jsonb_build_object('last_verification', coalesce(p_verified_payload, '{}'::jsonb)),
          updated_at = now()
      where id = v_payment.id;
    update public.digital_asset_orders
      set payment_status = case when lower(p_verified_status) in ('cancelled','canceled') then 'cancelled' else 'failed' end,
          updated_at = now()
      where id = v_order.id and payment_status <> 'paid';
    return jsonb_build_object('ok', true, 'payment_status', lower(p_verified_status), 'order_id', v_order.id);
  end if;

  if lower(coalesce(p_verified_status, '')) in ('pending','processing','initiated') then
    update public.digital_asset_payments
      set status = 'pending',
          provider_metadata = coalesce(provider_metadata, '{}'::jsonb) || jsonb_build_object('last_verification', coalesce(p_verified_payload, '{}'::jsonb)),
          updated_at = now()
      where id = v_payment.id and status <> 'succeeded';
    update public.digital_asset_orders
      set payment_status = 'processing', updated_at = now()
      where id = v_order.id and payment_status not in ('paid','review_required');
    return jsonb_build_object('ok', true, 'payment_status', 'pending', 'order_id', v_order.id);
  end if;

  if lower(coalesce(p_verified_status,'')) <> 'success'
    or p_verified_amount is null
    or p_verified_currency is null
    or p_verified_amount <> v_payment.amount
    or upper(p_verified_currency) <> upper(v_payment.currency_code) then
    update public.digital_asset_payments
      set status = 'review_required',
          failure_reason = 'Provider verification did not exactly match expected status, amount or currency',
          provider_metadata = coalesce(provider_metadata, '{}'::jsonb) || jsonb_build_object('last_verification', coalesce(p_verified_payload, '{}'::jsonb)),
          updated_at = now()
      where id = v_payment.id;
    update public.digital_asset_orders
      set payment_status = 'review_required', fulfilment_status = 'blocked', updated_at = now()
      where id = v_order.id and payment_status <> 'paid';
    return jsonb_build_object('ok', false, 'review_required', true, 'order_id', v_order.id);
  end if;

  if not exists (
    select 1 from public.digital_asset_licence_acceptances a
    where a.order_id = v_order.id and a.buyer_id = v_order.buyer_id
  ) then
    update public.digital_asset_payments
      set status = 'review_required',
          failure_reason = 'Payment verified but licence acceptance record is missing',
          provider_metadata = coalesce(provider_metadata, '{}'::jsonb) || jsonb_build_object('last_verification', coalesce(p_verified_payload, '{}'::jsonb)),
          updated_at = now()
      where id = v_payment.id;
    update public.digital_asset_orders
      set payment_status = 'review_required', fulfilment_status = 'blocked', updated_at = now()
      where id = v_order.id;
    return jsonb_build_object('ok', false, 'review_required', true, 'reason', 'licence_acceptance_missing', 'order_id', v_order.id);
  end if;

  select * into v_asset from public.digital_asset_listings where id = v_order.asset_id for update;
  if not found or v_asset.status <> 'approved' then
    update public.digital_asset_payments
      set status = 'review_required', failure_reason = 'Asset is no longer approved for delivery', updated_at = now()
      where id = v_payment.id;
    update public.digital_asset_orders
      set payment_status = 'review_required', fulfilment_status = 'blocked', updated_at = now()
      where id = v_order.id;
    return jsonb_build_object('ok', false, 'review_required', true, 'reason', 'asset_not_approved', 'order_id', v_order.id);
  end if;

  v_access_method := coalesce(v_asset.delivery_method, 'manual_handover');
  if v_access_method = 'private_storage' and (
    v_asset.storage_object_path is null or
    v_asset.storage_object_path not like v_asset.id::text || '/%'
  ) then
    update public.digital_asset_payments
      set status = 'review_required', failure_reason = 'Private delivery package is not configured', updated_at = now()
      where id = v_payment.id;
    update public.digital_asset_orders
      set payment_status = 'review_required', fulfilment_status = 'blocked', updated_at = now()
      where id = v_order.id;
    return jsonb_build_object('ok', false, 'review_required', true, 'reason', 'delivery_not_configured', 'order_id', v_order.id);
  end if;

  update public.digital_asset_payments
    set status = 'succeeded', verified_at = now(), paid_at = now(),
        provider_transaction_id = p_provider_transaction_id, failure_reason = null,
        provider_metadata = coalesce(provider_metadata, '{}'::jsonb) || jsonb_build_object('verified_payment', coalesce(p_verified_payload, '{}'::jsonb)),
        updated_at = now()
    where id = v_payment.id;

  update public.digital_asset_orders
    set payment_status = 'paid', fulfilment_status = 'ready_for_delivery', updated_at = now()
    where id = v_order.id;

  insert into public.digital_asset_entitlements
    (order_id, buyer_id, asset_id, access_method, status, activated_at)
  values
    (v_order.id, v_order.buyer_id, v_order.asset_id, v_access_method, 'active', now())
  on conflict (order_id) do nothing;

  insert into public.digital_asset_payouts
    (order_id, seller_id, amount, currency_code, status)
  values
    (v_order.id, v_order.seller_id, v_order.seller_net_amount, v_order.currency_code, 'held')
  on conflict do nothing;

  return jsonb_build_object('ok', true, 'order_id', v_order.id, 'payment_status', 'paid', 'fulfilment_status', 'ready_for_delivery');
end;
$$;

revoke all on function public.finalize_digital_asset_paychangu_payment(text,text,numeric,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.finalize_digital_asset_paychangu_payment(text,text,numeric,text,text,jsonb) to service_role;
