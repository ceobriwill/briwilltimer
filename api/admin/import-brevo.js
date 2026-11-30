import { neon } from "@neondatabase/serverless";
import { createHash, randomBytes, randomInt } from "node:crypto";

// One-time import of the existing Brevo waitlist (list 3) into the database.
// It never sends any email or WhatsApp message.
// Delete this file after go-live.

const LIST_ID = 3;
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const MAX_PER_RUN = 500;
const CONCURRENCY = 20;

function makeReferralCode() {
  let code = "";
  for (let i = 0; i < 8; i++) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

function normalizeWhatsApp(number) {
  const digits = String(number || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("234")) return `+${digits}`;
  if (digits.startsWith("0")) return `+234${digits.slice(1)}`;
  return `+234${digits}`;
}

async function fetchAllContacts() {
  const all = [];
  let offset = 0;
  while (true) {
    const res = await fetch(
      `https://api.sendinblue.com/v3/contacts/lists/${LIST_ID}/contacts?limit=500&offset=${offset}&sort=asc`,
      {
        headers: {
          "api-key": process.env.SENDINBLUE_API_KEY,
          accept: "application/json",
        },
      },
    );
    if (!res.ok) throw new Error(`Brevo returned ${res.status}`);
    const data = await res.json();
    const batch = data.contacts || [];
    all.push(...batch);
    if (batch.length < 500) break;
    offset += 500;
  }
  return all;
}

async function insertMember(sql, c) {
  const keyHash = createHash("sha256").update(randomBytes(32)).digest("hex");
  const joined = new Date(c.createdAt);
  const when = Number.isNaN(joined.getTime()) ? new Date() : joined;

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await sql`
        insert into signups
          (name, email, whatsapp, referral_code, dashboard_key_hash, created_at)
        values
          (${c.name}, ${c.email}, ${c.whatsapp}, ${makeReferralCode()},
           ${keyHash}, ${when.toISOString()})`;
      return "inserted";
    } catch (err) {
      // Rare: the random code already exists, so try a new one
      if (
        err?.code === "23505" &&
        String(err.constraint).includes("referral_code")
      ) {
        continue;
      }
      // Email or number already saved, or any other problem
      if (err?.code !== "23505") console.error("import insert error:", err);
      return "skipped";
    }
  }
  return "skipped";
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  const secret = process.env.IMPORT_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  if (!process.env.DATABASE_URL || !process.env.SENDINBLUE_API_KEY) {
    return res.status(500).json({ message: "Server is not configured" });
  }

  // Safe by default: it only counts, unless you send { "dryRun": false }
  const dryRun = req.body?.dryRun !== false;

  try {
    const sql = neon(process.env.DATABASE_URL);
    const contacts = await fetchAllContacts();

    const stats = {
      fromBrevo: contacts.length,
      unsubscribed: 0,
      noEmail: 0,
      importedWithoutWhatsapp: 0,
      duplicatesInList: 0,
      alreadyInDatabase: 0,
    };

    const seenEmails = new Set();
    const seenNumbers = new Set();
    const candidates = [];

    for (const c of contacts) {
      const email = String(c.email || "")
        .trim()
        .toLowerCase();
      if (!email) {
        stats.noEmail++;
        continue;
      }
      if (c.emailBlacklisted) {
        stats.unsubscribed++;
        continue;
      }
      if (seenEmails.has(email)) {
        stats.duplicatesInList++;
        continue;
      }
      const attrs = c.attributes || {};
      let whatsapp = normalizeWhatsApp(attrs.WHATSAPP);
      if (!/^\+234[789][01][0-9]{8}$/.test(whatsapp)) {
        // Early members: import them anyway, without a number
        stats.importedWithoutWhatsapp++;
        whatsapp = null;
      } else if (seenNumbers.has(whatsapp)) {
        stats.duplicatesInList++;
        continue;
      }
      seenEmails.add(email);
      if (whatsapp) seenNumbers.add(whatsapp);
      candidates.push({
        email,
        whatsapp,
        name:
          String(attrs.FIRSTNAME || "")
            .trim()
            .slice(0, 100) || "Friend",
        createdAt: c.createdAt,
      });
    }

    const existing = await sql`select email, whatsapp from signups`;
    const haveEmail = new Set(existing.map((r) => r.email));
    const haveNumber = new Set(existing.map((r) => r.whatsapp).filter(Boolean));

    const todo = candidates.filter((c) => {
      if (
        haveEmail.has(c.email) ||
        (c.whatsapp && haveNumber.has(c.whatsapp))
      ) {
        stats.alreadyInDatabase++;
        return false;
      }
      return true;
    });

    if (dryRun) {
      return res.status(200).json({
        dryRun: true,
        ...stats,
        wouldImport: todo.length,
      });
    }

    const batch = todo.slice(0, MAX_PER_RUN);
    let inserted = 0;
    let skipped = 0;
    for (let i = 0; i < batch.length; i += CONCURRENCY) {
      const results = await Promise.all(
        batch.slice(i, i + CONCURRENCY).map((c) => insertMember(sql, c)),
      );
      for (const r of results) {
        if (r === "inserted") inserted++;
        else skipped++;
      }
    }

    const summary = {
      ...stats,
      inserted,
      skipped,
      remaining: todo.length - batch.length,
    };
    await sql`
      insert into audit_log (actor, action, entity_type, details)
      values ('import', 'import_brevo', 'signups', ${JSON.stringify(summary)}::jsonb)`;

    return res.status(200).json({ dryRun: false, ...summary });
  } catch (err) {
    console.error("import-brevo error:", err);
    return res.status(500).json({ message: "Import failed" });
  }
}
