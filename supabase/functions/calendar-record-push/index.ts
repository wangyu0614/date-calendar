import { createClient } from "npm:@supabase/supabase-js@2.89.0";
import { createECDH, createHash } from "node:crypto";
import webpush from "npm:web-push@3.6.7";

const url = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const origins = new Set(["https://jinnywangyu.com", "https://www.jinnywangyu.com", "https://wangyu0614.github.io"]);
function trustedEndpoint(value: string) {
  try {
    const endpoint = new URL(value);
    return endpoint.protocol === "https:" && !endpoint.username && !endpoint.password &&
      !endpoint.port && (endpoint.hostname.endsWith(".push.apple.com") ||
        ["fcm.googleapis.com", "updates.push.services.mozilla.com"].includes(endpoint.hostname));
  } catch {
    return false;
  }
}

Deno.serve(async request => {
  const origin = request.headers.get("origin") ?? "";
  const headers = {
    "Access-Control-Allow-Origin": origins.has(origin) ? origin : "",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
    "Vary": "Origin",
  };
  const reply = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers });
  if (origin && !origins.has(origin)) return reply({}, 403);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return reply({}, 405);

  try {
    const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token) return reply({}, 401);
    const { data: { user }, error: authError } = await admin.auth.getUser(token);
    if (authError || !user) return reply({}, 401);
    const member = await admin.from("couple_members").select("user_id").eq("user_id", user.id).maybeSingle();
    if (member.error) throw member.error;
    if (!member.data) return reply({}, 403);
    const { action, date, note } = await request.json().catch(() => ({})) ?? {};
    if (action !== "config" && action !== "send" && action !== "daily-message" && action !== "call-request") return reply({}, 400);
    const config = await admin.from("record_push_config").select("seed").single();
    if (config.error) throw config.error;
    const key = createECDH("prime256v1");
    const privateKey = createHash("sha256").update("calendar-record-web-push-v1:" + config.data.seed).digest();
    key.setPrivateKey(privateKey);
    const publicKey = key.getPublicKey().toString("base64url");
    if (action === "config") return reply({ ready: true, publicKey });

    const devices = await admin.from("push_subscriptions").select("endpoint,p256dh,auth")
      .neq("user_id", user.id).limit(20);
    if (devices.error) throw devices.error;
    const targets = devices.data.filter(device => trustedEndpoint(device.endpoint));
    if (!targets.length && action !== "call-request") return reply({ sent: 0 });
    let message = { title: "Our Memories", body: "상대방이 캘린더 기록을 저장했어요." };
    if (action === "daily-message") {
      const now = new Date().toISOString().slice(0, 10);
      if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
          !(Math.abs(Date.parse(date) - Date.parse(now)) <= 86400000)) return reply({}, 400);
      const saved = await admin.from("daily_messages").select("message")
        .eq("user_id", user.id).eq("message_date", date).maybeSingle();
      if (saved.error) throw saved.error;
      const body = saved.data?.message;
      if (typeof body !== "string" || !body.trim() || new TextEncoder().encode(body).length > 3000) return reply({}, 422);
      message = { title: "오늘 어땠어?", body };
    }
    const callNote = action === "call-request" && typeof note === "string" ? note.trim() : "";
    if (callNote.length > 100) return reply({}, 400);
    const claim = await admin.rpc("claim_record_push", { sender: user.id });
    if (claim.error) throw claim.error;
    if (!claim.data) return action === "call-request" ? reply({}, 429) : reply({ sent: 0 });
    if (action === "call-request") {
      const expiresAt = new Date(Date.now() + 3600000).toISOString();
      const saved = await admin.from("couple_call_requests").upsert({
        user_id: user.id, note: callNote, expires_at: expiresAt,
      }, { onConflict: "user_id" });
      if (saved.error) throw saved.error;
      message = { title: "지금 통화할래?", body: callNote || "상대방이 통화를 요청했어요." };
    }
    const payload = JSON.stringify(message);
    const results = await Promise.all(targets.map(async device => {
      try {
        await webpush.sendNotification({
          endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth },
        }, payload, {
          TTL: 3600, timeout: 5000, urgency: "normal",
          vapidDetails: { subject: "https://jinnywangyu.com", publicKey, privateKey: privateKey.toString("base64url") },
        });
        return true;
      } catch (error) {
        if (error?.statusCode === 404 || error?.statusCode === 410) {
          await admin.from("push_subscriptions").delete().eq("endpoint", device.endpoint)
            .eq("p256dh", device.p256dh).eq("auth", device.auth);
        }
        return false;
      }
    }));
    return reply({ sent: results.filter(Boolean).length, saved: action === "call-request" });
  } catch {
    return reply({ error: "Notification service unavailable" }, 500);
  }
});