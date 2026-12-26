import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // One row per outstanding SEP-45 challenge. It is deleted when the challenge
  // is answered, so a signed challenge can be exchanged for one token only.
  await db.schema
    .createTable("sep45_challenge")
    .addColumn("nonce", "text", (c) => c.primaryKey())
    .addColumn("account", "text", (c) => c.notNull())
    .addColumn("server_entry_xdr", "text", (c) => c.notNull())
    .addColumn("valid_until_ledger", "integer", (c) => c.notNull())
    .addColumn("expires_at", "timestamptz", (c) => c.notNull())
    .addColumn("created_at", "timestamptz", (c) => c.notNull().defaultTo(sql`now()`))
    .execute();
  // The contract call a draft was built for. A contract account's authorization
  // changes the transaction after it is built, so its relay is matched on the
  // call rather than on the transaction hash.
  await db.schema.alterTable("submission").addColumn("chain_invocation_xdr", "text").execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable("submission").dropColumn("chain_invocation_xdr").execute();
  await db.schema.dropTable("sep45_challenge").execute();
}
