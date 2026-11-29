import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  try {
    const raw = await req.text();
    const signature = req.headers.get("Signature") ?? req.headers.get("signature") ?? "";
    const webhookSecret = Deno.env.get("PAYCHANGU_WEBHOOK_SECRET");
    const secretKey = Deno.env.get("PAYCHANGU_SECRET_KEY");
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!webhookSecret || !secretKey || !url || !serviceKey) return reply({ error: "Webhook is not configured" }, 503);

    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(webhookSecret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    const expected = toHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
    if (!signature || !constantTimeEqual(expected.toLowerCase(), signature.toLowerCase())) {
      return reply({ error: "Invalid webhook signature" }, 401);
    }

    const payload = JSON.parse(raw);
    if (payload?.event_type !== "checkout.payment") {
      return reply({ received: true, ignored: true }, 200);
    }
    const txRef = typeof payload.tx_ref === "string" ? payload.tx_ref : "";
    if (!/^KELNIX-DIGITAL-[0-9a-f-]{36}$/i.test(txRef)) {
      return reply({ received: true, ignored: true, reason: "Not a digital marketplace payment reference" }, 200);
    }

    const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: payment } = await admin.from("digital_asset_payments")
      .select("id,provider_reference").eq("provider", "paychangu")
      .eq("provider_reference", txRef).maybeSingle();
    if (!payment) return reply({ error: "Digital payment reference not found" }, 404);

    // The webhook signature authenticates the notification; the provider API independently verifies payment status.
    const response = await fetch(`https://api.paychangu.com/verify-payment/${encodeURIComponent(txRef)}`, {
      headers: { "Accept": "application/json", "Authorization": `Bearer ${secretKey}` },
    });
    const verified = await response.json().catch(() => ({}));
    if (!response.ok || verified?.status !== "success" || !verified?.data || verified.data.tx_ref !== txRef) {
      return reply({ error: "Provider verification is not yet successful" }, 503);
    }

    const d = verified.data;
    const { data: result, error } = await admin.rpc("finalize_digital_asset_paychangu_payment", {
      p_tx_ref: txRef, p_verified_status: d.status,
      p_verified_amount: Number(d.amount), p_verified_currency: String(d.currency ?? ""),
      p_provider_transaction_id: d.reference ? String(d.reference) : null,
      p_verified_payload: { status: verified.status, data: d },
    });
    if (error) return reply({ error: "Digital payment state update failed" }, 500);
    return reply({ received: true, result });
  } catch (_error) {
    return reply({ error: "Digital payment webhook processing failed" }, 500);
  }
});
