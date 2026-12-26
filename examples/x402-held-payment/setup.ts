/** Creates funded testnet accounts for the three roles and writes .env. */
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { testnetAccount } from "@verity/example-x402-verified-api/accounts";

if (existsSync(".env")) throw new Error(".env already exists; delete it to make new accounts");

const operator = await testnetAccount();
const seller = await testnetAccount();
const buyer = await testnetAccount("2");
writeFileSync(
  ".env",
  [
    `OPERATOR_SECRET_KEY=${operator.secret()}`,
    `SELLER_SECRET_KEY=${seller.secret()}`,
    `BUYER_SECRET_KEY=${buyer.secret()}`,
    `WEBHOOK_SECRET=${randomBytes(32).toString("hex")}`,
    "# Where Verity can reach this service. It must be a public address.",
    "WEBHOOK_URL=",
    "",
  ].join("\n"),
  { mode: 0o600 }
);
console.log(`operator ${operator.publicKey()}\nseller   ${seller.publicKey()}\nbuyer    ${buyer.publicKey()}`);
