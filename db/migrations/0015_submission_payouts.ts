import { sql, type Kysely } from "kysely";

/** Who finalize(), slash() and reward payments paid, as the chain announced it. */
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("submission_payout")
    .addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn("submission_id", "uuid", (c) => c.notNull().references("submission.id"))
    .addColumn("kind", "text", (c) =>
      c
        .notNull()
        .check(
          sql`kind in ('bond_to_agent', 'bond_to_challenger', 'bond_to_treasury', 'slash_to_challenger', 'slash_to_treasury', 'voter_reward')`
        )
    )
    // Null for the treasury, whose address the events do not carry.
    .addColumn("recipient", "text")
    .addColumn("amount", "numeric", (c) => c.notNull())
    .addColumn("tx_hash", "text", (c) => c.notNull())
    .addColumn("ledger_closed_at", "timestamptz", (c) => c.notNull())
    .execute();

  // Replaying an event is a no-op.
  await sql`create unique index submission_payout_event_idx on submission_payout (tx_hash, kind, (coalesce(recipient, '')))`.execute(
    db
  );
  await db.schema
    .createIndex("submission_payout_submission_idx")
    .on("submission_payout")
    .column("submission_id")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("submission_payout").execute();
}
