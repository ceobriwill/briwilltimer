import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";
import {
  findSignupByContact,
  makeDashboardToken,
  getSiteUrl,
} from "../lib/dashboard.js";

const redis = Redis.fromEnv();
const ipLimiter = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(10, "1 h"),
  prefix: "rl:find-ip",
});
const contactLimiter = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(3, "1 h"),
  prefix: "rl:find-contact",
});

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) return String(forwarded).split(",")[0].trim();
  return req.headers["x-real-ip"] || "unknown";
}

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  // Limit by IP address
  try {
    const { success } = await ipLimiter.limit(getClientIp(req));
    if (!success) {
      return res.status(429).json({
        status: "error",
        message: "Too many attempts. Please try again later.",
      });
    }
  } catch (err) {
    console.error("Rate limit error:", err);
  }

  let found;
  try {
    found = await findSignupByContact(req.body?.contact);
  } catch (err) {
    console.error("find-link lookup error:", err);
    return res.status(503).json({
      status: "error",
      message: "We couldn’t do that right now. Please try again shortly.",
    });
  }

  if (!found.valid) {
    return res.status(400).json({
      status: "error",
      message: "Enter the email or WhatsApp number you used to join.",
    });
  }

  // At most 3 emails per person per hour. Over the limit we answer the same
  // way but send nothing, so this can't be used to spam someone's inbox.
  let allowed = true;
  try {
    const { success } = await contactLimiter.limit(found.key);
    allowed = success;
  } catch (err) {
    console.error("Rate limit error:", err);
  }

  if (allowed && found.signup) {
    const token = makeDashboardToken(
      found.signup.id,
      found.signup.dashboard_key_hash,
    );
    if (token) {
      const link = `${getSiteUrl()}/me?k=${token}`;
      try {
        const mail = await fetch("https://api.sendinblue.com/v3/smtp/email", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "api-key": process.env.SENDINBLUE_API_KEY,
          },
          body: JSON.stringify({
            sender: { name: "Briwill", email: "hello@briwill.co" },
            to: [{ email: found.signup.email, name: found.signup.name }],
            subject: "Your Briwill dashboard link",
            htmlContent: `
<div style="background:#EEF1F6;padding:32px 12px;font-family:Arial,Helvetica,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;">
    <div style="background:#12306B;padding:32px 36px;">
      <p style="margin:0 0 8px 0;font-size:15px;color:#F7B089;">Hi ${escapeHtml(found.signup.name)},</p>
      <h1 style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:34px;color:#ffffff;">Your dashboard link</h1>
    </div>
    <div style="padding:28px 36px 32px 36px;">
      <p style="margin:0 0 20px 0;font-size:16px;line-height:26px;color:#1F2937;">You asked for your Briwill dashboard link. Use the button below to see your referral link and your progress. Keep this email private, because the link is only for you.</p>
      <a href="${link}" style="display:inline-block;background:#E8641B;color:#ffffff;font-size:16px;font-weight:700;line-height:50px;height:50px;padding:0 32px;border-radius:8px;text-decoration:none;">Open my dashboard</a>
      <p style="margin:24px 0 0 0;font-size:13px;line-height:20px;color:#6B7280;">If you didn’t ask for this, you can ignore this email. Nobody can see your dashboard without this link.</p>
    </div>
  </div>
  <p style="text-align:center;margin:16px 0 0 0;font-size:12px;color:#9CA3AF;">Briwill Limited · RC 8937142</p>
</div>`,
          }),
        });
        if (!mail.ok)
          console.error("find-link email error:", await mail.text());
      } catch (err) {
        console.error("find-link email exception:", err);
      }
    }
  }

  // Same answer whether or not the person was found
  return res.status(200).json({ status: "success" });
}
