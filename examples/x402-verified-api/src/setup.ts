/** Creates a funded testnet seller and buyer and writes their keys to .env. */
import { existsSync, writeFileSync } from "node:fs";
import { testnetAccount } from "./accounts.js";

if (existsSync(".env")) throw new Error(".env already exists; delete it to make new accounts");

const seller = await testnetAccount();
const buyer = await testnetAccount("2");
writeFileSync(".env", `SELLER_SECRET_KEY=${seller.secret()}\nBUYER_SECRET_KEY=${buyer.secret()}\n`, { mode: 0o600 });
console.log(`seller ${seller.publicKey()}\nbuyer  ${buyer.publicKey()} (2 test USDC)\nkeys written to .env`);
