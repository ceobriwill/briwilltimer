import { createHmac, timingSafeEqual } from "node:crypto";
import { neon } from "@neondatabase/serverless";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The address of this deployment (the live site on production,
// the preview address otherwise)
export function getSiteUrl() {
  return process.env.VERCEL_ENV === "production"
    ? "https://briwill.co"
    : `https://${process.env.VERCEL_URL}`;
}

function sign(id, keyHash) {
  return createHmac("sha256", process.env.DASHBOARD_SECRET)
    .update(`${id}:${keyHash}`)
    .digest("base64url");
}

// Private dashboard token: "<signup id>.<signature>".
// Changing a person's dashboard_key_hash in the database cancels their old link.
export function makeDashboardToken(id, keyHash) {
  if (!process.env.DASHBOARD_SECRET) return null;
  return `${id}.${sign(id, keyHash)}`;
}

// Next Saturday (today if it is Saturday) in Nigerian time, as YYYY-MM-DD
function nextSaturday() {
  const lagos = new Date(Date.now() + 60 * 60 * 1000); // UTC+1
  const daysAhead = (6 - lagos.getUTCDay() + 7) % 7;
  lagos.setUTCDate(lagos.getUTCDate() + daysAhead);
  return lagos.toISOString().slice(0, 10);
}

// "Chiamaka Okoye" becomes "Chiamaka O."
function shortName(full) {
  const parts = String(full || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "Friend";
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

function referralLabel(r) {
  if (r.status === "approved") return "approved";
  if (r.status === "pending") return "pending";
  if (r.status === "confirmed" && r.pool_position !== null) return "confirmed";
  return "not_counted"; // voided, or never got a reward spot
}

// Returns the dashboard data for a valid private link, or null if the link
// is wrong. Throws if the server isn't set up or the database is down.
export async function loadDashboard(token) {
  if (!process.env.DATABASE_URL || !process.env.DASHBOARD_SECRET) {
    throw new Error("Dashboard is not configured");
  }
  const [id, sig] = String(token || "").split(".");
  if (!id || !sig || !UUID_RE.test(id) || sig.length !== 43) return null;

  const sql = neon(process.env.DATABASE_URL);
  const rows = await sql`
    select s.id, s.name, s.referral_code, s.dashboard_key_hash,
      (select count(*) from referrals r
        where r.referrer_id = s.id and r.status = 'pending')::int as pending,
      (select count(*) from referrals r
        where r.referrer_id = s.id and r.status = 'confirmed'
          and r.pool_position is not null)::int as confirmed,
      (select count(*) from referrals r
        where r.referrer_id = s.id and r.status = 'approved')::int as approved,
      ps.reward_naira, ps.min_to_unlock, ps.per_person_cap,
      ps.pool_limit, ps.pool_credited, ps.hold_days, ps.is_open
    from signups s, program_settings ps
    where s.id = ${id}::uuid and s.status = 'active'`;
  const me = rows[0];
  if (!me) return null;

  // Check the signature (constant-time comparison)
  const expected = Buffer.from(sign(me.id, me.dashboard_key_hash));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return null;
  }

  const recent = await sql`
    select fr.name, r.status, r.pool_position, r.created_at
    from referrals r join signups fr on fr.id = r.referred_id
    where r.referrer_id = ${me.id}::uuid
    order by r.created_at desc limit 5`;

  const unlocked = me.approved >= me.min_to_unlock;
  const earnedNaira = unlocked
    ? Math.min(me.approved, me.per_person_cap) * me.reward_naira
    : 0;

  return {
    firstName: String(me.name).trim().split(/\s+/)[0],
    code: me.referral_code,
    referralLink: `${getSiteUrl()}/?ref=${me.referral_code}`,
    counts: {
      pending: me.pending,
      confirmed: me.confirmed,
      approved: me.approved,
    },
    rules: {
      rewardNaira: me.reward_naira,
      minToUnlock: me.min_to_unlock,
      perPersonCap: me.per_person_cap,
      holdDays: me.hold_days,
    },
    pool: {
      credited: me.pool_credited,
      limit: me.pool_limit,
      isOpen: me.is_open,
    },
    unlocked,
    earnedNaira,
    nextPayoutDate: nextSaturday(),
    recent: recent.map((r) => ({
      name: shortName(r.name),
      status: referralLabel(r),
      createdAt: r.created_at,
    })),
  };
}
