import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";
import { loadDashboard } from "../lib/dashboard.js";

const redis = Redis.fromEnv();
const meLimiter = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(120, "1 h"),
  prefix: "rl:me",
});

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) return String(forwarded).split(",")[0].trim();
  return req.headers["x-real-ip"] || "unknown";
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    const { success } = await meLimiter.limit(getClientIp(req));
    if (!success) {
      return res.status(429).json({
        status: "error",
        message: "Too many attempts. Please try again later.",
      });
    }
  } catch (err) {
    console.error("Rate limit error:", err);
  }

  try {
    const data = await loadDashboard(String(req.query?.k || ""));
    if (!data) {
      return res
        .status(404)
        .json({ status: "error", message: "This link isn’t valid." });
    }
    return res.status(200).json({ status: "success", ...data });
  } catch (err) {
    console.error("Dashboard error:", err);
    return res.status(503).json({
      status: "error",
      message: "We couldn’t load your dashboard right now. Please try again.",
    });
  }
}
