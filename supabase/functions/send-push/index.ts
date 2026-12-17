// Edge Function : envoie une notification Web Push quand un événement survient
// (nouveau message, cadeau, kill d'un ami, demande d'ami, corne / broadcast Wrapped).
//
// Déclenchée par un Database Webhook Supabase (INSERT sur `messages` / `friendships`),
// ou manuellement avec { action: "broadcast", title, body, url, tag } + header x-webhook-secret.
//
// Variables d'environnement (secrets) à définir :
//   VAPID_PUBLIC_KEY   — clé publique VAPID
//   VAPID_PRIVATE_KEY  — clé privée VAPID
//   VAPID_SUBJECT      — "mailto:ton-email@example.com" (optionnel)
//   WEBHOOK_SECRET     — secret partagé (optionnel mais recommandé)
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY — fournis automatiquement par Supabase
//
// Déploiement :
//   supabase functions deploy send-push --no-verify-jwt

import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

webpush.setVapidDetails(
  Deno.env.get("VAPID_SUBJECT") || "mailto:example@example.com",
  Deno.env.get("VAPID_PUBLIC_KEY")!,
  Deno.env.get("VAPID_PRIVATE_KEY")!,
);

const WEBHOOK_SECRET = Deno.env.get("WEBHOOK_SECRET") || "";

type PushPayload = {
  title: string;
  body: string;
  url: string;
  tag: string;
};

async function sendToSubs(subs: any[], notif: PushPayload) {
  const payload = JSON.stringify({
    title: notif.title,
    body: notif.body,
    url: notif.url,
    tag: notif.tag,
    icon: "./icons/app-icon.png",
    badge: "./icons/app-icon.png",
  });

  let sent = 0;
  let cleaned = 0;
  await Promise.all(subs.map(async (s: any) => {
    const subscription = {
      endpoint: s.endpoint,
      keys: { p256dh: s.p256dh, auth: s.auth },
    };
    try {
      await webpush.sendNotification(subscription, payload);
      sent++;
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        await supabase.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
        cleaned++;
      }
    }
  }));
  return { sent, cleaned, total: subs.length };
}

async function loadAllSubscriptions() {
  const pageSize = 1000;
  let from = 0;
  const all: any[] = [];
  while (true) {
    const { data, error } = await supabase
      .from("push_subscriptions")
      .select("endpoint,p256dh,auth")
      .range(from, from + pageSize - 1);
    if (error) throw error;
    const rows = data || [];
    all.push(...rows);
    if (rows.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

Deno.serve(async (req) => {
  // Sécurité optionnelle : vérifie un secret partagé passé par le webhook / l'admin.
  if (WEBHOOK_SECRET) {
    const provided = req.headers.get("x-webhook-secret");
    if (provided !== WEBHOOK_SECRET) {
      return new Response("unauthorized", { status: 401 });
    }
  }

  let payload: any = {};
  try {
    payload = await req.json();
  } catch (_) {
    return new Response("bad json", { status: 200 });
  }

  // Broadcast manuel (Wrapped, corne, etc.)
  if (payload.action === "broadcast") {
    try {
      const title = String(payload.title || "My Little Penguin 🐧").slice(0, 80);
      const body = String(payload.body || "").slice(0, 180);
      const url = String(payload.url || "./");
      const tag = String(payload.tag || ("broadcast_" + Date.now()));
      if (!body) return new Response("missing body", { status: 200 });

      const subs = await loadAllSubscriptions();
      if (!subs.length) return new Response(JSON.stringify({ ok: true, sent: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

      const result = await sendToSubs(subs, { title, body, url, tag });
      return new Response(JSON.stringify({ ok: true, ...result }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (e) {
      return new Response("error: " + (e as Error).message, { status: 200 });
    }
  }

  // Un Database Webhook envoie { type, table, record, old_record, schema }
  const table = payload.table;
  const record = payload.record || payload;

  let toUserId: string | undefined;
  let title = "My Little Penguin 🐧";
  let body = "";
  const url = "./";

  try {
    if (table === "messages") {
      toUserId = record.to_id;
      let fromName = "Un ami";
      if (record.from_id) {
        const { data: prof } = await supabase
          .from("profiles").select("pseudo").eq("id", record.from_id).maybeSingle();
        if (prof?.pseudo) fromName = prof.pseudo;
      }
      const isKill = typeof record.text === "string" && record.text.indexOf("tuer sa banquise") !== -1;
      if (isKill) {
        title = "Banquise tuée ☠️";
        body = record.text || "Un ami a réinitialisé sa banquise.";
      } else if (record.animal) {
        title = fromName;
        body = "t'a envoyé un cadeau : " + record.animal + " 🎁";
      } else {
        title = fromName;
        body = record.text || "Nouveau message";
      }
    } else if (table === "friendships") {
      // On ne notifie que la création d'une demande en attente.
      if (record.status && record.status !== "pending") {
        return new Response("skip", { status: 200 });
      }
      toUserId = record.user_b;
      title = "Nouvelle demande d'ami 🐧";
      body = "Un explorateur veut rejoindre ton aventure !";
    } else {
      return new Response("ignored", { status: 200 });
    }

    if (!toUserId) return new Response("no recipient", { status: 200 });

    const { data: subs } = await supabase
      .from("push_subscriptions").select("*").eq("user_id", toUserId);

    if (!subs || subs.length === 0) {
      return new Response("no subscriptions", { status: 200 });
    }

    await sendToSubs(subs, {
      title,
      body,
      url,
      tag: table + "_" + (record.id ?? ""),
    });

    return new Response("ok", { status: 200 });
  } catch (e) {
    // On renvoie 200 pour éviter que le webhook ne réessaie en boucle.
    return new Response("error: " + (e as Error).message, { status: 200 });
  }
});
