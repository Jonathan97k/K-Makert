import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const siteUrl = Deno.env.get("SITE_URL") ?? "";
const corsHeaders = {
  "Access-Control-Allow-Origin": siteUrl,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    if (req.headers.get("Origin") !== siteUrl) return new Response("Forbidden", { status: 403 });
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  if (!siteUrl || req.headers.get("Origin") !== siteUrl) return reply({ error: "Origin not allowed" }, 403);

  try {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!token) return reply({ error: "Authentication required" }, 401);

    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !anonKey || !serviceKey) return reply({ error: "Delivery service is not configured" }, 503);

    const auth = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await auth.auth.getUser(token);
    if (authError || !authData.user) return reply({ error: "Invalid session" }, 401);

    const body = await req.json().catch(() => ({}));
    const entitlementId = typeof body.entitlement_id === "string" ? body.entitlement_id : "";
    if (!UUID.test(entitlementId)) return reply({ error: "A valid entitlement is required" }, 400);

    const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: entitlement, error: entitlementError } = await admin
      .from("digital_asset_entitlements")
      .select("id,order_id,buyer_id,asset_id,access_method,status,expires_at")
      .eq("id", entitlementId)
      .maybeSingle();

    if (entitlementError || !entitlement || entitlement.buyer_id !== authData.user.id) {
      return reply({ error: "Entitlement not found" }, 404);
    }
    if (entitlement.status !== "active" ||
      (entitlement.expires_at && new Date(entitlement.expires_at).getTime() <= Date.now())) {
      return reply({ error: "This entitlement is not active" }, 403);
    }
    if (entitlement.access_method !== "private_storage") {
      return reply({ error: "This purchase uses a controlled handover process" }, 409);
    }

    const { data: order, error: orderError } = await admin
      .from("digital_asset_orders")
      .select("id,payment_status,fulfilment_status")
      .eq("id", entitlement.order_id)
      .maybeSingle();
    if (orderError || !order || order.payment_status !== "paid" ||
      !["ready_for_delivery", "delivered"].includes(order.fulfilment_status)) {
      return reply({ error: "Payment or delivery has not been confirmed" }, 403);
    }

    const { data: asset, error: assetError } = await admin
      .from("digital_asset_listings")
      .select("id,status,delivery_method,storage_object_path")
      .eq("id", entitlement.asset_id)
      .maybeSingle();
    if (assetError || !asset || asset.status !== "approved" ||
      asset.delivery_method !== "private_storage" ||
      typeof asset.storage_object_path !== "string" ||
      !asset.storage_object_path.startsWith(asset.id + "/")) {
      return reply({ error: "The digital asset is not available for secure delivery" }, 409);
    }

    // A 60-second URL limits exposure. It is never persisted or returned to another account.
    const { data: signed, error: signingError } = await admin.storage
      .from("digital-assets")
      .createSignedUrl(asset.storage_object_path, 60, { download: true });
    if (signingError || !signed?.signedUrl) {
      return reply({ error: "Could not issue a secure download link" }, 503);
    }

    return reply({ download_url: signed.signedUrl, expires_in_seconds: 60 });
  } catch (_error) {
    return reply({ error: "Secure delivery request failed" }, 500);
  }
});
