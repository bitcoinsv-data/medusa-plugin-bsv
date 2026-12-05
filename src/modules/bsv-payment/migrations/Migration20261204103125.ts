import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261204103125 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "bsv_payment_skipped" ("id" text not null, "xpub_id" text not null, "derivation_index" integer not null, "reported_by" text not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "bsv_payment_skipped_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_bsv_payment_skipped_deleted_at" ON "bsv_payment_skipped" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_bsv_payment_skipped_xpub_id_derivation_index" ON "bsv_payment_skipped" ("xpub_id", "derivation_index") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "bsv_payment_skipped" cascade;`);
  }

}
