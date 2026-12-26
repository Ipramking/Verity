import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // On-chain ids restart at 0 for every EscrowGate, so a row has to say which
  // gate its id belongs to. image_id is the RISC Zero program committed at submit().
  await db.schema
    .alterTable("submission")
    .addColumn("gate_contract_id", "text")
    .addColumn("image_id", "text", (c) => c.check(sql`image_id ~ '^[0-9a-f]{64}$'`))
    .execute();
  await backfillGate(db);

  // Rows written before the indexer records the gate have none. "nulls not
  // distinct" keeps their chain ids unique among themselves until it does.
  await db.schema.dropIndex("submission_chain_id_uq").execute();
  await db.schema
    .createIndex("submission_gate_chain_id_uq")
    .on("submission")
    .columns(["gate_contract_id", "chain_submission_id"])
    .unique()
    .nullsNotDistinct()
    .where("chain_submission_id", "is not", null)
    .execute();

  await db.schema
    .alterTable("zk_proof")
    .addColumn("image_id", "text", (c) => c.check(sql`image_id ~ '^[0-9a-f]{64}$'`))
    // Artifact refs of the raw journal and seal bytes.
    .addColumn("journal_ref", "text")
    .addColumn("journal_sha256", "text")
    .addColumn("seal_ref", "text")
    .addColumn("proven_input_hash", "text")
    .addColumn("proven_output_hash", "text")
    .addColumn("status", "text", (c) => c.check(sql`status in ('received','submitted','verified','rejected')`))
    .addColumn("verify_cpu_instructions", "bigint")
    .addColumn("fee_stroops", "numeric")
    .addColumn("updated_at", "timestamptz", (c) => c.notNull().defaultTo(sql`now()`))
    .execute();
  await db.schema.dropIndex("zk_proof_submission_idx").execute();
  await db.schema.createIndex("zk_proof_submission_uq").on("zk_proof").column("submission_id").unique().execute();
}

/** The database has only ever mirrored one gate: the one its cursor names. */
async function backfillGate(db: Kysely<any>): Promise<void> {
  const onChain = await db
    .selectFrom("submission")
    .select("id")
    .where("chain_submission_id", "is not", null)
    .limit(1)
    .executeTakeFirst();
  if (!onChain) return;

  const cursors = await db.selectFrom("chain_cursor").select("contract_id").execute();
  if (cursors.length !== 1) {
    throw new Error(
      `Cannot tell which EscrowGate the on-chain submissions belong to: chain_cursor has ${cursors.length} rows, expected 1. ` +
        "Leave only the row of the contract they were indexed from, then migrate again."
    );
  }
  await db
    .updateTable("submission")
    .set({ gate_contract_id: cursors[0].contract_id })
    .where("chain_submission_id", "is not", null)
    .execute();
}

/** Fails, changing nothing, if two gates' submissions share a chain id: the
 * old index cannot hold both. */
export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex("zk_proof_submission_uq").execute();
  await db.schema.createIndex("zk_proof_submission_idx").on("zk_proof").column("submission_id").execute();
  await db.schema
    .alterTable("zk_proof")
    .dropColumn("updated_at")
    .dropColumn("fee_stroops")
    .dropColumn("verify_cpu_instructions")
    .dropColumn("status")
    .dropColumn("proven_output_hash")
    .dropColumn("proven_input_hash")
    .dropColumn("seal_ref")
    .dropColumn("journal_sha256")
    .dropColumn("journal_ref")
    .dropColumn("image_id")
    .execute();

  await db.schema.dropIndex("submission_gate_chain_id_uq").execute();
  await db.schema
    .createIndex("submission_chain_id_uq")
    .on("submission")
    .column("chain_submission_id")
    .unique()
    .where("chain_submission_id", "is not", null)
    .execute();
  await db.schema.alterTable("submission").dropColumn("image_id").dropColumn("gate_contract_id").execute();
}
