// Lit une facture fournisseur (PDF ou photos) et renvoie ses lignes en JSON.
// Appelée par le site Stock ChickNSter, avec la session de l'utilisateur connecté.
// Secret requis : ANTHROPIC_API_KEY. Secret facultatif : ANTHROPIC_MODEL.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const MAX_FILES = 6;
const MAX_BYTES = 9_000_000; // taille totale des fichiers encodés en base64

type InFile = { media_type: string; data: string };
type InProduct = { id: string; name: string; unit?: string; family?: string };

const SCHEMA = {
  type: "object",
  properties: {
    supplier: { type: "string", description: "Nom du fournisseur tel qu'imprimé en en-tête de la facture." },
    number: { type: "string", description: "Numéro de la facture ou du bon de livraison. Chaîne vide si absent." },
    date: { type: "string", description: "Date de la facture au format AAAA-MM-JJ. Chaîne vide si illisible." },
    prices_include_tax: {
      type: "boolean",
      description: "true si les prix unitaires des lignes sont TTC, false s'ils sont HT.",
    },
    total_ht: { type: ["number", "null"], description: "Total hors taxes de la facture, ou null s'il n'apparaît pas." },
    total_ttc: { type: ["number", "null"], description: "Total TTC de la facture, ou null s'il n'apparaît pas." },
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          label: { type: "string", description: "Désignation de l'article, recopiée telle qu'imprimée." },
          quantity: { type: "number", description: "Quantité facturée." },
          unit: { type: "string", description: "Unité de la quantité telle qu'imprimée (kg, carton, colis, pièce, paquet…). Chaîne vide si aucune." },
          unit_price: { type: ["number", "null"], description: "Prix unitaire de la ligne, ou null s'il n'apparaît pas." },
          line_total: { type: ["number", "null"], description: "Montant de la ligne, ou null s'il n'apparaît pas." },
          product_id: {
            type: ["string", "null"],
            description: "Identifiant du produit de la liste fournie qui correspond clairement à cet article, sinon null.",
          },
        },
        required: ["label", "quantity", "unit", "unit_price", "line_total", "product_id"],
      },
    },
    warnings: {
      type: "array",
      items: { type: "string" },
      description: "Problèmes de lecture à signaler en français (partie illisible, page manquante…). Tableau vide sinon.",
    },
  },
  required: ["supplier", "number", "date", "prices_include_tax", "total_ht", "total_ttc", "lines", "warnings"],
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);

  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return json({ error: "not_configured", message: "La clé ANTHROPIC_API_KEY n'est pas définie." }, 503);

  let body: { files?: InFile[]; products?: InProduct[] };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Requête illisible." }, 400);
  }

  const files = (body.files ?? []).filter((f) => f && typeof f.data === "string" && typeof f.media_type === "string");
  if (!files.length) return json({ error: "Aucun fichier reçu." }, 400);
  if (files.length > MAX_FILES) return json({ error: `Au plus ${MAX_FILES} pages par facture.` }, 400);
  if (files.reduce((n, f) => n + f.data.length, 0) > MAX_BYTES) {
    return json({ error: "Fichier trop lourd. Prenez la photo de plus loin ou envoyez le PDF." }, 413);
  }

  const products = (body.products ?? []).slice(0, 300).map((p) => ({
    id: String(p.id),
    name: String(p.name),
    unit: String(p.unit ?? ""),
    family: String(p.family ?? ""),
  }));

  const content: unknown[] = files.map((f) =>
    f.media_type === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: f.data } }
      : { type: "image", source: { type: "base64", media_type: f.media_type, data: f.data } }
  );
  content.push({
    type: "text",
    text:
      "Voici une facture ou un bon de livraison d'un fournisseur de restaurant au Maroc" +
      (files.length > 1 ? `, en ${files.length} pages dans l'ordre` : "") +
      ".\n" +
      "Relève toutes les lignes d'articles, sans les lignes de sous-total, de taxe, de remise globale ou de transport.\n" +
      "Recopie les nombres tels qu'imprimés (virgule décimale à convertir en point). N'invente aucune valeur : mets null si elle n'apparaît pas.\n" +
      "Pour product_id, choisis dans cette liste uniquement si l'article est clairement le même produit, sinon null :\n" +
      JSON.stringify(products) +
      "\nAppelle l'outil facture avec le résultat.",
  });

  const model = Deno.env.get("ANTHROPIC_MODEL") || "claude-sonnet-5-5";
  let res: Response;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model,
        max_tokens: 8000,
        tools: [{ name: "facture", description: "Enregistre le contenu lu sur la facture.", input_schema: SCHEMA }],
        tool_choice: { type: "tool", name: "facture" },
        messages: [{ role: "user", content }],
      }),
    });
  } catch (e) {
    return json({ error: "Service de lecture injoignable.", detail: String(e) }, 502);
  }

  const out = await res.json().catch(() => null);
  if (!res.ok || !out) {
    return json({ error: "La lecture a échoué.", detail: out?.error?.message ?? `HTTP ${res.status}` }, 502);
  }
  const tool = (out.content ?? []).find((c: { type: string }) => c.type === "tool_use");
  if (!tool) return json({ error: "La facture n'a pas pu être lue." }, 422);

  const r = tool.input ?? {};
  const ids = new Set(products.map((p) => p.id));
  r.lines = (Array.isArray(r.lines) ? r.lines : [])
    .filter((l: { quantity?: unknown }) => typeof l?.quantity === "number" && isFinite(l.quantity))
    .map((l: { product_id?: string | null }) => ({ ...l, product_id: l.product_id && ids.has(l.product_id) ? l.product_id : null }));
  return json(r);
});
