import { getSiteUrl, makeDashboardToken } from "../lib/dashboard.js";
import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";
import {
  saveSignup,
  findReferrer,
  cleanInviteCode,
  createConfirmationToken,
} from "../lib/signups.js";

const redis = Redis.fromEnv();

// Per-IP limits. Raise or lower the numbers if real people get blocked.
const signupLimiter = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(15, "24 h"),
  prefix: "rl:signup",
});
const contactLimiter = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(5, "1 h"),
  prefix: "rl:contact",
});

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) return String(forwarded).split(",")[0].trim();
  return req.headers["x-real-ip"] || "unknown";
}
// Escape user input before putting it into HTML emails
function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Normalize Nigerian numbers to E.164 format (+234...) for Brevo/WhatsApp Cloud API
function normalizeWhatsApp(number) {
  if (!number) return "";
  const digits = String(number).replace(/\D/g, ""); // strip spaces, dashes, etc.
  if (!digits) return "";
  if (digits.startsWith("234")) return `+${digits}`;
  if (digits.startsWith("0")) return `+234${digits.slice(1)}`;
  return `+234${digits}`;
}

// Sends the WhatsApp "confirm your number" message to a referred signup.
// Never throws: a signup must not fail because of WhatsApp.
async function sendWhatsAppConfirm(signupId, name, whatsapp) {
  if (!whatsapp) return;
  const token = await createConfirmationToken(signupId, "whatsapp");
  if (!token) return;
  try {
    const response = await fetch(
      `https://graph.facebook.com/v26.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: whatsapp.replace("+", ""),
          type: "template",
          template: {
            name: "referral_confirm",
            language: { code: "en" },
            components: [
              {
                type: "body",
                parameters: [
                  { type: "text", parameter_name: "customer_name", text: name },
                ],
              },
              {
                type: "button",
                sub_type: "url",
                index: "0",
                parameters: [{ type: "text", text: token }],
              },
            ],
          },
        }),
      },
    );
    const result = await response.text();
    console.log("WhatsApp confirm response:", response.status, result);
  } catch (err) {
    console.error("WhatsApp confirm exception:", err);
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  // Rate limit by IP. If Redis is down, let the request through.
  try {
    const limiter = req.body?.message ? contactLimiter : signupLimiter;
    const { success } = await limiter.limit(getClientIp(req));
    if (!success) {
      return res.status(429).json({
        status: "error",
        message: "Too many attempts. Please try again later.",
      });
    }
  } catch (err) {
    console.error("Rate limit error:", err);
  }

  const { name: rawName, subject, message, whatsapp } = req.body || {};
  const name = String(rawName || "").trim();
  const email = String(req.body?.email || "")
    .trim()
    .toLowerCase();

  if (!name || !email) {
    return res
      .status(400)
      .json({ status: "error", message: "Name and email are required." });
  }

  if (
    name.length > 100 ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return res.status(400).json({
      status: "error",
      message: "Please enter a valid name and email address.",
    });
  }

  if (message && String(message).length > 5000) {
    return res.status(400).json({
      status: "error",
      message: "Your message is too long. Please shorten it and try again.",
    });
  }

  const formattedWhatsapp = normalizeWhatsApp(whatsapp);
  const isContactForm = Boolean(message);
  // Waitlist signups must have a valid Nigerian mobile number
  if (!isContactForm) {
    const cleanNumber = String(whatsapp || "").replace(/[\s-]/g, "");
    if (!/^(\+234|0)[789][01]\d{8}$/.test(cleanNumber)) {
      return res.status(400).json({
        status: "error",
        message:
          "Please enter a valid Nigerian WhatsApp number, e.g. 08012345678.",
      });
    }
  }

  // Optional invite code (waitlist signups only)
  const inviteCode = cleanInviteCode(req.body?.ref);
  let referrerId = null;
  if (!isContactForm && inviteCode) {
    if (req.body?.acceptedTerms !== true) {
      return res.status(400).json({
        status: "error",
        message: "Please agree to the Referral Terms to use an invite code.",
      });
    }
    const badKey = `rl:badcode:${getClientIp(req)}`;

    // Stop people who keep guessing wrong codes (10 wrong codes per hour)
    try {
      const wrongSoFar = Number(await redis.get(badKey)) || 0;
      if (wrongSoFar >= 10) {
        return res.status(429).json({
          status: "error",
          message: "Too many wrong invite codes. Please try again later.",
        });
      }
    } catch (err) {
      console.error("Invite code limiter error:", err);
    }

    try {
      referrerId = await findReferrer(inviteCode);
    } catch (err) {
      console.error("Invite code lookup failed:", err);
      return res.status(503).json({
        status: "error",
        message:
          "We can't check invite codes right now. Please try again shortly.",
      });
    }

    if (!referrerId) {
      try {
        const wrong = await redis.incr(badKey);
        if (wrong === 1) await redis.expire(badKey, 3600);
      } catch (err) {
        console.error("Invite code limiter error:", err);
      }
      return res.status(400).json({
        status: "error",
        message:
          "That invite code doesn't exist. Check it and try again, or leave it blank.",
      });
    }
  }

  const safeName = escapeHtml(name);
  const safeSubject = escapeHtml(subject || "");
  const safeMessage = escapeHtml(message || "").replace(/\n/g, "<br>");

  const HOME_LIST_ID = 3; // Home form subscribers (waitlist)
  const CONTACT_LIST_ID = 4; // Contact form messages
  const TEAM_EMAIL = process.env.NOTIFY_EMAIL || "hello@briwill.co";

  try {
    const listId = isContactForm ? CONTACT_LIST_ID : HOME_LIST_ID;

    // Stop repeat waitlist signups: no second email, WhatsApp or counter bump
    if (!isContactForm && process.env.ALLOW_DUPLICATE_SIGNUPS !== "true") {
      const existingResponse = await fetch(
        `https://api.sendinblue.com/v3/contacts/${encodeURIComponent(email.trim().toLowerCase())}`,
        { headers: { "api-key": process.env.SENDINBLUE_API_KEY } },
      );
      if (existingResponse.ok) {
        const existing = await existingResponse.json();
        if (existing.listIds?.includes(HOME_LIST_ID)) {
          return res.status(400).json({
            status: "error",
            message: "This email is already on the waitlist.",
          });
        }
      }
    }
    // Only send attributes we actually have, so a contact-form message
    // never wipes a waitlist member's saved WhatsApp number or name.
    const attributes = { FIRSTNAME: name };
    if (formattedWhatsapp) attributes.WHATSAPP = formattedWhatsapp;
    if (isContactForm) {
      attributes.SUBJECT = subject || "";
      attributes.MESSAGE = message;
    }

    // 1️⃣ Add contact to Brevo list
    const contactResponse = await fetch(
      "https://api.sendinblue.com/v3/contacts",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-key": process.env.SENDINBLUE_API_KEY,
        },
        body: JSON.stringify({
          email: email,
          attributes,
          listIds: [listId],
          updateEnabled: true,
        }),
      },
    );

    if (!contactResponse.ok) {
      const errorText = await contactResponse.text();
      console.error("Contact error:", errorText);

      let userMessage = "Something went wrong. Please try again.";

      try {
        const parsedError = JSON.parse(errorText);
        const duplicateFields = parsedError?.metadata?.duplicate_identifiers;

        if (
          parsedError?.code === "duplicate_parameter" &&
          duplicateFields?.includes("WHATSAPP")
        ) {
          userMessage =
            "This WhatsApp number is already registered with another email. Please use a different number.";
        } else if (
          parsedError?.code === "duplicate_parameter" &&
          duplicateFields?.includes("EMAIL")
        ) {
          userMessage = "This email is already on the waitlist.";
        }
      } catch (parseErr) {
        // errorText wasn't valid JSON — fall back to generic message
      }

      return res.status(400).json({
        status: "error",
        message: userMessage,
      });
    }

    let dashboardLink = null;

    // Save to our own database. Referred signups also get an email
    // confirmation link (never blocks the signup if something fails).
    if (!isContactForm) {
      const saved = await saveSignup({
        name,
        email,
        whatsapp: formattedWhatsapp,
        referrerId,
      });
      if (saved) {
        const dashToken = makeDashboardToken(
          saved.id,
          saved.dashboard_key_hash,
        );
        if (dashToken) dashboardLink = `${getSiteUrl()}/me?k=${dashToken}`;
      }
      if (saved && referrerId) {
        const token = await createConfirmationToken(saved.id, "email");
        await sendWhatsAppConfirm(saved.id, name, formattedWhatsapp);
        if (token) {
          const siteUrl =
            process.env.VERCEL_ENV === "production"
              ? "https://briwill.co"
              : `https://${process.env.VERCEL_URL}`;
          const link = `${siteUrl}/confirm?t=${token}`;
          try {
            const confirmEmail = await fetch(
              "https://api.sendinblue.com/v3/smtp/email",
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "api-key": process.env.SENDINBLUE_API_KEY,
                },
                body: JSON.stringify({
                  sender: { name: "Briwill", email: "hello@briwill.co" },
                  to: [{ email, name }],
                  subject: "Confirm your email for Briwill",
                  htmlContent: `
<div style="background:#EEF1F6;padding:32px 12px;font-family:Arial,Helvetica,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;">
    <div style="background:#12306B;padding:32px 36px;">
      <p style="margin:0 0 8px 0;font-size:15px;color:#F7B089;">Hi ${safeName},</p>
      <h1 style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:34px;color:#ffffff;">Confirm your email</h1>
    </div>
    <div style="padding:28px 36px 32px 36px;">
      <p style="margin:0 0 20px 0;font-size:16px;line-height:26px;color:#1F2937;">You joined the Briwill waitlist with a friend’s invite code. Please confirm your email address so your signup counts. The link works for 7 days.</p>
      <a href="${link}" style="display:inline-block;background:#E8641B;color:#ffffff;font-size:16px;font-weight:700;line-height:50px;height:50px;padding:0 32px;border-radius:8px;text-decoration:none;">Confirm my email</a>
      <p style="margin:24px 0 0 0;font-size:13px;line-height:20px;color:#6B7280;">If you didn’t sign up for Briwill, you can ignore this email.</p>
    </div>
  </div>
  <p style="text-align:center;margin:16px 0 0 0;font-size:12px;color:#9CA3AF;">Briwill Limited · RC 8937142</p>
</div>`,
                }),
              },
            );
            if (!confirmEmail.ok) {
              console.error("Confirm email error:", await confirmEmail.text());
            }
          } catch (err) {
            console.error("Confirm email exception:", err);
          }
        }
      }
    }

    // 2️⃣ Build auto-reply email
    const contactReply = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>Thanks for contacting Briwill</title>
<!--[if mso]><style>td,a,p{font-family:Arial,sans-serif !important;}</style><![endif]-->
<style>
  body{margin:0;padding:0;background:#EEF1F6;}
  a{text-decoration:none;}
  @media (max-width:620px){
    .container{width:100% !important;}
    .px{padding-left:24px !important;padding-right:24px !important;}
    .h1{font-size:30px !important;line-height:36px !important;}
  }
</style>
</head>
<body style="margin:0;padding:0;background:#EEF1F6;">

<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;font-size:1px;line-height:1px;">
  We received your message and will get back to you shortly.
  &#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;
</div>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#EEF1F6;">
<tr><td align="center" style="padding:32px 12px;">

  <table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;">

    <tr>
      <td align="left" class="px" style="padding:0 8px 20px 8px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td valign="middle" style="padding:0;">
              <img src="https://briwill.co/image/briwilllogo7.png" alt="Briwill" height="44" style="display:block;height:44px;border:0;">
            </td>
            <td valign="middle" style="font-family:Arial,Helvetica,sans-serif;font-size:24px;line-height:28px;font-weight:700;letter-spacing:4px;color:#12306B;padding:0;">
              <span style="display:inline-block;margin-left:-8px;">RIWILL</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <tr>
      <td style="background:#ffffff;border-radius:16px;overflow:hidden;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">

          <tr>
            <td class="px" style="background:#12306B;padding:44px 40px 40px 40px;">
              <p style="margin:0 0 14px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#F7B089;">
                Hello ${safeName},
              </p>
              <h1 class="h1" style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:38px;line-height:44px;font-weight:700;color:#ffffff;">
                Thanks for contacting Briwill.
              </h1>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;">
                <tr><td style="width:56px;height:4px;background:#E8641B;border-radius:2px;font-size:0;line-height:0;">&nbsp;</td></tr>
              </table>
            </td>
          </tr>

          <tr>
            <td class="px" style="padding:36px 40px 8px 40px;">
              <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:26px;color:#1F2937;">
                We received your message and our team will get back to you shortly.
              </p>
            </td>
          </tr>

          <tr>
            <td class="px" style="padding:24px 40px 36px 40px;">
              <p style="margin:0 0 10px 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:20px;font-weight:700;color:#12306B;">
                Your message
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="background:#F5F7FB;border-left:4px solid #E8641B;border-radius:6px;padding:16px 18px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:#374151;">
                    ${safeMessage}
                  </td>
                </tr>
              </table>
            </td>
          </tr>

        </table>
      </td>
    </tr>

    <tr>
      <td align="center" class="px" style="padding:28px 24px 8px 24px;">
        <p style="margin:0 0 6px 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:20px;color:#4B5563;">
          Briwill Limited &middot; RC 8937142
        </p>
        <p style="margin:0 0 6px 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:20px;color:#4B5563;">
          Need to add something? Reply to this email or write to
          <a href="mailto:hello@briwill.co" style="color:#12306B;font-weight:700;">hello@briwill.co</a>
        </p>
        <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#9CA3AF;">
          &copy; 2026 Briwill. All rights reserved.
        </p>
      </td>
    </tr>

  </table>

</td></tr>
</table>
</body>
</html>`;

    const dashboardBlock = dashboardLink
      ? `
          <tr>
            <td class="px" style="padding:8px 40px 28px 40px;">
              <p style="margin:0 0 6px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;font-weight:700;color:#12306B;">Earn while you wait</p>
              <p style="margin:0 0 14px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:#4B5563;">Invite friends with your personal link and follow your referrals on your private dashboard. Keep this email, because the link is private to you.</p>
              <a href="${dashboardLink}" style="display:inline-block;background:#12306B;color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:700;line-height:46px;height:46px;padding:0 28px;border-radius:8px;text-decoration:none;">Open my dashboard</a>
            </td>
          </tr>`
      : "";

    const waitlistReply = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>You're on the Briwill waitlist</title>
<!--[if mso]><style>td,a,p{font-family:Arial,sans-serif !important;}</style><![endif]-->
<style>
  body{margin:0;padding:0;background:#EEF1F6;}
  a{text-decoration:none;}
  @media (max-width:620px){
    .container{width:100% !important;}
    .px{padding-left:24px !important;padding-right:24px !important;}
    .h1{font-size:30px !important;line-height:36px !important;}
  }
</style>
</head>
<body style="margin:0;padding:0;background:#EEF1F6;">

<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;font-size:1px;line-height:1px;">
  You're officially on the waitlist. You'll be among the first to be notified.
  &#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;
</div>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#EEF1F6;">
<tr><td align="center" style="padding:32px 12px;">

  <table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;">

    <tr>
      <td align="left" class="px" style="padding:0 8px 20px 8px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td valign="middle" style="padding:0;">
              <img src="https://briwill.co/image/briwilllogo7.png" alt="Briwill" height="44" style="display:block;height:44px;border:0;">
            </td>
            <td valign="middle" style="font-family:Arial,Helvetica,sans-serif;font-size:24px;line-height:28px;font-weight:700;letter-spacing:4px;color:#12306B;padding:0;">
              <span style="display:inline-block;margin-left:-8px;">RIWILL</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <tr>
      <td style="background:#ffffff;border-radius:16px;overflow:hidden;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">

          <tr>
            <td class="px" style="background:#12306B;padding:44px 40px 40px 40px;">
              <p style="margin:0 0 14px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#F7B089;">
                Hi ${safeName},
              </p>
              <h1 class="h1" style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:38px;line-height:44px;font-weight:700;color:#ffffff;">
                You're on the Briwill waitlist.
              </h1>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;">
                <tr><td style="width:56px;height:4px;background:#E8641B;border-radius:2px;font-size:0;line-height:0;">&nbsp;</td></tr>
              </table>
            </td>
          </tr>

          <tr>
            <td class="px" style="padding:36px 40px 8px 40px;">
              <p style="margin:0 0 16px 0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:26px;color:#1F2937;">
                You're officially on the waitlist 🎊.
              </p>
              <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:26px;color:#1F2937;">
                When we kick off, you'll be among the first to be notified. Thanks for joining <strong>Briwill</strong>.
              </p>
            </td>
          </tr>

          <tr>
            <td class="px" align="left" style="padding:28px 40px 36px 40px;">
              <!--[if mso]>
              <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="https://briwill.co" style="height:50px;v-text-anchor:middle;width:200px;" arcsize="16%" stroke="f" fillcolor="#E8641B">
                <w:anchorlock/>
                <center style="color:#ffffff;font-family:Arial,sans-serif;font-size:16px;font-weight:bold;">Visit Briwill</center>
              </v:roundrect>
              <![endif]-->
              <!--[if !mso]><!-- -->
              <a href="https://briwill.co" style="display:inline-block;background:#E8641B;color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:16px;font-weight:700;line-height:50px;height:50px;padding:0 32px;border-radius:8px;">Visit Briwill</a>
              <!--<![endif]-->
            </td>
          </tr>
          ${dashboardBlock}

          <tr><td class="px" style="padding:0 40px;"><div style="height:1px;background:#E5E7EB;line-height:1px;font-size:1px;">&nbsp;</div></td></tr>

          <tr>
            <td class="px" style="padding:28px 40px 36px 40px;">
              <p style="margin:0 0 6px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;font-weight:700;color:#12306B;">
                Want updates before launch?
              </p>
              <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:#4B5563;">
                We post progress on TikTok at
                <a href="https://www.tiktok.com/@princewil.l" style="color:#E8641B;font-weight:700;">@princewil.l</a>.
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>

    <tr>
      <td align="center" class="px" style="padding:28px 24px 8px 24px;">
        <p style="margin:0 0 6px 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:20px;color:#4B5563;">
          Briwill Limited &middot; RC 8937142
        </p>
        <p style="margin:0 0 6px 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:20px;color:#4B5563;">
          Questions? Reply to this email or write to
          <a href="mailto:hello@briwill.co" style="color:#12306B;font-weight:700;">hello@briwill.co</a>
        </p>
        <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#9CA3AF;">
          &copy; 2026 Briwill. All rights reserved. You received this because you joined the waitlist at briwill.co.
        </p>
      </td>
    </tr>

  </table>

</td></tr>
</table>
</body>
</html>`;

    const emailContent = isContactForm ? contactReply : waitlistReply;

    const emailResponse = await fetch(
      "https://api.sendinblue.com/v3/smtp/email",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-key": process.env.SENDINBLUE_API_KEY,
        },
        body: JSON.stringify({
          sender: { name: "Briwill", email: "hello@briwill.co" },
          to: [{ email: email, name: name }],
          subject: isContactForm
            ? "Thanks for contacting Briwill!"
            : "Welcome to Briwill Waitlist 🎊",
          htmlContent: emailContent,
        }),
      },
    );
    if (!emailResponse.ok) {
      const errorText = await emailResponse.text();
      console.error("Email error:", errorText);

      return res.status(500).json({
        status: "error",
        message: "Email failed to send",
      });
    }

    // 2b️⃣ Notify the Briwill team of new contact-form messages.
    // Reply-To is the customer, so hitting Reply goes straight to them..
    if (isContactForm) {
      try {
        const teamResponse = await fetch(
          "https://api.sendinblue.com/v3/smtp/email",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "api-key": process.env.SENDINBLUE_API_KEY,
            },
            body: JSON.stringify({
              sender: { name: "Briwill Website", email: "hello@briwill.co" },
              to: [{ email: TEAM_EMAIL }],
              replyTo: { email: email, name: name },
              subject: `New contact message: ${subject || "No subject"}`.slice(
                0,
                150,
              ),
              htmlContent: `
<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:#1F2937;max-width:600px;">
  <h2 style="margin:0 0 16px 0;color:#12306B;">New contact message</h2>
  <p style="margin:0 0 4px 0;"><strong>From:</strong> ${safeName}</p>
  <p style="margin:0 0 4px 0;"><strong>Email:</strong> ${escapeHtml(email)}</p>
  <p style="margin:0 0 16px 0;"><strong>Subject:</strong> ${safeSubject || "None"}</p>
  <div style="background:#F5F7FB;border-left:4px solid #E8641B;border-radius:6px;padding:16px 18px;">
    ${safeMessage}
  </div>
  <p style="margin:16px 0 0 0;color:#6B7280;font-size:13px;">Hit Reply to respond directly to the customer.</p>
</div>`,
            }),
          },
        );

        if (!teamResponse.ok) {
          console.error("Team notification error:", await teamResponse.text());
          // Don't fail the request — the customer's email already went out
        }
      } catch (err) {
        console.error("Team notification exception:", err);
      }
    }

    // 3️⃣ Send WhatsApp confirmation (waitlist signups only, not contact form)
    if (!isContactForm && formattedWhatsapp && !referrerId) {
      try {
        const whatsappResponse = await fetch(
          `https://graph.facebook.com/v26.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              messaging_product: "whatsapp",
              to: formattedWhatsapp.replace("+", ""),
              type: "template",
              template: {
                name: "waitlist_welcome",
                language: { code: "en" }, // must match the language shown in Manage templates
                components: [
                  {
                    type: "body",
                    parameters: [
                      {
                        type: "text",
                        parameter_name: "customer_name",
                        text: name,
                      },
                    ],
                  },
                ],
              },
            }),
          },
        );

        const whatsappResult = await whatsappResponse.text();
        console.log(
          "WhatsApp response:",
          whatsappResponse.status,
          whatsappResult,
        );

        if (!whatsappResponse.ok) {
          console.error("WhatsApp send error:", whatsappResult);
          // Don't fail the whole request — email already succeeded
        }
      } catch (err) {
        console.error("WhatsApp send exception:", err);
        // Don't fail the whole request — email already succeeded
      }
    }

    // increment live waitlist

    if (!isContactForm) {
      try {
        await redis.set("waitlist_count", 500, { nx: true });
        await redis.incr("waitlist_count");
      } catch (err) {
        console.error("Failed to update waitlist counter:", err);
      }
    }

    return res
      .status(200)
      .json({ status: "success", needsConfirmation: Boolean(referrerId) });
  } catch (err) {
    console.error(err);
    return res
      .status(500)
      .json({ status: "error", message: err.message || "Email failed" });
  }
}
