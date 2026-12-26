import type { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // What the keeper paid for finalize() or resolve_challenge(), and for each
  // release_attestation_lock(). Null when someone else sent the transaction or
  // the fee could not be read.
  await db.schema.alterTable("submission").addColumn("finalize_fee_stroops", "numeric").execute();
  await db.schema.alterTable("replay").addColumn("lock_release_fee_stroops", "numeric").execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable("replay").dropColumn("lock_release_fee_stroops").execute();
  await db.schema.alterTable("submission").dropColumn("finalize_fee_stroops").execute();
}
