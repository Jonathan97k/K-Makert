import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const siteUrl = Deno.env.get("SITE_URL") ?? "";
const cors = {
  "Access-Control-Allow-Origin": siteUrl,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    if (req.headers.get("Origin") !== siteUrl) return new Response("Forbidden", { status: 403 });
    return new Response("ok", { headers: cors });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!siteUrl || req.headers.get("Origin") !== siteUrl) return json({ error: "Origin not allowed" }, 403);

  try {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "Sign in is required" }, 401);
    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const secretKey = Deno.env.get("PAYCHANGU_SECRET_KEY");
    if (!url || !anonKey || !serviceKey || !secretKey) return json({ error: "Payment service is not configured" }, 503);

    const auth = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await auth.auth.getUser(token);
    if (authError || !authData.user) return json({ error: "Invalid session" }, 401);

    const body = await req.json().catch(() => ({}));
    const orderId = typeof body.order_id === "string" ? body.order_id : "";
    if (!UUID.test(orderId)) return json({ error: "A valid order ID is required" }, 400);

    const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: order, error: orderError } = await admin.from("digital_asset_orders")
      .select("id,order_number,buyer_id,amount,currency_code,payment_status")
      .eq("id", orderId).maybeSingle();
    if (orderError || !order || order.buyer_id !== authData.user.id) return json({ error: "Order not found" }, 404);
    if (order.payment_status === "paid") return json({ error: "This order is already paid" }, 409);
    if (!["pending", "failed"].includes(order.payment_status)) return json({ error: "This order is not currently payable" }, 409);

    const amount = Number(order.amount);
    const currency = String(order.currency_code).toUpperCase();
    if (!Number.isSafeInteger(amount) || amount <= 0 || !["MWK", "USD"].includes(currency)) {
      return json({ error: "Order amount or currency is not supported by PayChangu" }, 422);
    }

    const { data: existing } = await admin.from("digital_asset_payments")
      .select("provider_reference,checkout_url,amount,currency_code,status")
      .eq("order_id", order.id).eq("provider", "paychangu")
      .in("status", ["initiated", "pending"])
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (existing?.checkout_url && Number(existing.amount) === amount && existing.currency_code === currency) {
      return json({ checkout_url: existing.checkout_url, tx_ref: existing.provider_reference, reused: true });
    }
    if (existing) return json({ error: "A payment session is already being prepared. Retry shortly." }, 409);

    const txRef = `KELNIX-DIGITAL-${crypto.randomUUID()}`;
    const { data: payment, error: insertError } = await admin.from("digital_asset_payments")
      .insert({
        order_id: order.id, provider: "paychangu", provider_reference: txRef,
        amount, currency_code: currency, status: "initiated",
        provider_metadata: { checkout: "standard", order_number: order.order_number },
      }).select("id").single();
    if (insertError || !payment) return json({ error: "Could not reserve a payment session. Retry shortly." }, 409);

    const fullName = String(authData.user.user_metadata?.full_name ?? authData.user.user_metadata?.name ?? "").trim();
    const names = fullName.split(/\s+/).filter(Boolean);
    const firstName = names.shift() || "Kelnix";
    const lastName = names.join(" ") || "Customer";
    const response = await fetch("https://api.paychangu.com/payment", {
      method: "POST",
      headers: { "Accept": "application/json", "Content-Type": "application/json", "Authorization": `Bearer ${secretKey}` },
      body: JSON.stringify({
        amount: String(amount), currency, tx_ref: txRef, first_name: firstName, last_name: lastName,
        email: authData.user.email,
        callback_url: `${siteUrl.replace(/\/$/, "")}/payment/return?kind=digital`,
        return_url: `${siteUrl.replace(/\/$/, "")}/payment/cancelled?kind=digital`,
        customization: { title: "Kelnix Digital Marketplace", description: `Payment for order ${order.order_number}` },
        meta: { order_id: order.id, order_number: order.order_number, marketplace: "digital_assets" },
      }),
    });
    const providerBody = await response.json().catch(() => ({}));
    const checkoutUrl = providerBody?.data?.checkout_url;
    if (!response.ok || providerBody?.status !== "success" ||
      typeof checkoutUrl !== "string" || !checkoutUrl.startsWith("https://")) {
      await admin.from("digital_asset_payments").update({
        status: "failed", failure_reason: "PayChangu did not return a valid hosted checkout URL",
        provider_metadata: { checkout: "standard", provider_response_status: response.status },
        updated_at: new Date().toISOString(),
      }).eq("id", payment.id);
      return json({ error: "PayChangu could not initialise checkout. Please retry." }, 502);
    }

    await admin.from("digital_asset_payments").update({
      status: "pending", checkout_url: checkoutUrl,
      provider_metadata: { checkout: "standard", provider_response_status: response.status },
      updated_at: new Date().toISOString(),
    }).eq("id", payment.id);
    await admin.from("digital_asset_orders").update({ payment_status: "pending", updated_at: new Date().toISOString() })
      .eq("id", order.id).neq("payment_status", "paid");

    return json({ checkout_url: checkoutUrl, tx_ref: txRef, reused: false });
  } catch (_error) {
    return json({ error: "Payment initialisation failed" }, 500);
  }
});
