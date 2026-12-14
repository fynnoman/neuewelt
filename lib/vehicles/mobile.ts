import { XMLParser } from "fast-xml-parser";
import { unstable_cache } from "next/cache";
import type { Vehicle, VehicleListOptions, VehiclesSource } from "./types";

/**
 * Mobile.de Search-API Adapter.
 *
 * Doku: https://services.mobile.de/manual/search-api.html
 * Endpoint: https://services.mobile.de/search-api/search
 * Auth: HTTP Basic (Benutzername + Passwort aus Inseratseinbindung)
 *
 * ENV-Vars (in .env.local, nicht committen):
 *   MOBILE_DE_USERNAME
 *   MOBILE_DE_PASSWORD
 *   MOBILE_DE_SELLER_ID      (optional — default 3318917 = Neue Welt Automobile)
 *   VEHICLES_SOURCE=mobile   (schaltet diesen Adapter ein)
 *
 * Caching:
 *  - Bestandsliste: Next.js-Fetch-Cache mit revalidate 60 s.
 *  - Detailseite/Exposé: Einzelinserat wird per Ad-ID direkt und ungecacht
 *    geladen. Dadurch ist der Preis dort immer aktuell und ein Fahrzeug
 *    ist auch dann erreichbar, wenn es in der (gecachten) Liste noch fehlt.
 */

const BASE = "https://services.mobile.de/search-api/search";
const AD_DETAIL = "https://services.mobile.de/search-api/ad";
const DEFAULT_SELLER_ID = "3318917";
const PAGE_SIZE = 100; // Max per docs
// Liste (Bestand/Startseite): max. 60 s alt. Einzelinserat (Detailseite,
// Exposé): immer live von mobile.de, damit Preisänderungen sofort sichtbar sind.
const REVALIDATE_SECONDS = 60;
const FETCH_RETRIES = 2;

type XmlAttr = { "@_value"?: string | number };
type XmlKey = { "@_key"?: string };
type XmlLocalDesc = { "@_xml-lang"?: string; "#text"?: string } | string;

type XmlFeature = XmlKey & {
  "resource:local-description"?: XmlLocalDesc;
};

type XmlRepresentation = {
  "@_size"?: string;
  "@_url"?: string;
};

type XmlImage = {
  "ad:representation"?: XmlRepresentation | XmlRepresentation[];
};

type XmlImages = {
  "@_count"?: string;
  "@_gallery-url"?: string;
  "ad:image"?: XmlImage | XmlImage[];
};

type XmlPrice = {
  "@_currency"?: string;
  "@_type"?: string;
  "ad:consumer-price-amount"?: XmlAttr;
  "ad:vatable"?: XmlAttr;
  "ad:vat-rate"?: XmlAttr;
};

type XmlSpecifics = {
  "ad:exterior-color"?: XmlKey & { "resource:local-description"?: XmlLocalDesc };
  "ad:mileage"?: XmlAttr;
  "ad:first-registration"?: XmlAttr;
  "ad:construction-year"?: XmlAttr;
  "ad:fuel"?: XmlKey & { "resource:local-description"?: XmlLocalDesc };
  "ad:power"?: XmlAttr;
  "ad:gearbox"?: XmlKey & { "resource:local-description"?: XmlLocalDesc };
  "ad:num-seats"?: XmlAttr;
  "ad:condition"?: XmlKey & { "resource:local-description"?: XmlLocalDesc };
  "ad:door-count"?: XmlKey & { "resource:local-description"?: XmlLocalDesc };
};

type XmlVehicle = {
  "ad:class"?: XmlKey & { "resource:local-description"?: XmlLocalDesc };
  "ad:category"?: XmlKey & { "resource:local-description"?: XmlLocalDesc };
  "ad:make"?: XmlKey & { "resource:local-description"?: XmlLocalDesc };
  "ad:model"?: XmlKey & { "resource:local-description"?: XmlLocalDesc };
  "ad:model-description"?: XmlAttr;
  "ad:features"?: {
    "ad:feature"?: XmlFeature | XmlFeature[];
  };
  "ad:specifics"?: XmlSpecifics;
};

type XmlAd = {
  "@_key"?: string;
  "@_url"?: string;
  "ad:creation-date"?: XmlAttr;
  "ad:modification-date"?: XmlAttr;
  "ad:detail-page"?: { "@_url"?: string };
  "ad:vehicle"?: XmlVehicle;
  "ad:images"?: XmlImages;
  "ad:price"?: XmlPrice;
  "ad:description"?: string | { "#text"?: string };
};

type XmlSearchResult = {
  "search:search-result"?: {
    "search:total"?: number | string;
    "search:page-size"?: number | string;
    "search:current-page"?: number | string;
    "search:max-pages"?: number | string;
    "search:ads"?: {
      "ad:ad"?: XmlAd | XmlAd[];
    };
  };
};

function readLocalDesc(v: XmlLocalDesc | undefined): string | undefined {
  if (!v) return undefined;
  if (typeof v === "string") return v;
  return v["#text"];
}

function readAttr(v: XmlAttr | undefined): string | undefined {
  if (!v) return undefined;
  const raw = v["@_value"];
  if (raw == null) return undefined;
  return String(raw);
}

function asArray<T>(v: T | T[] | undefined): T[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function pickBestImage(imgs: XmlImages | undefined): { main?: string; all: string[] } {
  const result: string[] = [];
  const sizeRank: Record<string, number> = {
    ICON: 1,
    S: 2,
    M: 3,
    L: 4,
    XL: 5,
    XXL: 6,
    XXXL: 7,
  };
  const images = asArray(imgs?.["ad:image"]);
  for (const img of images) {
    const reps = asArray(img?.["ad:representation"]);
    let best: { url?: string; rank: number } = { rank: -1 };
    for (const r of reps) {
      const size = r["@_size"] ?? "";
      const url = r["@_url"];
      if (!url) continue;
      const rank = sizeRank[size] ?? 0;
      if (rank > best.rank) best = { url, rank };
    }
    if (best.url) result.push(best.url);
  }
  return { main: result[0], all: result };
}

function mapFuel(code: string | undefined): Vehicle["fuel"] {
  switch ((code ?? "").toUpperCase()) {
    case "PETROL":
      return "Benzin";
    case "DIESEL":
      return "Diesel";
    case "ELECTRIC":
    case "ELECTRICITY":
      return "Elektro";
    case "HYBRID":
    case "HYBRID_DIESEL":
    case "HYBRID_PETROL":
    case "PLUGIN_HYBRID":
      return "Hybrid";
    default:
      return "Benzin";
  }
}

function mapGearbox(code: string | undefined): Vehicle["gearbox"] {
  if ((code ?? "").toUpperCase().startsWith("AUTOMATIC")) return "Automatik";
  return "Schaltgetriebe";
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function firstRegToYear(fr: string | undefined): number {
  if (!fr) return new Date().getFullYear();
  const m = /^(\d{4})/.exec(fr);
  return m ? Number(m[1]) : new Date().getFullYear();
}

function formatRegistration(fr: string | undefined): string | undefined {
  if (!fr) return undefined;
  const m = /^(\d{4})-(\d{2})/.exec(fr);
  if (!m) return undefined;
  return `${m[2]}/${m[1]}`;
}

function mapAdToVehicle(ad: XmlAd): Vehicle | null {
  const id = ad["@_key"];
  if (!id) return null;

  const vehicle = ad["ad:vehicle"];
  if (!vehicle) return null;

  const brand = String(readLocalDesc(vehicle["ad:make"]?.["resource:local-description"]) ?? "Fahrzeug");
  const modelKey = vehicle["ad:model"]?.["@_key"];
  const modelDescLocal = readLocalDesc(vehicle["ad:model"]?.["resource:local-description"]);
  const modelDescRaw = vehicle["ad:model-description"]?.["@_value"];
  const modelDesc = modelDescRaw != null ? String(modelDescRaw) : undefined;
  const model = String(modelDescLocal ?? modelKey ?? modelDesc ?? "");

  const vehicleClass = readLocalDesc(vehicle["ad:class"]?.["resource:local-description"]);
  const category = readLocalDesc(vehicle["ad:category"]?.["resource:local-description"]);

  const spec = vehicle["ad:specifics"];
  const fuel = mapFuel(spec?.["ad:fuel"]?.["@_key"]);
  const gearbox = mapGearbox(spec?.["ad:gearbox"]?.["@_key"]);
  const power = Number(readAttr(spec?.["ad:power"]) ?? 0) || 0;
  const mileage = Number(readAttr(spec?.["ad:mileage"]) ?? 0) || 0;
  const firstReg = readAttr(spec?.["ad:first-registration"]);
  const year = firstRegToYear(firstReg) || Number(readAttr(spec?.["ad:construction-year"]) ?? 0);
  const color =
    String(readLocalDesc(spec?.["ad:exterior-color"]?.["resource:local-description"]) ?? "—");

  const priceStr = readAttr(ad["ad:price"]?.["ad:consumer-price-amount"]);
  const price = priceStr ? Math.round(Number(priceStr)) : 0;
  const vatableStr = readAttr(ad["ad:price"]?.["ad:vatable"]);
  const vatable = vatableStr === "true";
  const vatRateStr = readAttr(ad["ad:price"]?.["ad:vat-rate"]);
  const vatRate = vatRateStr ? Number(vatRateStr) : undefined;

  const description = readDescription(ad["ad:description"]);

  const { main, all } = pickBestImage(ad["ad:images"]);

  const featureNodes = asArray(vehicle["ad:features"]?.["ad:feature"]);
  const highlights = featureNodes
    .map((f) => readLocalDesc(f["resource:local-description"]))
    .filter((s): s is string => Boolean(s));

  const variant = String(modelDesc ?? "");

  const slug = `${slugify(brand)}-${slugify(model || "fahrzeug")}-${id}`;

  const detailUrl =
    ad["ad:detail-page"]?.["@_url"] ??
    `https://suchen.mobile.de/fahrzeuge/details.html?id=${encodeURIComponent(id)}`;
  const creationDate = readAttr(ad["ad:creation-date"]);
  const modificationDate = readAttr(ad["ad:modification-date"]);

  return {
    slug,
    brand,
    model,
    variant,
    year,
    mileage,
    fuel,
    power,
    gearbox,
    price,
    color,
    image: main ?? "",
    images: all,
    highlights,
    mobileAdId: id,
    mobileAdUrl: detailUrl,
    firstRegistration: formatRegistration(firstReg),
    createdAt: creationDate,
    updatedAt: modificationDate,
    description,
    vatable,
    vatRate,
    category: category ? String(category) : undefined,
    vehicleClass: vehicleClass ? String(vehicleClass) : undefined,
  };
}

const COMMON_HEADERS = {
  Accept: "application/xml, text/xml, */*",
  "Accept-Language": "de-DE,de;q=0.9,en;q=0.1",
  "User-Agent": "NeueWeltAutomobile-Website/1.0 (+https://neuewelt.vercel.app)",
};

function makeParser(): XMLParser {
  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    parseAttributeValue: false,
    parseTagValue: false,
    trimValues: true,
    processEntities: true,
    cdataPropName: "#cdata",
  });
}

/**
 * Fetch mit Retry. Gibt bei 404 `{ notFound: true }` zurück, bei anderen
 * Fehlern (Timeout, 429, 5xx) nach allen Versuchen `null`.
 */
async function fetchXml(
  url: string,
  init: RequestInit & { next?: { revalidate?: number; tags?: string[] } }
): Promise<{ xml: string } | { notFound: true } | null> {
  const auth = buildAuthHeader();
  if (!auth) return null;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        headers: { ...COMMON_HEADERS, Authorization: auth },
      });
      if (res.ok) return { xml: await res.text() };
      if (res.status === 404) return { notFound: true };
      console.error(`[mobile.de] HTTP ${res.status} für ${url} (Versuch ${attempt + 1})`);
    } catch (err) {
      console.error(`[mobile.de] Fetch-Fehler für ${url} (Versuch ${attempt + 1}):`, err);
    }
    if (attempt < FETCH_RETRIES) await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
  }
  return null;
}

/** Ad-ID aus dem Slug lesen (letzter Zahlenblock, beliebige Länge). */
export function adIdFromSlug(slug: string): string | undefined {
  return /(?:^|-)(\d{5,})$/.exec(slug)?.[1];
}

function readDescription(raw: unknown): string | undefined {
  let d: string | undefined;
  if (typeof raw === "string") d = raw;
  else if (raw && typeof raw === "object") {
    const o = raw as { "#cdata"?: unknown; "#text"?: unknown };
    d = String(o["#cdata"] ?? o["#text"] ?? "");
  }
  d = d?.trim();
  return d ? d : undefined;
}

function buildAuthHeader(): string | null {
  const user = process.env.MOBILE_DE_USERNAME;
  const pass = process.env.MOBILE_DE_PASSWORD;
  if (!user || !pass) return null;
  const token = Buffer.from(`${user}:${pass}`).toString("base64");
  return `Basic ${token}`;
}

async function fetchPage(sellerId: string, page: number): Promise<XmlSearchResult | null> {
  const url = `${BASE}?seller.id=${encodeURIComponent(sellerId)}&page.size=${PAGE_SIZE}&page.number=${page}`;
  // Seiten bewusst NICHT einzeln cachen: Jede Seite hätte sonst einen eigenen
  // Cache-Zeitpunkt. Ändert der Händler ein Inserat (z. B. den Preis), ver-
  // schiebt sich die Sortierung bei mobile.de und Fahrzeuge rutschen zwischen
  // unterschiedlich alten Seiten durch -> fehlen in der Liste -> 404.
  // Gecacht wird stattdessen der komplette, in einem Rutsch geladene Bestand.
  const res = await fetchXml(url, { cache: "no-store" });
  if (!res || "notFound" in res) return null;
  try {
    return makeParser().parse(res.xml) as XmlSearchResult;
  } catch (err) {
    console.error("[mobile.de] XML parse error:", err);
    return null;
  }
}

/**
 * Einzelnes Inserat live (ohne Cache) über den Ad-Endpoint laden.
 * - Vehicle: Inserat gefunden
 * - "gone":  mobile.de meldet 404 (Inserat gelöscht/deaktiviert)
 * - null:    technischer Fehler, Aufrufer soll auf die Liste zurückfallen
 */
async function fetchAdById(adId: string): Promise<Vehicle | "gone" | null> {
  const res = await fetchXml(`${AD_DETAIL}/${encodeURIComponent(adId)}`, {
    cache: "no-store",
  });
  if (!res) return null;
  if ("notFound" in res) return "gone";
  try {
    const parsed = makeParser().parse(res.xml) as { "ad:ad"?: XmlAd };
    const ad = parsed["ad:ad"];
    if (!ad) return null;
    if (!ad["@_key"]) ad["@_key"] = adId;
    return mapAdToVehicle(ad);
  } catch (err) {
    console.error("[mobile.de] ad detail XML parse error:", err);
    return null;
  }
}

async function fetchAllAdsLive(sellerId: string, strict: boolean): Promise<Vehicle[]> {
  const first = await fetchPage(sellerId, 1);
  const root = first?.["search:search-result"];
  if (!root) {
    if (strict) throw new Error("[mobile.de] Seite 1 nicht ladbar");
    return [];
  }

  const maxPages = Number(root["search:max-pages"] ?? 1) || 1;
  const total = Number(root["search:total"] ?? 0) || 0;

  const allPages: XmlAd[][] = [asArray(root["search:ads"]?.["ad:ad"])];
  // Seiten nacheinander laden: parallele Requests lösen bei mobile.de
  // gelegentlich Rate-Limits aus, wodurch ganze Seiten (= ~100 Fahrzeuge)
  // fehlten.
  for (let p = 2; p <= maxPages; p++) {
    const r = await fetchPage(sellerId, p);
    if (!r && strict) throw new Error(`[mobile.de] Seite ${p} nicht ladbar`);
    const ads = asArray(r?.["search:search-result"]?.["search:ads"]?.["ad:ad"]);
    if (ads.length) allPages.push(ads);
  }

  const seen = new Set<string>();
  const vehicles: Vehicle[] = [];
  for (const page of allPages) {
    for (const ad of page) {
      const mapped = mapAdToVehicle(ad);
      if (!mapped || seen.has(mapped.mobileAdId!)) continue;
      seen.add(mapped.mobileAdId!);
      vehicles.push(mapped);
    }
  }
  if (total && vehicles.length < total) {
    console.warn(`[mobile.de] Nur ${vehicles.length} von ${total} Inseraten geladen`);
  }
  return vehicles;
}

// Kompletter Bestand als ein konsistenter Snapshot, 60 s gecacht. Bei
// Fehlern wird nichts gecacht (Exception), damit kein unvollständiger
// Bestand hängen bleibt.
const fetchAllAdsCached = unstable_cache(
  async (sellerId: string) => fetchAllAdsLive(sellerId, true),
  ["mobile-de-all-ads-v2"],
  { revalidate: REVALIDATE_SECONDS, tags: ["mobile-de"] }
);

async function fetchAllAds(sellerId: string): Promise<Vehicle[]> {
  try {
    return await fetchAllAdsCached(sellerId);
  } catch (err) {
    console.error("[mobile.de] Bestand unvollständig, lade ungecacht:", err);
    return fetchAllAdsLive(sellerId, false);
  }
}

function sortVehicles(list: Vehicle[], sort?: VehicleListOptions["sort"]): Vehicle[] {
  const out = [...list];
  if (sort === "preis-auf") out.sort((a, b) => a.price - b.price);
  else if (sort === "preis-ab") out.sort((a, b) => b.price - a.price);
  else if (sort === "km-auf") out.sort((a, b) => a.mileage - b.mileage);
  else {
    // Default: nach mobile.de-Einstellzeit (neueste zuerst), Fallback Baujahr
    out.sort((a, b) => {
      const aT = a.createdAt ? Date.parse(a.createdAt) : 0;
      const bT = b.createdAt ? Date.parse(b.createdAt) : 0;
      if (aT || bT) return bT - aT;
      return b.year - a.year;
    });
  }
  return out;
}

function matchesSegment(v: Vehicle, seg: string): boolean {
  if (!seg || seg === "alle") return true;
  const cat = (v.category ?? "").toLowerCase();
  const klass = (v.vehicleClass ?? "").toLowerCase();
  if (seg === "limousine") return cat.startsWith("limousine");
  if (seg === "kombi") return cat.includes("kombi");
  if (seg === "suv") return cat.includes("suv") || cat.includes("gelände") || cat.includes("gelaende") || cat.includes("pickup");
  if (seg === "coupe") return cat.includes("coup") || cat.includes("sportwagen");
  if (seg === "cabrio") return cat.includes("cabrio") || cat.includes("roadster");
  if (seg === "van") return cat.startsWith("van") || cat.includes("minibus");
  if (seg === "transporter") return klass.includes("transporter") || klass.includes("lkw") || cat.includes("kastenwagen");
  return true;
}

export const mobileSource: VehiclesSource = {
  async list(opts: VehicleListOptions = {}) {
    const sellerId = process.env.MOBILE_DE_SELLER_ID || DEFAULT_SELLER_ID;
    const all = await fetchAllAds(sellerId);
    let filtered = all;
    if (opts.segment) filtered = filtered.filter((v) => matchesSegment(v, opts.segment!));
    const sorted = sortVehicles(filtered, opts.sort);
    if (opts.limit) return sorted.slice(0, opts.limit);
    return sorted;
  },

  async get(slug: string) {
    const adId = adIdFromSlug(slug);

    // 1) Primär: Inserat direkt per ID live laden. Unabhängig von Paginierung,
    //    Cache und Slug-Text (Marke/Modell können sich auf mobile.de ändern).
    if (adId) {
      const direct = await fetchAdById(adId);
      if (direct === "gone") return null;
      if (direct) return direct;
    }

    // 2) Fallback bei technischem Fehler: aus der Bestandsliste suchen.
    const sellerId = process.env.MOBILE_DE_SELLER_ID || DEFAULT_SELLER_ID;
    const all = await fetchAllAds(sellerId);
    return (
      all.find((v) => v.slug === slug) ??
      (adId ? all.find((v) => v.mobileAdId === adId) : undefined) ??
      null
    );
  },
};
