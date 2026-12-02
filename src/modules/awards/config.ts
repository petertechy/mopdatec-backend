// Importing env makes sure dotenv has loaded .env before anything here reads
// process.env.
import "../../config/env";

/**
 * Awards module settings. Every one is optional: the WiFi/hotspot backend
 * must keep booting even when none of these are set. Routes that need a
 * missing setting fail with a clear error at call time instead (see
 * payments/index.ts's getGateway()).
 *
 * Kept separate from the WiFi PAYSTACK_* vars on purpose. The awards use
 * their own Paystack account, and the two must never be mixed up.
 */
export const awardsConfig = {
  // Which payment gateway adapter to use (see payments/index.ts). Switching
  // gateways means changing this, plus that gateway's keys.
  gateway: (process.env.AWARDS_PAYMENT_GATEWAY || "paystack").toLowerCase(),

  paystack: {
    secretKey: process.env.AWARDS_PAYSTACK_SECRET_KEY || "",
    publicKey: process.env.AWARDS_PAYSTACK_PUBLIC_KEY || "",
  },

  // Public site's base URL, e.g. https://awards.mopdatecwifi.com. Used for the
  // gateway's redirect-after-payment URL. If it's not set, the request's
  // Origin is used (fine for local dev).
  publicSiteUrl: (process.env.AWARDS_PUBLIC_SITE_URL || "").replace(/\/+$/, ""),

  // Safety cap per order. The organisers set no maximum, but this catches a
  // typo like 1000000 votes and stays under gateway per-transaction limits.
  // 10,000 votes = ₦1,000,000 at ₦100 per vote.
  maxVotesPerOrder: parseInt(process.env.AWARDS_MAX_VOTES_PER_ORDER || "10000", 10),

  // Shown on the Contact, Terms and Refund pages, which Paystack checks before
  // approving a live account. All optional: the pages show "coming soon"
  // for anything missing.
  contact: {
    phone: process.env.AWARDS_CONTACT_PHONE || "",
    whatsapp: process.env.AWARDS_CONTACT_WHATSAPP || "", // international format without +, e.g. 2348031234567
    email: process.env.AWARDS_CONTACT_EMAIL || "",
    address: process.env.AWARDS_CONTACT_ADDRESS || "",
  },

  // Manual bank transfer is OFF unless AWARDS_BANK_TRANSFER_ENABLED=true, so
  // Paystack is the only way to pay even with the bank details below still set.
  // Orders already created by transfer can still upload receipts and be
  // approved in the admin while it is off.
  bankTransferEnabled: (process.env.AWARDS_BANK_TRANSFER_ENABLED || "").toLowerCase() === "true",

  // Shown to voters for the manual bank-transfer option.
  bankTransfer: {
    bankName: process.env.AWARDS_BANK_NAME || "",
    accountNumber: process.env.AWARDS_BANK_ACCOUNT_NUMBER || "",
    accountName: process.env.AWARDS_BANK_ACCOUNT_NAME || "",
  },
};

/** True when the gateway is running on test keys. The frontend shows a TEST MODE banner. */
export function isTestMode(): boolean {
  if (awardsConfig.gateway === "paystack") {
    return !awardsConfig.paystack.secretKey || awardsConfig.paystack.secretKey.startsWith("sk_test_");
  }
  return true;
}
