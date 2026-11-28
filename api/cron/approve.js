import { neon } from "@neondatabase/serverless";

// Runs once a day (see vercel.json). Moves referrals that have passed
// the review hold to "approved".
export default async function handler(req, res) {
  // Only Vercel's scheduler (or someone with the secret) may run this
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({
      message: "Unauthorized",
      debug: {
        secretSet: Boolean(secret),
        secretLength: secret ? secret.length : 0,
        headerLength: (req.headers.authorization || "").length,
      },
    });
  }

  if (!process.env.DATABASE_URL) {
    return res.status(500).json({ message: "DATABASE_URL is not set" });
  }

  try {
    const sql = neon(process.env.DATABASE_URL);
    const rows = await sql`select approve_due_referrals() as approved`;
    const approved = Number(rows[0]?.approved || 0);
    console.log(`approve-referrals: approved ${approved}`);
    return res.status(200).json({ approved });
  } catch (err) {
    console.error("approve-referrals error:", err);
    return res.status(500).json({ message: "Approval run failed" });
  }
}
