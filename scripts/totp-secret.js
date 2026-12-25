// Makes a secret key for two-step sign-in (authenticator app code).
//
//   node scripts/totp-secret.js
//
// Add the key to the app settings (.env and Vercel) as APP_TOTP_SECRET for the
// team sign-in and/or ADMIN_TOTP_SECRET for the admin sign-in, then add it to
// an authenticator app (Google Authenticator, Microsoft Authenticator, Authy):
// "Add account" -> "Enter a setup key". Do not share the key or paste it in chat.
const crypto = require("crypto");

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const bytes = crypto.randomBytes(20);
let bits = 0;
let value = 0;
let secret = "";
for (const byte of bytes) {
  value = (value << 8) | byte;
  bits += 8;
  while (bits >= 5) {
    secret += alphabet[(value >>> (bits - 5)) & 31];
    bits -= 5;
  }
}

console.log("Secret key (keep private):");
console.log(secret);
console.log("");
console.log("Setting to add:  APP_TOTP_SECRET=" + secret + "   (or ADMIN_TOTP_SECRET=...)");
console.log("Authenticator app: Add account -> Enter a setup key -> paste the key above (time-based).");
