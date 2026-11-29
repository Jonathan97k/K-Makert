-- KELNIX MARKET: private digital-asset storage foundation
-- This migration is intentionally additive. It does not touch legacy physical-goods payments.
-- Digital files remain private; buyers receive access only through a server-verified entitlement flow.

alter table public.digital_asset_listings
  add column if not exists storage_object_path text,
  add column if not exists delivery_method text
    check (delivery_method is null or delivery_method in ('private_storage','controlled_repository_invite','manual_handover'));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'digital-assets',
  'digital-assets',
  false,
  104857600,
  array[
    'application/zip',
    'application/x-zip-compressed',
    'application/gzip',
    'application/x-tar',
    'application/octet-stream'
  ]
)
on conflict (id) do update
set public = false,
    file_size_limit = 104857600,
    allowed_mime_types = excluded.allowed_mime_types;

-- Seller uploads must be scoped to a listing UUID in the first path segment.
-- The listing must belong to the authenticated seller and remain a draft.
drop policy if exists "Digital asset owners upload draft files" on storage.objects;
create policy "Digital asset owners upload draft files"
on storage.objects for insert to authenticated
with check (
  bucket_id = 'digital-assets'
  and exists (
    select 1
    from public.digital_asset_listings l
    where l.id::text = (storage.foldername(name))[1]
      and l.seller_id = auth.uid()
      and l.status = 'draft'
  )
);

drop policy if exists "Digital asset owners update draft files" on storage.objects;
create policy "Digital asset owners update draft files"
on storage.objects for update to authenticated
using (
  bucket_id = 'digital-assets'
  and exists (
    select 1
    from public.digital_asset_listings l
    where l.id::text = (storage.foldername(name))[1]
      and l.seller_id = auth.uid()
      and l.status = 'draft'
  )
)
with check (
  bucket_id = 'digital-assets'
  and exists (
    select 1
    from public.digital_asset_listings l
    where l.id::text = (storage.foldername(name))[1]
      and l.seller_id = auth.uid()
      and l.status = 'draft'
  )
);

drop policy if exists "Digital asset owners delete draft files" on storage.objects;
create policy "Digital asset owners delete draft files"
on storage.objects for delete to authenticated
using (
  bucket_id = 'digital-assets'
  and exists (
    select 1
    from public.digital_asset_listings l
    where l.id::text = (storage.foldername(name))[1]
      and l.seller_id = auth.uid()
      and l.status = 'draft'
  )
);

-- Deliberately no SELECT policy for authenticated/anon users.
-- Download access will be mediated by an Edge Function using the service role,
-- which must verify a succeeded payment and active entitlement before signing a short-lived URL.
